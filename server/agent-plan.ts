import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { NoteStore } from "./store.ts";
import { validateGroupName } from "./groups.ts";

export type Op =
  | { kind: "create"; path?: string; title: string; body: string; tags?: string[]; type?: "note" | "idea" | "source"; group?: string }
  | { kind: "append"; path: string; text: string; group?: string }
  | { kind: "rewrite"; path: string; body: string; group?: string }
  | { kind: "trash"; path: string }
  // ai-001：局部修改，不用重写全文
  | { kind: "edit"; path: string; edits: Array<{ find: string; replace: string }>; title?: string; tags?: string[]; group?: string }
  | { kind: "set_meta"; path: string; title?: string; tags?: string[] }
  | { kind: "move"; path: string; group: string };

export const OP_KINDS = ["create", "append", "rewrite", "edit", "set_meta", "move", "trash"] as const;
export type OpKind = (typeof OP_KINDS)[number];
/**
 * 计划里能写的动作：上面七种，再加 merge（ai-002）。
 * merge 在规范化时展开成 create（合并后的新笔记）+ 每篇来源 trash + 其他笔记里指向来源的双链改成指向新标题（edit），
 * 执行、撤销、计划卡片都沿用这几种动作，不另起一套。
 */
export const INPUT_KINDS = [...OP_KINDS, "merge"] as const;

/**
 * 把正文里指向 oldTitle 的双链（[[旧]]、[[旧|显示]]、[[旧#小节]]、![[旧]]）改成指向 newTitle。
 * keepDisplay（link-003，改的是别名链接）：没写显示文字的，补上原来写的名字（[[反传]] → [[新标题|反传]]），页面上的字不变。
 */
export function retargetLinks(
  body: string,
  oldTitle: string,
  newTitle: string,
  opts: { keepDisplay?: boolean } = {},
): { body: string; count: number } {
  if (!oldTitle.trim() || oldTitle.trim() === newTitle.trim()) return { body, count: 0 };
  const escaped = oldTitle.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(!?)\\[\\[\\s*(${escaped})\\s*((?:#[^\\]|]*)?)(\\|[^\\]]*)?\\]\\]`, "giu");
  let count = 0;
  // fix-210：代码块和行内代码里的 [[旧]] 是原样的代码，不改
  // 围栏只认行首的 ``` / ~~~（一直到行首的同种围栏或文末）；行内代码是一对反引号
  const parts = body.split(/((?:^|\n)[ \t]*```[^\n]*\n[\s\S]*?(?:\n[ \t]*```[^\n]*|$)|(?:^|\n)[ \t]*~~~[^\n]*\n[\s\S]*?(?:\n[ \t]*~~~[^\n]*|$)|`[^`\n]*`)/);
  const next = parts
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(pattern, (_all, bang: string, name: string, anchor: string, alias: string | undefined) => {
            count += 1;
            const display = alias ?? (opts.keepDisplay ? `|${name}` : "");
            return `${bang}[[${newTitle.trim()}${anchor ?? ""}${display}]]`;
          }),
    )
    .join("");
  return { body: next, count };
}

export type NormalizedOp = {
  index: number;
  kind: OpKind;
  path: string;
  title: string;
  /** 计划生成时的磁盘状态，执行时用来判断"期间有没有被别人改过" */
  before: { exists: boolean; raw: string; hash: string };
  after: string;
  add: number;
  del: number;
  tags?: string[];
  type?: "note" | "idea" | "source";
  /** 计划里指定的分组；缺省表示不动这一项 */
  group?: string;
  /** 只改分组、正文不动（执行时走 setGroup，不顶 updated、不写历史） */
  groupOnly?: boolean;
  /** 要改的标题 / 标签（edit、set_meta、append、rewrite 可带；缺省不动） */
  meta?: { title?: string; tags?: string[] };
  /** 给人看的一句话：改了几处、标签从什么变成什么、移到哪个分组 */
  detail?: string;
  /** 合并展开出来的一组动作共用一个 bundle：要么一起执行、要么一起跳过（fix-202） */
  bundle?: string;
};

/**
 * AI 读笔记时正文最多给这么多字（read_note / read_notes 截断）。
 * 超过的笔记 AI 看到的是截断的，不能让它整篇改写或拿去合并（fix-203），只能局部修改。
 */
export const MAX_NOTE_BODY = 40_000;

export type NormalizedPlan = { id: string; summary: string; ops: NormalizedOp[]; createdAt: string };

export class PlanError extends Error {
  readonly code: "BAD_OP" | "BAD_PATH" | "MISSING_FILE" | "CONFLICT" | "TOO_MANY";

  constructor(code: PlanError["code"], message: string) {
    super(message);
    this.name = "PlanError";
    this.code = code;
  }
}

const MAX_OPS = 20;
/** merge 会展开出多条动作，展开后的总数另设上限 */
const MAX_EXPANDED_OPS = 60;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * 笔记库内的相对路径校验。故意允许中文、空格、#、%、括号——用户的文件名本来就这样。
 * 拒绝：绝对路径、盘符、`..`、前导点目录、控制字符、Windows 保留名、非 .md。
 */
export function isSafeNotePath(rel: string): boolean {
  if (typeof rel !== "string" || !rel.trim()) return false;
  if (rel.includes("\0")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(rel)) return false;
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  const normalized = rel.split("\\").join("/");
  if (!normalized.toLowerCase().endsWith(".md")) return false;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  for (const segment of segments) {
    if (segment === "." || segment === "..") return false;
    if (segment.startsWith(".")) return false;
    // Windows 上 `a:b.md` 会被当成 NTFS 备用数据流（ADS）：写入报错还会留下空壳文件
    if (/[:*?"<>|]/.test(segment)) return false;
    const base = segment.replace(/\.md$/i, "");
    if (WINDOWS_RESERVED.test(base)) return false;
  }
  return true;
}

function normalizeRelPath(rel: string): string {
  return rel.split("\\").join("/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function slug(title: string): string {
  return (
    title
      .trim()
      .replace(/[\\/:*?"<>|#%]/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "未命名"
  );
}

function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 多集合差：added/removed 的行数。够用且不会像 LCS 那样在长文上炸时间。 */
function diffStat(before: string, after: string): { add: number; del: number } {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const counts = new Map<string, number>();
  for (const line of beforeLines) counts.set(line, (counts.get(line) ?? 0) + 1);
  let add = 0;
  for (const line of afterLines) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    else add += 1;
  }
  let del = 0;
  for (const left of counts.values()) del += left;
  return { add, del };
}

/** 一篇笔记在计划里的状态：raw / hash 始终是磁盘原文（执行时用来判断期间有没有被别人改过），其余是改到哪了 */
type NoteState = { raw: string; hash: string; body: string; group: string; title: string; tags: string[] };

function readNote(store: NoteStore, rel: string): NoteState {
  let note;
  try {
    note = store.read(rel);
  } catch {
    throw new PlanError("MISSING_FILE", `笔记不存在：${rel}`);
  }
  const parsed = note.parsed as { body?: string; meta?: { group?: string; title?: string; tags?: string[] } };
  return {
    raw: note.raw,
    hash: note.hash,
    body: parsed.body ?? "",
    group: parsed.meta?.group ?? "",
    title: parsed.meta?.title ?? "",
    tags: Array.isArray(parsed.meta?.tags) ? parsed.meta!.tags!.map(String) : [],
  };
}

/** 标签：去掉开头的 #、去空、去重；不是数组返回 undefined（= 不动） */
function readTags(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new PlanError("BAD_OP", "tags 必须是字符串数组");
  const out: string[] = [];
  for (const item of raw) {
    const tag = String(item).trim().replace(/^#+/, "").trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 标题 / 标签里真正变了的部分；都没变返回 undefined */
function metaChange(
  op: Record<string, unknown>,
  current: { title: string; tags: string[] },
): { title?: string; tags?: string[] } | undefined {
  const title = typeof op.title === "string" && op.title.trim() ? op.title.trim() : undefined;
  const tags = readTags(op.tags);
  const out: { title?: string; tags?: string[] } = {};
  if (title && title !== current.title) out.title = title;
  if (tags && tags.join("\u0000") !== current.tags.join("\u0000")) out.tags = tags;
  return out.title !== undefined || out.tags !== undefined ? out : undefined;
}

function metaDetail(meta: { title?: string; tags?: string[] } | undefined, current: { title: string; tags: string[] }): string[] {
  const parts: string[] = [];
  if (meta?.title !== undefined) parts.push(`标题「${current.title || "（无）"}」→「${meta.title}」`);
  if (meta?.tags !== undefined) {
    const fmt = (tags: string[]) => (tags.length ? tags.map((tag) => `#${tag}`).join(" ") : "（无）");
    parts.push(`标签 ${fmt(current.tags)} → ${fmt(meta.tags)}`);
  }
  return parts;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

/**
 * edit：按顺序把每一处 find 换成 replace。find 必须在（前面几处改完之后的）正文里**恰好出现一次**：
 * 找不到说明模型记错了原文，出现多次说明不知道改哪一处——都拒掉，让模型带上更多上下文重提。
 */
export function applyEdits(body: string, edits: unknown, rel: string): { after: string; count: number } {
  if (!Array.isArray(edits) || edits.length === 0) throw new PlanError("BAD_OP", `edit 缺少 edits：${rel}`);
  let after = body;
  edits.forEach((raw, index) => {
    const item = (raw ?? {}) as { find?: unknown; replace?: unknown };
    const find = typeof item.find === "string" ? item.find : "";
    const replace = typeof item.replace === "string" ? item.replace : "";
    const where = `${rel} 第 ${index + 1} 处`;
    if (!find) throw new PlanError("BAD_OP", `${where}：find 为空`);
    const times = countOccurrences(after, find);
    if (times === 0) {
      throw new PlanError("BAD_OP", `${where}：正文里找不到要替换的原文「${find.slice(0, 40)}」。先 read_note 再照抄原文（含标点、空格）`);
    }
    if (times > 1) {
      throw new PlanError("BAD_OP", `${where}：原文「${find.slice(0, 40)}」出现了 ${times} 次，不知道改哪一处，请在 find 里多带几个字的上下文`);
    }
    after = after.replace(find, () => replace);
  });
  return { after, count: edits.length };
}

/** 计划里的 group：缺省就不动，给了就必须合法（否则方案阶段就拒掉）。 */
function readGroup(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new PlanError("BAD_OP", "group 必须是字符串");
  const check = validateGroupName(raw);
  if (!check.ok) throw new PlanError("BAD_OP", `分组名不合法：${check.error}`);
  return check.name;
}
export function normalizePlan(
  raw: unknown,
  deps: { store: NoteStore; notesRoot: string; now?: () => Date; db?: DatabaseSync },
): NormalizedPlan {
  const now = deps.now ?? (() => new Date());
  const input = (raw ?? {}) as { summary?: unknown; ops?: unknown };
  const summary = typeof input.summary === "string" && input.summary.trim() ? input.summary.trim() : "（无说明）";

  if (!Array.isArray(input.ops)) throw new PlanError("BAD_OP", "ops 必须是数组");
  if (input.ops.length > MAX_OPS) throw new PlanError("TOO_MANY", `一次最多 ${MAX_OPS} 个动作，收到 ${input.ops.length}`);
  if (input.ops.length === 0) throw new PlanError("BAD_OP", "计划里没有任何动作");

  const ops: NormalizedOp[] = [];
  const seenPaths = new Set<string>();

  /**
   * ai-004：同一篇在一个计划里可以有多条动作（AI 自己写的，或合并时自动展开的改双链）。
   * 后一条在前一条的结果上算（working 记着这篇在本计划里改到哪了），最后 coalesce 合成一条：
   * 以前每条都拿磁盘原文算，执行时第二条起因为文件已被第一条改过而被判冲突跳过。
   */
  const working = new Map<string, NoteState>();
  const originals = new Map<string, NoteState>();
  const trashed = new Set<string>();
  const read = (rel: string): NoteState => {
    const hit = working.get(rel);
    if (hit) return hit;
    const fresh = readNote(deps.store, rel);
    originals.set(rel, fresh);
    return fresh;
  };
  const push = (op: NormalizedOp): void => {
    ops.push(op);
    if (!op.before.exists) return;
    if (op.kind === "trash") {
      trashed.add(op.path);
      return;
    }
    const prev = read(op.path);
    const group = op.groupOnly || op.group !== undefined ? op.group ?? "" : prev.group;
    working.set(op.path, { ...prev, body: op.after, title: op.meta?.title ?? prev.title, tags: op.meta?.tags ?? prev.tags, group });
  };

  for (const item of input.ops) {
    const op = (item ?? {}) as Record<string, unknown>;
    const rawKind = op.kind;
    if (typeof rawKind !== "string" || !(INPUT_KINDS as readonly string[]).includes(rawKind)) {
      throw new PlanError("BAD_OP", `不认识的动作类型：${String(rawKind)}（可用：${INPUT_KINDS.join(" / ")}）`);
    }
    if (rawKind === "merge") {
      for (const expanded of expandMerge(op, { ...deps, read }, now, seenPaths)) push(expanded);
      continue;
    }
    const kind = rawKind as OpKind;

    if (kind === "create") {
      const title = typeof op.title === "string" && op.title.trim() ? op.title.trim() : "";
      if (!title) throw new PlanError("BAD_OP", "create 缺少标题");
      const body = typeof op.body === "string" ? op.body : "";
      const rel = typeof op.path === "string" && op.path.trim()
        ? normalizeRelPath(op.path.trim())
        : `${localDate(now())}-${slug(title)}.md`;
      if (!isSafeNotePath(rel)) throw new PlanError("BAD_PATH", `路径不合法：${rel}`);
      if (seenPaths.has(rel)) throw new PlanError("CONFLICT", `同一个计划里重复创建：${rel}`);
      if (fs.existsSync(deps.store.absPath(rel))) throw new PlanError("CONFLICT", `文件已存在：${rel}`);
      seenPaths.add(rel);
      const tags = readTags(op.tags);
      const type = op.type === "idea" || op.type === "source" || op.type === "note" ? op.type : undefined;
      const group = readGroup(op.group);
      push({
        index: 0,
        kind,
        path: rel,
        title,
        before: { exists: false, raw: "", hash: "" },
        after: body,
        ...diffStat("", body),
        ...(tags ? { tags } : {}),
        ...(type ? { type } : {}),
        ...(group ? { group } : {}),
      });
      continue;
    }

    const relRaw = typeof op.path === "string" ? normalizeRelPath(op.path.trim()) : "";
    if (!relRaw) throw new PlanError("BAD_OP", `${kind} 缺少 path`);
    if (!isSafeNotePath(relRaw)) throw new PlanError("BAD_PATH", `路径不合法：${relRaw}`);
    if (trashed.has(relRaw)) {
      throw new PlanError("CONFLICT", `${relRaw} 在同一个计划里已经要移入回收站（或被合并掉）了，不能再改它`);
    }
    const current = read(relRaw);
    const base = {
      index: 0,
      path: relRaw,
      title: current.title || path.posix.basename(relRaw, ".md"),
      before: { exists: true, raw: current.raw, hash: current.hash },
    };

    if (kind === "trash") {
      push({
        index: 0,
        kind,
        path: relRaw,
        title: current.title || path.posix.basename(relRaw, ".md"),
        before: { exists: true, raw: current.raw, hash: current.hash },
        after: "",
        add: 0,
        del: current.body.split(/\r?\n/).length,
      });
      continue;
    }

    if (kind === "move") {
      // move：只换分组；group 为空串或 none 表示移出分组
      const rawGroup = typeof op.group === "string" ? op.group.trim() : "";
      const ungroup = rawGroup === "" || rawGroup.toLowerCase() === "none";
      const target = ungroup ? undefined : readGroup(rawGroup);
      if ((target ?? "").toLowerCase() === current.group.trim().toLowerCase()) continue; // 已经在那儿了 = 空操作
      push({
        ...base,
        kind,
        after: current.body,
        add: 0,
        del: 0,
        groupOnly: true,
        ...(target ? { group: target } : {}),
        detail: `分组「${current.group || "未分组"}」→「${target ?? "未分组"}」`,
      });
      continue;
    }

    if (kind === "set_meta") {
      const meta = metaChange(op, current);
      if (!meta) continue; // 标题和标签都没变 = 空操作
      push({ ...base, kind, after: current.body, add: 0, del: 0, meta, detail: metaDetail(meta, current).join("；") });
      continue;
    }

    const group = readGroup(op.group);

    if (kind === "edit") {
      const { after, count } = applyEdits(current.body, op.edits, relRaw);
      const meta = metaChange(op, current);
      const groupChanged = group !== undefined && group.toLowerCase() !== current.group.trim().toLowerCase();
      if (after === current.body && !meta && !groupChanged) continue;
      const detail = [`改了 ${count} 处`, ...metaDetail(meta, current)];
      if (groupChanged) detail.push(`分组 →「${group}」`);
      push({
        ...base,
        kind,
        after,
        ...diffStat(current.body, after),
        ...(groupChanged ? { group } : {}),
        ...(meta ? { meta } : {}),
        detail: detail.join("；"),
      });
      continue;
    }

    if (kind === "append") {
      const text = typeof op.text === "string" ? op.text : "";
      if (!text.trim()) continue; // 空追加 = 空操作，剔除
      const after = current.body.trimEnd() ? `${current.body.trimEnd()}\n\n${text}` : text;
      const stat = diffStat(current.body, after);
      push({
        index: 0,
        kind,
        path: relRaw,
        title: current.title || path.posix.basename(relRaw, ".md"),
        before: { exists: true, raw: current.raw, hash: current.hash },
        after,
        ...stat,
        ...(group ? { group } : {}),
      });
      continue;
    }

    // rewrite
    if (current.body.length > MAX_NOTE_BODY) {
      throw new PlanError(
        "BAD_OP",
        `${relRaw} 有 ${current.body.length} 字，超过 ${MAX_NOTE_BODY} 字，你读到的是截断的，不能整篇改写（会丢掉后面的内容）；请用 edit 只改要改的地方`,
      );
    }
    const rewriteMeta = metaChange(op, current);
    const body = typeof op.body === "string" ? op.body : "";
    if (!body.trim()) throw new PlanError("BAD_OP", `rewrite 的正文为空：${relRaw}`);
    if (body.trim() === current.body.trim()) {
      // 正文没变但要改组：仍然是一条有效动作，交给 setGroup（整理不算编辑）
      const currentGroup = current.group;
      const groupChanged = (group ?? "").trim().toLowerCase() !== currentGroup.trim().toLowerCase();
      if (rewriteMeta) {
        // fix-206：正文没变、只改了标题 / 标签（可能还换了组）：当成改标题标签，不能悄悄丢掉
        const detail = metaDetail(rewriteMeta, current);
        if (group && groupChanged) detail.push(`分组 →「${group}」`);
        push({
          index: 0,
          kind: "set_meta",
          path: relRaw,
          title: current.title || path.posix.basename(relRaw, ".md"),
          before: { exists: true, raw: current.raw, hash: current.hash },
          after: current.body,
          add: 0,
          del: 0,
          meta: rewriteMeta,
          ...(group && groupChanged ? { group } : {}),
          detail: detail.join("；"),
        });
      } else if (group && groupChanged) {
        push({
          index: 0,
          kind,
          path: relRaw,
          title: current.title || path.posix.basename(relRaw, ".md"),
          before: { exists: true, raw: current.raw, hash: current.hash },
          after: current.body,
          add: 0,
          del: 0,
          group,
          groupOnly: true,
        });
      }
      continue; // 正文、标题、标签、分组都没变 = 空操作
    }
    push({
      index: 0,
      kind,
      path: relRaw,
      title: current.title || path.posix.basename(relRaw, ".md"),
      before: { exists: true, raw: current.raw, hash: current.hash },
      after: body,
      ...diffStat(current.body, body),
      ...(group ? { group } : {}),
      ...(rewriteMeta ? { meta: rewriteMeta, detail: metaDetail(rewriteMeta, current).join("；") } : {}),
    });
  }

  const merged = coalesce(ops, working, originals);
  if (merged.length > MAX_EXPANDED_OPS) {
    throw new PlanError("TOO_MANY", `展开后一共 ${merged.length} 个动作（合并会连带改其他笔记的双链），超过 ${MAX_EXPANDED_OPS}；请分几次提`);
  }
  if (merged.length === 0) throw new PlanError("BAD_OP", "计划里没有实际改动（动作都被判定为空操作）");

  return {
    id: `p_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
    summary,
    ops: merged.map((op, index) => ({ ...op, index })),
    createdAt: now().toISOString(),
  };
}

/**
 * merge（ai-002）：几篇合成一篇。
 * { kind: "merge", paths: [来源…], title, body, path?, tags?, group? }
 * 展开成：新建合并后的笔记 → 来源各自移入回收站 → 其他笔记里指向来源标题的双链改成指向新标题。
 * 标签缺省取来源的并集，分组缺省取第一篇来源的分组。
 * ai-006：path 可以是来源里的某一篇——那篇就地换成合并后的内容（改写，标题 / 标签 / 分组跟着换），其余来源进回收站。
 */
let mergeSeq = 0;

function expandMerge(
  op: Record<string, unknown>,
  deps: { store: NoteStore; notesRoot: string; db?: DatabaseSync; read: (rel: string) => NoteState },
  now: () => Date,
  seenPaths: Set<string>,
): NormalizedOp[] {
  const paths = Array.isArray(op.paths) ? op.paths.map((item) => normalizeRelPath(String(item).trim())).filter(Boolean) : [];
  const unique = [...new Set(paths)];
  if (unique.length < 2) throw new PlanError("BAD_OP", "merge 至少要两篇来源（paths）");
  const title = typeof op.title === "string" && op.title.trim() ? op.title.trim() : "";
  if (!title) throw new PlanError("BAD_OP", "merge 缺少合并后的标题（title）");
  const body = typeof op.body === "string" ? op.body : "";
  if (!body.trim()) throw new PlanError("BAD_OP", "merge 缺少合并后的正文（body）");

  const sources = unique.map((rel) => {
    if (!isSafeNotePath(rel)) throw new PlanError("BAD_PATH", `路径不合法：${rel}`);
    const current = deps.read(rel);
    if (current.body.length > MAX_NOTE_BODY) {
      throw new PlanError(
        "BAD_OP",
        `${rel} 有 ${current.body.length} 字，超过 ${MAX_NOTE_BODY} 字，你读到的是截断的，不能拿去合并（会丢掉后面的内容）；可以用 edit 把另一篇的内容补进它`,
      );
    }
    return { rel, current, title: current.title || path.posix.basename(rel, ".md") };
  });
  const bundle = `merge-${++mergeSeq}`;

  const target = typeof op.path === "string" && op.path.trim() ? normalizeRelPath(op.path.trim()) : `${localDate(now())}-${slug(title)}.md`;
  if (!isSafeNotePath(target)) throw new PlanError("BAD_PATH", `路径不合法：${target}`);
  const keep = sources.find((source) => source.rel === target);
  if (!keep) {
    if (seenPaths.has(target) || fs.existsSync(deps.store.absPath(target))) {
      throw new PlanError("CONFLICT", `合并后的笔记路径已存在：${target}（换个 path；或者把 path 写成某一篇来源，合并进那篇）`);
    }
    seenPaths.add(target);
  }

  const tags = readTags(op.tags) ?? [...new Set(sources.flatMap((source) => source.current.tags))];
  const group = readGroup(op.group) ?? (sources.find((source) => source.current.group)?.current.group || undefined);
  const names = sources.map((source) => `《${source.title}》`).join("");
  const out: NormalizedOp[] = [];
  if (keep) {
    // 合并进已有的那篇：就地改写正文，标题 / 标签 / 分组按合并后的来
    const meta: { title?: string; tags?: string[] } = {};
    if (title !== keep.current.title) meta.title = title;
    if (tags.join("\u0000") !== keep.current.tags.join("\u0000")) meta.tags = tags;
    const groupChanged = (group ?? "").toLowerCase() !== keep.current.group.trim().toLowerCase();
    out.push({
      index: 0,
      kind: "rewrite",
      path: keep.rel,
      title: keep.title,
      before: { exists: true, raw: keep.current.raw, hash: keep.current.hash },
      after: body,
      ...diffStat(keep.current.body, body),
      ...(groupChanged && group ? { group } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
      detail: `合并 ${sources.length} 篇进这篇：${names}${meta.title ? `；标题改成《${title}》` : ""}`,
    });
  } else {
    out.push({
      index: 0,
      kind: "create",
      path: target,
      title,
      before: { exists: false, raw: "", hash: "" },
      after: body,
      ...diffStat("", body),
      ...(tags.length ? { tags } : {}),
      ...(group ? { group } : {}),
      detail: `合并 ${sources.length} 篇：${names}`,
    });
  }
  for (const source of sources) {
    if (source === keep) continue;
    out.push({
      index: 0,
      kind: "trash",
      path: source.rel,
      title: source.title,
      before: { exists: true, raw: source.current.raw, hash: source.current.hash },
      after: "",
      add: 0,
      del: source.current.body.split(/\r?\n/).length,
      detail: `合并进《${title}》后移入回收站`,
    });
  }

  // 其他笔记里指向来源的双链：改成指向新标题（来源自己要进回收站，不用改）
  if (deps.db) {
    const titles = sources.map((source) => source.title.toLowerCase()).filter((name) => name !== title.toLowerCase());
    // 留下的那篇正文整篇换成合并后的，不用再改它里面的双链；它自己的标题变了的话，别处指向它的也要改
    const sourcePaths = new Set(sources.map((source) => source.rel));
    // 进回收站的来源的别名（link-003，审查 L13）：别处的 [[别名]] 也改指向合并后的笔记。留下的那篇别名还在自己文件头里，不用改
    const aliasOf = deps.db.prepare("SELECT a.alias AS alias FROM aliases a JOIN notes n ON n.id = a.note_id WHERE n.path = ?");
    const sourceAliases = [
      ...new Set(
        sources
          .filter((source) => source !== keep)
          .flatMap((source) => (aliasOf.all(source.rel) as Array<{ alias: string }>).map((row) => row.alias))
          .filter((alias) => alias.toLowerCase() !== title.toLowerCase() && !titles.includes(alias.toLowerCase())),
      ),
    ];
    titles.push(...sourceAliases.map((alias) => alias.toLowerCase()));
    if (titles.length > 0) {
      const marks = titles.map(() => "?").join(", ");
      const rows = deps.db
        .prepare(`SELECT DISTINCT n.path AS path FROM links l JOIN notes n ON n.id = l.src_id WHERE lower(l.target_title) IN (${marks})`)
        .all(...titles) as Array<{ path: string }>;
      for (const row of rows) {
        if (sourcePaths.has(row.path)) continue;
        let current;
        try {
          current = deps.read(row.path);
        } catch {
          continue;
        }
        let next = current.body;
        let count = 0;
        for (const source of sources) {
          const result = retargetLinks(next, source.title, title);
          next = result.body;
          count += result.count;
        }
        for (const alias of sourceAliases) {
          const result = retargetLinks(next, alias, title, { keepDisplay: true });
          next = result.body;
          count += result.count;
        }
        if (count === 0) continue;
        out.push({
          index: 0,
          kind: "edit",
          path: row.path,
          title: current.title || path.posix.basename(row.path, ".md"),
          before: { exists: true, raw: current.raw, hash: current.hash },
          after: next,
          ...diffStat(current.body, next),
          detail: `双链改指向《${title}》：${count} 处`,
        });
      }
    }
  }
  return out.map((item) => ({ ...item, bundle }));
}

const KIND_RANK: Record<OpKind, number> = { rewrite: 5, edit: 4, append: 3, set_meta: 2, move: 1, create: 0, trash: 0 };

const KIND_DETAIL: Partial<Record<OpKind, string>> = { append: "末尾追加一段", rewrite: "整篇改写" };

/**
 * 同一篇的多条动作合成一条（ai-004）：正文、标题、标签、分组取本计划里最后的状态，
 * 差异按磁盘原文算，说明把每条的说明连起来；动作类型取最「重」的那种（改写 > 局部修改 > 追加 > 改标题标签 > 移动）。
 * 一篇既要进回收站又要改，计划阶段就拒绝（执行时必然冲突）。
 */
function coalesce(ops: NormalizedOp[], working: Map<string, NoteState>, originals: Map<string, NoteState>): NormalizedOp[] {
  const groups = new Map<string, NormalizedOp[]>();
  for (const op of ops) {
    if (!op.before.exists) continue;
    const list = groups.get(op.path) ?? [];
    list.push(op);
    groups.set(op.path, list);
  }
  const out: NormalizedOp[] = [];
  const done = new Set<string>();
  for (const op of ops) {
    const list = op.before.exists ? groups.get(op.path)! : [op];
    if (list.length === 1) {
      out.push(op);
      continue;
    }
    if (done.has(op.path)) continue;
    done.add(op.path);
    if (list.some((item) => item.kind === "trash")) {
      throw new PlanError(
        "CONFLICT",
        `《${op.title}》在同一个计划里既要移入回收站（或被合并掉）又要修改；请只保留一种（被合并的笔记别再单独改它）`,
      );
    }
    const original = originals.get(op.path)!;
    const final = working.get(op.path)!;
    const meta: { title?: string; tags?: string[] } = {};
    if (final.title !== original.title) meta.title = final.title;
    if (final.tags.join("\u0000") !== original.tags.join("\u0000")) meta.tags = final.tags;
    const groupChanged = final.group.trim().toLowerCase() !== original.group.trim().toLowerCase();
    const groupOnly = list.every((item) => item.groupOnly);
    const kind = list.reduce((best, item) => (KIND_RANK[item.kind] > KIND_RANK[best] ? item.kind : best), list[0].kind);
    const detail = list.map((item) => item.detail ?? KIND_DETAIL[item.kind] ?? "").filter(Boolean).join("；");
    out.push({
      index: 0,
      kind,
      path: op.path,
      title: final.title || op.title,
      before: list[0].before,
      after: final.body,
      ...diffStat(original.body, final.body),
      ...(groupChanged ? { group: final.group } : {}),
      ...(groupOnly ? { groupOnly: true } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
      ...(detail ? { detail: `${detail}（同一篇的 ${list.length} 条改动已合成一条）` } : {}),
      // 合成后的这一条只要有一部分来自合并，就跟着那次合并一起勾选（fix-202）
      ...(list.find((item) => item.bundle) ? { bundle: list.find((item) => item.bundle)!.bundle } : {}),
    });
  }
  return out;
}
