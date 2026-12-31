import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AiEmptyError,
  buildMessages,
  loadAiConfig,
  maskConfig,
  REWRITE_MODES,
  saveAiConfig,
  streamAi,
  type AiConfig,
  type AiMode,
} from "./ai.ts";
import { sendJson } from "./app.ts";
import {
  createChat,
  ChatError,
  deleteChat,
  findPlan,
  getChat,
  listChats,
  patchChat,
} from "./agent-chats.ts";
import { AlreadyExecutedError, executePlan, undoPlan } from "./agent-exec.ts";
import { runTurn, type StreamTurn } from "./agent.ts";
import { createTools } from "./agent-tools.ts";
import { readSection, patchSection, secretStatus } from "./config.ts";
import { loadActiveAi, streamActiveAi } from "./ai-runtime.ts";
import { createGroup, deleteGroup, GroupsHttpError, groupsOverview, renameGroup } from "./groups-api.ts";
import { groupFilterSql, upsertGroup, validateGroupName } from "./groups.ts";
import { loadProviders, maskProviders, runtimeOf, saveProviders, streamTurn } from "./providers/index.ts";
import { sseStart } from "./sse.ts";
import { ChangeBatcher } from "./events.ts";
import {
  buildBookExportHtml,
  buildExportHtml,
  defaultBrowser,
  exportFileName,
  imageInliner,
  inlineImages,
  loadExportCss,
  printPdf,
  type ExportLayout,
  type ExportOptions,
} from "./export.ts";
import {
  describeWebdavError,
  loadBackupConfig,
  maskBackupConfig,
  saveBackupConfig,
  type BackupService,
} from "./backup.ts";
import type { Indexer } from "./indexer.ts";
import { stripHtmlComments, type NoteMeta, type NoteType } from "./parse.ts";
import { search } from "./search.ts";
import { ConflictError, HistoryNotFoundError, toLocalIso, TRASH_RETENTION_DAYS, type HistoryReason, type NoteStore } from "./store.ts";
import { isValidVersionId } from "./history.ts";
import { AttachmentError, MAX_UPLOAD_BODY, saveAttachment, servedFile } from "./attachments.ts";
import { ReviewLog } from "./review.ts";
import { createReviewRoutes, ReviewHttpError } from "./review-api.ts";
import { BookHttpError, createBookRoutes, createBookService, groupParam } from "./book.ts";
import { createTemplatesRoutes, resolveNewNoteTemplate, TemplatesHttpError } from "./templates.ts";
import { arrangeNote, ArrangeHttpError } from "./arrange.ts";
import { generateTemplate, TemplateGenHttpError } from "./template-gen.ts";
import { IMPORT_MAX_BYTES, isMarkdownFileName } from "./import-md.ts";
import { createHelpRoutes, createHelpService, DEFAULT_MANUAL_DIR, HelpHttpError } from "./help.ts";
import { templateSkeleton } from "../web/src/lib/templates.ts";

const MAX_BODY = 5 * 1024 * 1024;

const AI_MODES: AiMode[] = [
  "expand",
  "summarize",
  "explain",
  "quiz",
  "continue",
  "ask",
  "polish",
  "shorten",
  "tidy",
  "rewrite",
];

/** 列表分页参数（perf-004）：limit 默认 200、1～1000；offset 从 0 起。不合法的值回到默认，不报错 */
export const NOTES_PAGE = 200;
export const NOTES_PAGE_MAX = 1000;
function pageParams(url: URL): { limit: number; offset: number } {
  const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const rawOffset = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(NOTES_PAGE_MAX, rawLimit) : NOTES_PAGE;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  return { limit, offset };
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ApiDeps = {
  store: NoteStore;
  indexer: Indexer;
  db: DatabaseSync;
  dataDir?: string;
  now?: () => Date;
  aiFetch?: typeof fetch;
  backup?: BackupService;
  /** 测试注入：替掉真实的服务商流式调用 */
  agentStream?: StreamTurn;
  /** 测试注入：找导出 PDF 用的浏览器（默认按 STUDY_PDF_BROWSER → Edge → Chrome 查找） */
  findPdfBrowser?: () => string | null;
  /** 知识简卡的复习记录（srs-001）；不传就按 dataDir 打开 */
  review?: ReviewLog;
  /** 代码指纹（repo-003）：推送通道的 hello 带给页面，页面据此提示「应用已更新」 */
  stamp?: string;
  /** 使用手册（help-001）在哪个目录；默认仓库里的 manual/，测试可以换 */
  manualDir?: string;
};

type NoteRow = {
  id: string;
  path: string;
  title: string;
  type: string;
  created: string;
  updated: string;
  excerpt: string;
  group: string | null;
  hash: string | null;
};

function summarize(row: NoteRow, tags: string[]) {
  return {
    id: row.id,
    relPath: row.path,
    title: row.title,
    type: row.type,
    created: row.created,
    updated: row.updated,
    excerpt: row.excerpt,
    tags,
    group: row.group,
  };
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    // 超了也把请求体读完（丢弃，不占内存）再回 413：提前回应会让连接被重置，
    // 浏览器只看到「连不上」而不是超限的原因
    if (size <= maxBytes) chunks.push(buf);
  }
  if (size > maxBytes) throw new HttpError(413, `请求体过大（上限 ${Math.round(maxBytes / 1024 / 1024)}MB）`);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("必须是对象");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "JSON 解析失败");
  }
}

export function createApi(deps: ApiDeps) {
  const { store, indexer, db } = deps;
  const dataDir = deps.dataDir ?? path.dirname(store.notesRoot);

  function exportLayout(raw: unknown): ExportLayout {
    const layout = raw ?? "phone";
    if (layout !== "phone" && layout !== "a4") throw new HttpError(400, "layout 只能是 phone 或 a4");
    return layout;
  }

  /** 导出的出口：html 直接回（打印对话框兜底）；pdf 交给后台浏览器打印，找不到浏览器回 503 */
  async function sendExport(res: ServerResponse, kind: string, html: string, filename: string, timeoutMs?: number): Promise<void> {
    if (kind === "html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    const browser = (deps.findPdfBrowser ?? defaultBrowser)();
    if (!browser) {
      sendJson(res, 503, { error: "没找到 Edge 或 Chrome，没法在后台生成 PDF", code: "no-browser" });
      return;
    }
    let pdf: Buffer;
    try {
      pdf = await printPdf(browser, html, timeoutMs ? { timeoutMs } : {});
    } catch (err) {
      sendJson(res, 500, { error: `生成 PDF 失败：${(err as Error).message}`, code: "print-failed" });
      return;
    }
    res.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": String(pdf.length),
      "content-disposition": `attachment; filename="note.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": "no-store",
    });
    res.end(pdf);
  }

  function findNote(id: string): NoteRow {
    const row = db
      .prepare(
        'SELECT id, path, title, type, created, updated, excerpt, group_name AS "group", content_hash AS hash FROM notes WHERE id = ?',
      )
      .get(id) as NoteRow | undefined;
    if (!row) throw new HttpError(404, `笔记不存在：${id}`);
    return row;
  }

  /** 把请求里的 group 规整成可落盘的值：非空则校验（不登记分组）。 */
  function groupValue(raw: unknown): string | null {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw !== "string") throw new HttpError(400, "参数错误：group 必须是字符串");
    const check = validateGroupName(raw);
    if (!check.ok) throw new HttpError(400, `参数错误：${check.error}`);
    return check.name;
  }

  /** 校验并把分组登记到 groups.json（新建笔记时立刻可见）。 */
  function groupInput(raw: unknown): string | null {
    const name = groupValue(raw);
    if (name) upsertGroup(dataDir, name);
    return name;
  }

  function tagsOf(id: string): string[] {
    return (db.prepare("SELECT tag FROM tags WHERE note_id = ? ORDER BY tag").all(id) as Array<{
      tag: string;
    }>).map((t) => t.tag);
  }

  function reindex(relPath: string): void {
    indexer.ignoreNext(relPath);
    indexer.indexFile(relPath);
  }

  const groupsDeps = { db, store, dataDir, reindex };
  // 知识简卡（srs-001）：改了标题的卡在复习日志里记别名，接着用原来的记录
  const reviewLog = deps.review ?? new ReviewLog({ dataDir });
  indexer.onCardRenamed((newId, oldId) => reviewLog.alias(newId, oldId));
  const reviewRoutes = createReviewRoutes({ db, log: reviewLog, dataDir });
  // 新建章节时套用模板（tpl-001）：显式传了用传的，没传用所在组的默认模板
  const templateFor = (group: string, requested: unknown) => resolveNewNoteTemplate(dataDir, group, requested);
  const bookService = createBookService({ db, store, reindex, templateFor });
  const bookRoutes = createBookRoutes({ db, store, reindex, templateFor }, bookService);
  const templatesRoutes = createTemplatesRoutes({ db, store, dataDir, reindex });
  const helpRoutes = createHelpRoutes(
    createHelpService({
      db,
      store,
      dataDir,
      manualDir: deps.manualDir ?? DEFAULT_MANUAL_DIR,
      reindex,
      removeFromIndex: (relPath) => indexer.removeFile(relPath),
    }),
  );
  /** 每次进程启动不同：前端重连后发现它变了，就知道服务重启过，整体刷新一次 */
  const bootId = randomUUID();

  return async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const seg = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    if (seg[0] !== "api") return false;
    const route = seg.slice(1);

    try {
      const reviewResult = await reviewRoutes(method, route, url, () => readJson(req));
      if (reviewResult !== undefined) {
        sendJson(res, 200, reviewResult);
        return true;
      }
      const bookResult = await bookRoutes(method, route, url, () => readJson(req));
      if (bookResult !== undefined) {
        sendJson(res, 200, bookResult);
        return true;
      }
      const templatesResult = await templatesRoutes(method, route, () => readJson(req));
      if (templatesResult !== undefined) {
        sendJson(res, 200, templatesResult);
        return true;
      }
      const helpResult = helpRoutes(method, route);
      if (helpResult !== undefined) {
        sendJson(res, 200, helpResult);
        return true;
      }

      // /api/notes
      if (route[0] === "notes" && route.length === 1) {
        if (method === "GET") {
          const type = url.searchParams.get("type");
          const tag = url.searchParams.get("tag");
          const rawGroup = url.searchParams.get("group");
          const where: string[] = [];
          const params: Array<string> = [];
          if (type) {
            where.push("n.type = ?");
            params.push(type);
          }
          if (tag) {
            where.push("n.id IN (SELECT note_id FROM tags WHERE tag = ?)");
            params.push(tag);
          }
          if (rawGroup && rawGroup.trim().toLowerCase() === "none") {
            where.push("(n.group_name IS NULL OR n.group_name = '')");
          } else if (rawGroup) {
            // 父分组包含它的子项目（agent → agent/looprun）
            const filter = groupFilterSql("n.group_name", rawGroup);
            where.push(filter.sql);
            params.push(...filter.params);
          }
          // 分页（perf-004）：以前写死 LIMIT 2000，超过的笔记看不到也没有提示
          const { limit, offset } = pageParams(url);
          const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
          const total = (db.prepare(`SELECT COUNT(*) AS c FROM notes n ${whereSql}`).get(...params) as { c: number }).c;
          const rows = db
            .prepare(
              `SELECT n.id, n.path, n.title, n.type, n.created, n.updated, n.excerpt, n.group_name AS "group"
                 FROM notes n ${whereSql}
                ORDER BY n.updated DESC, n.path LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as NoteRow[];
          // 只取这一页笔记的标签
          const byNote = new Map<string, string[]>();
          if (rows.length > 0) {
            const tagRows = db
              .prepare(`SELECT note_id, tag FROM tags WHERE note_id IN (${rows.map(() => "?").join(", ")})`)
              .all(...rows.map((row) => row.id)) as Array<{ note_id: string; tag: string }>;
            for (const t of tagRows) {
              const list = byNote.get(t.note_id) ?? [];
              list.push(t.tag);
              byNote.set(t.note_id, list);
            }
          }
          sendJson(res, 200, {
            items: rows.map((row) => summarize(row, (byNote.get(row.id) ?? []).sort())),
            total,
            offset,
            limit,
          });
          return true;
        }
        if (method === "POST") {
          const body = await readJson(req);
          let text = typeof body.body === "string" ? body.body : "";
          const type: NoteType =
            body.type === "idea" || body.type === "source" || body.type === "index" ? (body.type as NoteType) : "note";
          const groupName = groupValue(body.group);
          // 模板（tpl-001）只给普通笔记，想法、来源、目录不套用。
          // 显式指定的：记下模板名，正文空着就预填骨架；没指定的：只在正文空着时自动套用组的默认模板，
          // 免得「正文是别处来的、文件头却写着某个模板」
          const template =
            type === "note" && (body.template !== undefined || !text.trim())
              ? resolveNewNoteTemplate(dataDir, groupName, body.template)
              : null;
          if (template && !text.trim()) text = templateSkeleton(template);
          const group = groupInput(body.group);
          const note = store.create({
            title: typeof body.title === "string" ? body.title : undefined,
            body: text,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            type,
            source: typeof body.source === "string" ? body.source : undefined,
            group,
            template: template?.name ?? null,
          });
          reindex(note.relPath);
          sendJson(res, 201, {
            id: note.id,
            relPath: note.relPath,
            hash: note.hash,
            meta: note.parsed.meta,
            body: note.parsed.body,
          });
          return true;
        }
      }

      // /api/notes/import（import-001）：拖进来的一个 .md 导入成新笔记；同样要排在 /api/notes/:id 之前
      if (route[0] === "notes" && route.length === 2 && route[1] === "import" && method === "POST") {
        const payload = await readJson(req);
        const fileName = typeof payload.fileName === "string" ? payload.fileName.trim() : "";
        const content = typeof payload.content === "string" ? payload.content : null;
        if (!fileName || !isMarkdownFileName(fileName)) throw new HttpError(400, "只能导入 .md 文件");
        if (content === null) throw new HttpError(400, "缺少文件内容");
        if (Buffer.byteLength(content, "utf8") > IMPORT_MAX_BYTES) {
          throw new HttpError(413, `文件超过 ${IMPORT_MAX_BYTES / 1024 / 1024}MB，不能导入`);
        }
        if (content.includes("\uFFFD")) throw new HttpError(400, "文件不是 UTF-8 编码（读出来有乱码），先另存为 UTF-8 再导入");
        const title = typeof payload.title === "string" ? payload.title : undefined;
        if (title !== undefined && ([...title.trim()].length > 200 || /[\u0000-\u001f]/.test(title))) {
          throw new HttpError(400, "参数错误：标题太长或有不可见字符");
        }
        const group = groupInput(payload.group);
        const note = store.importNote({
          fileName,
          content,
          title,
          group,
          idTaken: (id) => db.prepare("SELECT 1 FROM notes WHERE id = ?").get(id) !== undefined,
        });
        reindex(note.relPath);
        sendJson(res, 201, {
          id: note.id,
          relPath: note.relPath,
          hash: note.hash,
          meta: note.parsed.meta,
          body: note.parsed.body,
        });
        return true;
      }

      // /api/notes/move（批量）——必须排在 /api/notes/:id 之前，否则 "move" 会被当成笔记 id
      if (route[0] === "notes" && route.length === 2 && route[1] === "move" && method === "POST") {
        const payload = await readJson(req);
        const ids = Array.isArray(payload.ids) ? payload.ids.map(String).filter(Boolean) : [];
        if (ids.length === 0) throw new HttpError(400, "参数错误：ids 不能为空");
        if (ids.length > 200) throw new HttpError(400, "参数错误：一次最多移动 200 篇");
        // 缺字段不能默认成 null：那等于静默把一批笔记的 group 行删掉（显式传 null 才算移出）
        if (!("group" in payload)) throw new HttpError(400, "参数错误：缺少 group 字段（移出分组请传 null）");
        const group = groupValue(payload.group);

        const moved: string[] = [];
        const failed: Array<{ id: string; reason: string }> = [];
        for (const id of ids) {
          try {
            const row = findNote(id);
            store.setGroup(row.path, group, { baseHash: row.hash ?? undefined });
            reindex(row.path);
            moved.push(id);
          } catch (err) {
            failed.push({
              id,
              reason: err instanceof ConflictError ? "文件已被改动，请刷新后重试" : (err as Error).message,
            });
          }
        }
        // 只有真的移动成功了才登记分组：失败的请求不该凭空多出一个空组
        if (group && moved.length > 0) upsertGroup(dataDir, group);
        sendJson(res, 200, { moved, failed });
        return true;
      }

      // /api/notes/:id/move（单篇）
      if (route[0] === "notes" && route.length === 3 && route[2] === "move" && method === "POST") {
        const payload = await readJson(req);
        if (!("group" in payload)) throw new HttpError(400, "参数错误：缺少 group 字段");
        const group = groupValue(payload.group);
        const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : undefined;
        const row = findNote(route[1]);
        try {
          const moved = store.setGroup(row.path, group, { baseHash });
          if (group) upsertGroup(dataDir, group);
          reindex(row.path);
          sendJson(res, 200, {
            ok: true,
            id: moved.id,
            relPath: moved.relPath,
            hash: moved.hash,
            group: moved.parsed.meta.group ?? null,
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            sendJson(res, 409, {
              error: "文件已被外部改动，请刷新后重试",
              // hash 与 currentHash 都给：move 历史上用 hash，PUT 用 currentHash，前端两边都认
              hash: err.currentHash,
              currentHash: err.currentHash,
              diskUpdated: err.diskUpdated,
            });
            return true;
          }
          throw err;
        }
        return true;
      }

      // /api/notes/:id/history[/:versionId[/restore]]
      if (route[0] === "notes" && route.length >= 3 && route[2] === "history") {
        const row = findNote(route[1]);
        const versionId = route[3];
        if (versionId !== undefined && !isValidVersionId(versionId)) {
          throw new HttpError(400, "版本 ID 不合法");
        }
        try {
          if (route.length === 3 && method === "GET") {
            const note = store.read(row.path);
            sendJson(res, 200, { items: store.listHistory(note.id) });
            return true;
          }
          if (route.length === 4 && method === "GET") {
            const note = store.read(row.path);
            const version = store.readVersion(note.id, versionId);
            const { raw: _raw, ...rest } = version;
            sendJson(res, 200, rest);
            return true;
          }
          if (route.length === 5 && route[4] === "restore" && method === "POST") {
            const payload = await readJson(req);
            const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : "";
            if (!baseHash) throw new HttpError(400, "缺少 baseHash 字段");
            indexer.ignoreNext(row.path);
            const restored = store.restoreVersion(row.path, versionId, baseHash);
            indexer.indexFile(row.path);
            sendJson(res, 200, {
              id: restored.id,
              relPath: restored.relPath,
              hash: restored.hash,
              meta: restored.parsed.meta,
              body: restored.parsed.body,
            });
            return true;
          }
        } catch (err) {
          if (err instanceof ConflictError) {
            sendJson(res, 409, {
              error: "文件已被外部修改",
              currentHash: err.currentHash,
              diskUpdated: err.diskUpdated,
            });
            return true;
          }
          if (err instanceof HistoryNotFoundError) throw new HttpError(404, err.message);
          if (err instanceof Error && err.message.startsWith("参数错误")) throw new HttpError(400, err.message);
          throw err;
        }
        throw new HttpError(405, "不支持的请求方法");
      }

      // /api/notes/:id
      if (route[0] === "notes" && route.length === 2) {
        const id = route[1];
        if (method === "GET") {
          const row = findNote(id);
          const note = store.read(row.path);
          sendJson(res, 200, {
            id: row.id,
            relPath: row.path,
            meta: note.parsed.meta,
            body: note.parsed.body,
            hash: note.hash,
            mtime: note.mtime,
            tags: tagsOf(row.id),
            group: note.parsed.meta.group ?? null,
          });
          return true;
        }
        if (method === "PUT") {
          const payload = await readJson(req);
          const row = findNote(id);
          const body = typeof payload.body === "string" ? payload.body : null;
          const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : "";
          if (body === null) throw new HttpError(400, "缺少 body 字段");
          const patch: { title?: string; tags?: string[]; template?: string | null } = {};
          if (typeof payload.title === "string" && payload.title.trim()) patch.title = payload.title.trim();
          // template（tpl-001）：字符串 = 记下这个模板名，null = 去掉文件头那一行；不要求模板还存在
          if (payload.template === null) patch.template = null;
          else if (typeof payload.template === "string") {
            const name = payload.template.trim();
            if ([...name].length > 40 || /[\u0000-\u001f]/.test(name)) throw new HttpError(400, "参数错误：template 不合法");
            patch.template = name || null;
          }
          if (Array.isArray(payload.tags)) patch.tags = payload.tags.map(String);
          // 前端只能要求 edit / ai 两种存档点；restore、agent 等由服务端自己决定
          const checkpoint: HistoryReason | undefined =
            payload.checkpoint === "edit" || payload.checkpoint === "ai" ? payload.checkpoint : undefined;
          try {
            indexer.ignoreNext(row.path);
            const saved = store.save(row.path, body, baseHash, patch, { checkpoint });
            const indexed = indexer.indexFile(row.path);
            sendJson(res, 200, {
              id: saved.id,
              relPath: saved.relPath,
              hash: saved.hash,
              meta: saved.parsed.meta,
              body: saved.parsed.body,
              // perf-001：前端据此决定要不要刷新左栏 / 反链，并就地更新列表里的摘要和标签
              excerpt: indexed?.excerpt ?? "",
              indexTags: indexed?.tags ?? saved.parsed.meta.tags,
              changes: indexed?.changes ?? { title: true, tags: true, meta: true, links: true },
            });
          } catch (err) {
            if (err instanceof ConflictError) {
              sendJson(res, 409, {
                error: "文件已被外部修改",
                currentHash: err.currentHash,
                diskUpdated: err.diskUpdated,
              });
              return true;
            }
            throw err;
          }
          return true;
        }
        if (method === "DELETE") {
          const row = findNote(id);
          const { name } = store.moveToTrash(row.path);
          indexer.removeFile(row.path);
          sendJson(res, 200, { ok: true, name });
          return true;
        }
      }

      if (route[0] === "search" && route.length === 1 && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const tag = url.searchParams.get("tag") ?? undefined;
        const limitRaw = Number(url.searchParams.get("limit") ?? "20");
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 20;
        sendJson(res, 200, { items: search(db, q, { tag, limit }) });
        return true;
      }

      // —— 导出（export-001）：pdf 由后台浏览器生成；html 给找不到浏览器时的打印对话框兜底 ——
      if (route[0] === "export" && route.length === 2 && (route[1] === "pdf" || route[1] === "html") && method === "POST") {
        const payload = await readJson(req);
        const id = typeof payload.id === "string" ? payload.id : "";
        if (!id) throw new HttpError(400, "缺少 id");
        const options: ExportOptions = {
          layout: exportLayout(payload.layout),
          dark: payload.dark === true,
          meta: payload.meta !== false,
        };
        const row = findNote(id);
        const note = store.read(row.path);
        const meta = note.parsed.meta;
        const html = buildExportHtml(
          { title: meta.title, body: note.parsed.body, updated: meta.updated, group: meta.group ?? null, tags: meta.tags },
          options,
          loadExportCss(),
          inlineImages(store, row.path),
        );
        await sendExport(res, route[1], html, exportFileName(meta.title));
        return true;
      }

      // —— 整本导出（book-003）：连读的章节顺序，封面 + 目录页 + 每章新起一页 ——
      if (route[0] === "export" && route.length === 3 && route[1] === "book" && (route[2] === "pdf" || route[2] === "html") && method === "POST") {
        const payload = await readJson(req);
        const group = groupParam(payload.group);
        const book = bookService.buildBook(group);
        const chapters = book.chapters.flatMap((chapter) =>
          chapter.kind === "note"
            ? [{ title: chapter.title, body: chapter.body, path: chapter.path, from: chapter.foreign ? chapter.group : null }]
            : [],
        );
        if (chapters.length === 0) throw new HttpError(400, "这个项目还没有可导出的章节");
        const title = group.includes("/") ? group.slice(group.indexOf("/") + 1) : group;
        const html = buildBookExportHtml(
          {
            title,
            group,
            overview: book.index ? { body: book.index.body, path: book.index.path, title: book.index.title } : null,
            chapters,
            date: toLocalIso((deps.now ?? (() => new Date()))()).slice(0, 10),
          },
          { layout: exportLayout(payload.layout), dark: payload.dark === true },
          loadExportCss(),
          imageInliner(store),
        );
        // 整本可能上百页：比单篇多给些时间
        await sendExport(res, route[2], html, exportFileName(title), 120_000);
        return true;
      }

      if (route[0] === "backlinks" && route.length === 2 && method === "GET") {
        const id = route[1];
        const row = findNote(id);
        const backlinks = db
          .prepare(
            `SELECT DISTINCT n.id, n.path, n.title FROM links l
               JOIN notes n ON n.id = l.src_id
              WHERE l.target_id = ? OR (l.target_id IS NULL AND (l.target_title = ?
                 OR l.target_title IN (SELECT alias FROM aliases WHERE note_id = ?)))`,
          )
          .all(id, row.title, id) as Array<{ id: string; path: string; title: string }>;
        const outlinks = db
          .prepare("SELECT target_title, target_id FROM links WHERE src_id = ?")
          .all(id) as Array<{ target_title: string; target_id: string | null }>;
        sendJson(res, 200, {
          backlinks: backlinks.map((b) => ({ id: b.id, title: b.title, relPath: b.path })),
          outlinks: outlinks.map((o) => ({
            title: o.target_title,
            targetId: o.target_id,
            resolved: Boolean(o.target_id),
          })),
        });
        return true;
      }

      if (route[0] === "timeline" && route.length === 1 && method === "GET") {
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        const where: string[] = [];
        const params: string[] = [];
        if (from) {
          where.push("created >= ?");
          params.push(from);
        }
        if (to) {
          where.push("created <= ?");
          params.push(to);
        }
        const rows = db
          .prepare(
            `SELECT id, path, title, type, created, updated FROM notes
              ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY created DESC, updated DESC`,
          )
          .all(...params) as Array<{
          id: string;
          path: string;
          title: string;
          type: string;
          created: string;
          updated: string;
        }>;
        // 别名（link-003）：前端靠时间线判断「已知笔记」、点双链跳转、[[ 补全
        const aliasesOf = new Map<string, string[]>();
        for (const a of db.prepare("SELECT note_id, alias FROM aliases ORDER BY alias").all() as Array<{ note_id: string; alias: string }>) {
          const list = aliasesOf.get(a.note_id) ?? [];
          list.push(a.alias);
          aliasesOf.set(a.note_id, list);
        }
        sendJson(res, 200, {
          items: rows.map((r) => ({
            id: r.id,
            relPath: r.path,
            title: r.title,
            aliases: aliasesOf.get(r.id) ?? [],
            type: r.type,
            created: r.created,
            updated: r.updated,
          })),
        });
        return true;
      }

      if (route[0] === "tags" && route.length === 1 && method === "GET") {
        const rows = db
          .prepare("SELECT tag, COUNT(*) AS count FROM tags GROUP BY tag ORDER BY count DESC, tag")
          .all() as Array<{ tag: string; count: number }>;
        sendJson(res, 200, { items: rows });
        return true;
      }

      // 笔记变化推送（SSE）：只说哪篇变了，不带正文
      if (route[0] === "events" && route.length === 1 && method === "GET") {
        const session = sseStart(res);
        session.send("hello", { bootId, stamp: deps.stamp ?? null });
        const batcher = new ChangeBatcher({ send: (message) => session.send("notes", message) });
        const unsubscribe = indexer.onChange((event) => batcher.push(event));
        await new Promise<void>((resolve) => {
          if (session.signal.aborted) resolve();
          else session.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        unsubscribe();
        batcher.close();
        await session.close();
        return true;
      }

      // 外部删除了正打开的笔记：把编辑器里的内容存进回收站
      if (route[0] === "trash" && route[1] === "salvage" && route.length === 2 && method === "POST") {
        const payload = await readJson(req);
        const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
        const body = typeof payload.body === "string" ? payload.body : null;
        const raw = (payload.meta ?? {}) as Record<string, unknown>;
        if (!relPath || body === null || typeof raw !== "object") throw new HttpError(400, "需要 relPath、meta、body");
        const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
        const type =
          raw.type === "idea" || raw.type === "source" || raw.type === "index" ? (raw.type as NoteType) : "note";
        const meta: NoteMeta = {
          id: str(raw.id),
          title: str(raw.title, "未命名"),
          created: str(raw.created),
          updated: str(raw.updated),
          type,
          tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
        };
        const group = str(raw.group);
        if (group) meta.group = group;
        const source = str(raw.source);
        if (source) meta.source = source;
        let result: { name: string; skipped: boolean };
        try {
          result = store.salvageToTrash(relPath, meta, body);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (route[0] === "trash" && route.length === 1 && method === "GET") {
        // 打开回收站时顺手清掉过期条目，页面上就不会出现「已过期但还在」的条目
        store.purgeTrash();
        sendJson(res, 200, { items: store.listTrash(), retentionDays: TRASH_RETENTION_DAYS });
        return true;
      }

      // 清空回收站（前端先二次确认）；不能撤销
      if (route[0] === "trash" && route.length === 1 && method === "DELETE") {
        const { removed } = store.emptyTrash();
        sendJson(res, 200, { ok: true, removed });
        return true;
      }

      if (route[0] === "trash" && route.length === 3 && route[2] === "restore" && method === "POST") {
        let restored;
        try {
          restored = store.restore(route[1]);
        } catch (err) {
          // fix-210：非法条目名 / 回收站里没有：是请求的问题，回 400 而不是 500
          const message = (err as Error).message;
          if (/^(非法的回收站条目名|回收站里没有)/.test(message)) throw new HttpError(400, message);
          throw err;
        }
        reindex(restored.relPath);
        sendJson(res, 200, { ok: true, relPath: restored.relPath });
        return true;
      }

      // 图片附件（media-001）：上传。JSON + base64（写接口只收 JSON），单独放宽请求体上限
      if (route[0] === "attachments" && route.length === 1 && method === "POST") {
        const payload = await readJson(req, MAX_UPLOAD_BODY);
        const noteId = typeof payload.noteId === "string" ? payload.noteId : "";
        const data = typeof payload.dataBase64 === "string" ? payload.dataBase64 : "";
        if (!noteId || !data) throw new HttpError(400, "需要 noteId 和 dataBase64");
        const row = findNote(noteId);
        try {
          const saved = saveAttachment(store, {
            noteRelPath: row.path,
            name: typeof payload.name === "string" ? payload.name : undefined,
            data: Buffer.from(data, "base64"),
            now: deps.now?.(),
          });
          sendJson(res, 201, saved);
        } catch (err) {
          if (err instanceof AttachmentError) throw new HttpError(err.status, err.message);
          throw err;
        }
        return true;
      }

      // 图片附件：读笔记库里的图片（只限图片、只限库内）
      if (route[0] === "files" && route.length >= 2 && (method === "GET" || method === "HEAD")) {
        // ![[图片]] 会给一个备选位置（先笔记目录、再 attachments/）
        const tryServe = (rel: string): { abs: string; type: string } | null => {
          try {
            return servedFile(store, rel);
          } catch {
            return null; // 越界：和不存在一样回 404，不透露原因
          }
        };
        const fallback = url.searchParams.get("fallback");
        const file = tryServe(route.slice(1).join("/")) ?? (fallback ? tryServe(fallback) : null);
        if (!file) throw new HttpError(404, "文件不存在");
        const stat = fs.statSync(file.abs);
        const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
        const headers: Record<string, string> = {
          "content-type": file.type,
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
          etag,
        };
        // SVG 可能带脚本：直接在标签页打开也不让它执行
        if (file.type === "image/svg+xml") headers["content-security-policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, headers);
          res.end();
          return true;
        }
        headers["content-length"] = String(stat.size);
        res.writeHead(200, headers);
        if (method === "HEAD") res.end();
        else fs.createReadStream(file.abs).pipe(res);
        return true;
      }

      if (route[0] === "capture" && route.length === 1 && method === "POST") {
        const payload = await readJson(req);
        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        if (!text) throw new HttpError(400, "text 不能为空");
        const note = store.create({
          body: text,
          type: "idea",
          tags: Array.isArray(payload.tags) ? payload.tags.map(String) : undefined,
        });
        reindex(note.relPath);
        sendJson(res, 201, { id: note.id, relPath: note.relPath, title: note.parsed.meta.title });
        return true;
      }

      if (route[0] === "index" && route[1] === "file" && method === "POST") {
        const payload = await readJson(req);
        const relPath = typeof payload.path === "string" ? payload.path : "";
        if (!relPath) throw new HttpError(400, "path 不能为空");
        try {
          indexer.indexFile(relPath);
        } catch (err) {
          throw new HttpError(400, `索引失败：${(err as Error).message}`);
        }
        sendJson(res, 200, { ok: true, path: relPath });
        return true;
      }

      if (route[0] === "reindex" && route.length === 1 && method === "POST") {
        sendJson(res, 200, { ok: true, ...indexer.reindexAll({ force: true }) });
        return true;
      }

      // 密钥加密存放（sec-001）：钥匙在哪、有几处已保存的密钥解不开
      if (route[0] === "secrets" && route[1] === "status" && route.length === 2 && method === "GET") {
        sendJson(res, 200, secretStatus(dataDir));
        return true;
      }

      if (route[0] === "config" && route.length === 1) {
        if (method === "GET") {
          // ai-001：右栏 AI 等用的是当前服务商，这里回报的也是它
          const active = loadActiveAi(dataDir);
          sendJson(res, 200, { ...maskConfig(active), provider: active?.label ?? "" });
          return true;
        }
        if (method === "PUT") {
          const payload = await readJson(req);
          const patch: Partial<AiConfig> = {};
          if (typeof payload.baseUrl === "string" && payload.baseUrl.trim()) patch.baseUrl = payload.baseUrl.trim();
          if (typeof payload.apiKey === "string" && payload.apiKey.trim()) patch.apiKey = payload.apiKey.trim();
          if (typeof payload.model === "string" && payload.model.trim()) patch.model = payload.model.trim();
          if (typeof payload.temperature === "number") patch.temperature = payload.temperature;
          if (typeof payload.maxTokens === "number") patch.maxTokens = Math.max(256, Math.floor(payload.maxTokens));
          const saved = saveAiConfig(dataDir, patch);
          // ai-001：已经保存过服务商时，旧接口改的是当前服务商，否则改了也不生效
          const section = readSection<{ items?: unknown[] }>(dataDir, "providers");
          if (Array.isArray(section.items) && section.items.length > 0) {
            const current = loadProviders(dataDir);
            saveProviders(dataDir, {
              items: current.items.map((item) =>
                item.id === current.activeId
                  ? {
                      ...item,
                      apiKey: patch.apiKey ?? "",
                      ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {}),
                      ...(patch.model ? { defaultModel: patch.model, models: item.models.includes(patch.model) ? item.models : [patch.model, ...item.models] } : {}),
                    }
                  : { ...item, apiKey: "" },
              ),
            });
          }
          sendJson(res, 200, maskConfig(saved));
          return true;
        }
      }

      if (route[0] === "ai" && route[1] === "accept" && method === "POST") {
        const payload = await readJson(req);
        const callId = Number(payload.callId);
        if (!Number.isFinite(callId)) throw new HttpError(400, "callId 无效");
        db.prepare("UPDATE ai_calls SET inserted = 1 WHERE id = ?").run(callId);
        sendJson(res, 200, { ok: true });
        return true;
      }

      // —— AI 生成模板（tpl-003）：只回模板，不写盘 ——
      if (route[0] === "ai" && route[1] === "template" && route.length === 2 && method === "POST") {
        const payload = await readJson(req);
        const controller = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) controller.abort();
        };
        res.on("close", onClose);
        try {
          const result = await generateTemplate({
            dataDir,
            payload,
            readNote: (id) => {
              const row = findNote(id);
              const note = store.read(row.path);
              return { title: note.parsed.meta.title, body: stripHtmlComments(note.parsed.body) };
            },
            fetchImpl: deps.aiFetch,
            signal: controller.signal,
            record: (model, output) =>
              Number(
                db
                  .prepare(
                    "INSERT INTO ai_calls (note_id, mode, model, created, output, inserted) VALUES (NULL, 'template', ?, ?, ?, 0)",
                  )
                  .run(model, toLocalIso((deps.now ?? (() => new Date()))()), output).lastInsertRowid,
              ),
          });
          sendJson(res, 200, result);
        } catch (err) {
          if (!(err instanceof TemplateGenHttpError)) throw err;
          if (err.status === 499) res.end();
          else sendJson(res, err.status, { error: err.message, code: err.code });
        } finally {
          res.off("close", onClose);
        }
        return true;
      }

      // —— 按模板规整（tpl-002）：只回规整好的正文和分配方案，不写盘 ——
      if (route[0] === "ai" && route[1] === "arrange" && route.length === 2 && method === "POST") {
        const payload = await readJson(req);
        const id = typeof payload.id === "string" ? payload.id : "";
        const templateName = typeof payload.template === "string" ? payload.template.trim() : "";
        if (!id) throw new HttpError(400, "缺少 id");
        if (!templateName) throw new HttpError(400, "缺少 template");
        const row = findNote(id);
        const stored = store.read(row.path);
        const controller = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) controller.abort();
        };
        res.on("close", onClose);
        try {
          const result = await arrangeNote({
            dataDir,
            note: { title: stored.parsed.meta.title, body: stored.parsed.body, hash: stored.hash },
            templateName,
            baseHash: typeof payload.baseHash === "string" ? payload.baseHash : undefined,
            mode: payload.mode === "free" ? "free" : "strict",
            fetchImpl: deps.aiFetch,
            signal: controller.signal,
            record: (model, output) =>
              Number(
                db
                  .prepare(
                    "INSERT INTO ai_calls (note_id, mode, model, created, output, inserted) VALUES (?, 'arrange', ?, ?, ?, 0)",
                  )
                  .run(row.id, model, toLocalIso((deps.now ?? (() => new Date()))()), output).lastInsertRowid,
              ),
          });
          sendJson(res, 200, result);
        } catch (err) {
          if (!(err instanceof ArrangeHttpError)) throw err;
          if (err.status === 499) {
            res.end();
          } else {
            sendJson(res, err.status, { error: err.message, code: err.code, ...err.extra });
          }
        } finally {
          res.off("close", onClose);
        }
        return true;
      }

      if (route[0] === "ai" && route.length === 2 && method === "POST") {
        const mode = route[1] as AiMode;
        if (!AI_MODES.includes(mode)) throw new HttpError(404, `未知的 AI 动作：${mode}`);
        const cfg = loadActiveAi(dataDir);
        if (!cfg) {
          sendJson(res, 503, {
            error: "AI 未配置：请在 AI 服务商设置里填地址、API Key 和模型",
            code: "AI_UNCONFIGURED",
          });
          return true;
        }
        const payload = await readJson(req);
        let noteTitle = typeof payload.title === "string" ? payload.title : "";
        let noteBody = typeof payload.body === "string" ? payload.body : "";
        let noteId: string | null = null;
        if (typeof payload.noteId === "string" && payload.noteId) {
          const row = findNote(payload.noteId);
          const note = store.read(row.path);
          noteId = row.id;
          noteTitle = note.parsed.meta.title;
          noteBody = note.parsed.body;
        }
        const selection = typeof payload.selection === "string" ? payload.selection : undefined;
        const question = typeof payload.question === "string" ? payload.question : undefined;
        const related = (selection || noteTitle)
          ? search(db, (selection || noteTitle).slice(0, 60), { limit: 4 })
              .filter((hit) => hit.id !== noteId)
              .map((hit) => ({
                title: hit.title,
                excerpt: hit.snippet.replace(/<\/?mark>/g, ""),
              }))
          : [];

        const messages = buildMessages(mode, { noteTitle, noteBody, selection, question, related });
        // 改稿类要输出整篇正文，用用户配的 maxTokens 容易在中途被截断，给一个下限。
        const callCfg = REWRITE_MODES.has(mode)
          ? { ...cfg, maxTokens: Math.max(cfg.maxTokens, 4096) }
          : cfg;
        const callId = Number(
          db
            .prepare(
              "INSERT INTO ai_calls (note_id, mode, model, created, output, inserted) VALUES (?, ?, ?, ?, '', 0)",
            )
            .run(noteId, mode, callCfg.model, toLocalIso((deps.now ?? (() => new Date()))())).lastInsertRowid,
        );

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        // 前端关页面/取消时立刻掐掉上游，不要继续读完并计费
        const controller = new AbortController();
        const onClose = (): void => {
          if (!res.writableEnded) controller.abort();
        };
        res.on("close", onClose);
        let output = "";
        try {
          for await (const delta of streamActiveAi(callCfg, messages, deps.aiFetch, controller.signal)) {
            output += delta;
            res.write(`data: ${JSON.stringify({ delta })}\n\n`);
          }
          db.prepare("UPDATE ai_calls SET output = ? WHERE id = ?").run(output, callId);
          res.write(`event: done\ndata: ${JSON.stringify({ callId })}\n\n`);
          res.end();
        } catch (err) {
          const code = err instanceof AiEmptyError ? "AI_EMPTY" : (err as { code?: string }).code ?? "AI_ERROR";
          const message =
            err instanceof AiEmptyError
              ? "模型没给出正文，换个说法或调大长度（maxTokens）"
              : (err as Error).message;
          if (output) {
            db.prepare("UPDATE ai_calls SET output = ? WHERE id = ?").run(output, callId);
          }
          if (code === "AI_CANCELLED") {
            res.end();
          } else {
            res.write(`event: error\ndata: ${JSON.stringify({ code, message, callId })}\n\n`);
            res.end();
          }
        } finally {
          res.off("close", onClose);
        }
        return true;
      }

      // —— AI 对话助手（agent）——
      if (route[0] === "agent") {
        const providersOf = () => loadProviders(dataDir);
        const readRoots = (): string[] => {
          const section = readSection<{ readRoots?: string[] }>(dataDir, "agent");
          const list = Array.isArray(section.readRoots)
            ? section.readRoots.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            : [];
          return list.length > 0 ? list : [store.notesRoot];
        };
        const toolsOf = () =>
          createTools({ db, store, notesRoot: store.notesRoot, readRoots: readRoots(), dataDir });
        const chatError = (err: unknown): never => {
          const e = err as ChatError;
          throw new HttpError(e.code === "NOT_FOUND" ? 404 : 400, e.message);
        };
        const chatHttpError = (err: unknown): HttpError => {
          const e = err as ChatError;
          return new HttpError(e.code === "NOT_FOUND" ? 404 : 400, e.message);
        };

        if (route[1] === "providers" && route.length === 2 && method === "GET") {
          sendJson(res, 200, maskProviders(providersOf()));
          return true;
        }

        if (route[1] === "providers" && route.length === 2 && method === "PUT") {
          const payload = await readJson(req);
          saveProviders(dataDir, {
            activeId: typeof payload.activeId === "string" ? payload.activeId : undefined,
            items: Array.isArray(payload.items) ? (payload.items as never[]) : undefined,
            // fix-210：设置里点「清除 Key」的服务商
            clearApiKeys: Array.isArray(payload.clearApiKeys) ? payload.clearApiKeys.map(String) : undefined,
          });
          sendJson(res, 200, maskProviders(providersOf()));
          return true;
        }

        if (route[1] === "providers" && route.length === 4 && route[3] === "test" && method === "POST") {
          let runtime;
          try {
            runtime = runtimeOf(providersOf(), route[2]);
          } catch (err) {
            const e = err as { code?: string; message: string };
            sendJson(res, 400, { ok: false, error: e.message, code: e.code ?? "NO_PROVIDER" });
            return true;
          }
          let sample = "";
          try {
            const stream = deps.agentStream ?? streamTurn;
            for await (const event of stream(
              { ...runtime, maxTokens: 64 },
              { system: "你只需回答两个字：可用", messages: [{ role: "user", content: "连通性测试" }], tools: [] },
              deps.aiFetch,
            )) {
              if (event.type === "text") sample += event.delta;
            }
          } catch (err) {
            const e = err as { code?: string; message: string };
            sendJson(res, 502, { ok: false, error: e.message, code: e.code ?? "AI_ERROR" });
            return true;
          }
          sendJson(res, 200, { ok: true, model: runtime.model, sample: sample.slice(0, 60) });
          return true;
        }

        if (route[1] === "chats" && route.length === 2 && method === "GET") {
          sendJson(res, 200, { items: listChats(dataDir) });
          return true;
        }

        if (route[1] === "chats" && route.length === 2 && method === "POST") {
          const payload = await readJson(req);
          const cfg = providersOf();
          const active = cfg.items.find((item) => item.id === cfg.activeId);
          const chat = createChat(dataDir, {
            providerId: typeof payload.providerId === "string" ? payload.providerId : cfg.activeId,
            model: typeof payload.model === "string" ? payload.model : active?.defaultModel ?? "",
          });
          sendJson(res, 201, chat);
          return true;
        }

        if (route[1] === "chats" && route.length === 3) {
          const chatId = route[2];
          if (method === "GET") {
            try {
              sendJson(res, 200, getChat(dataDir, chatId));
            } catch (err) {
              chatError(err);
            }
            return true;
          }
          if (method === "PATCH") {
            const payload = await readJson(req);
            try {
              sendJson(
                res,
                200,
                patchChat(dataDir, chatId, {
                  title: typeof payload.title === "string" ? payload.title : undefined,
                  model: typeof payload.model === "string" ? payload.model : undefined,
                  providerId: typeof payload.providerId === "string" ? payload.providerId : undefined,
                }),
              );
            } catch (err) {
              chatError(err);
            }
            return true;
          }
          if (method === "DELETE") {
            try {
              deleteChat(dataDir, chatId);
              sendJson(res, 200, { ok: true });
            } catch (err) {
              chatError(err);
            }
            return true;
          }
        }

        if (route[1] === "chats" && route.length === 4 && route[3] === "messages" && method === "POST") {
          let chat;
          try {
            chat = getChat(dataDir, route[2]);
          } catch (err) {
            throw chatHttpError(err);
          }
          const payload = await readJson(req);
          const text = typeof payload.text === "string" ? payload.text.trim() : "";
          if (!text) throw new HttpError(400, "消息不能为空");

          let runtime;
          try {
            runtime = runtimeOf(
              providersOf(),
              typeof payload.providerId === "string" ? payload.providerId : chat.providerId,
              typeof payload.model === "string" ? payload.model : chat.model,
            );
          } catch (err) {
            const e = err as { code?: string; message: string };
            sendJson(res, 400, { error: e.message, code: e.code ?? "NO_PROVIDER" });
            return true;
          }

          const session = sseStart(res);
          try {
            await runTurn(
              {
                dataDir,
                chatId: chat.id,
                text,
                tools: toolsOf(),
                runtime,
                fetchImpl: deps.aiFetch,
                signal: session.signal,
                now: deps.now,
                streamTurn: deps.agentStream,
              },
              (event) => session.send(event.type, event),
            );
          } finally {
            await session.close();
          }
          return true;
        }

        if (route[1] === "plans" && route.length === 3 && method === "GET") {
          const found = findPlan(dataDir, route[2]);
          if (!found) throw new HttpError(404, "计划不存在");
          sendJson(res, 200, { chatId: found.chat.id, plan: found.plan });
          return true;
        }

        if (route[1] === "plans" && route.length === 4 && route[3] === "execute" && method === "POST") {
          // fix-201：先读完请求体，再「查状态 → 执行 → 写回状态」一气呵成（中间没有 await），
          // 同一个计划的两次请求不会都通过检查、执行两遍
          const payload = await readJson(req);
          const skip = Array.isArray(payload.skip) ? payload.skip.map(Number).filter(Number.isFinite) : [];
          const found = findPlan(dataDir, route[2]);
          if (!found) throw new HttpError(404, "计划不存在");
          if (found.plan.status !== "pending") throw new HttpError(400, "这批改动已经执行或撤销过了，不能重复执行");
          let results;
          try {
            ({ results } = executePlan({ store, indexer, dataDir }, found.plan, { skip }));
          } catch (err) {
            if (err instanceof AlreadyExecutedError) throw new HttpError(400, err.message);
            throw err;
          }
          const ok = results.filter((item) => item.status === "ok").length;
          // 一条都没成功：保持待审批，处理完冲突可以再执行；有成功的才算执行过
          const status = ok > 0 ? ("executed" as const) : ("pending" as const);
          const plans = found.chat.plans.map((entry) => (entry.id === found.plan.id ? { ...entry, status, results } : entry));
          patchChat(dataDir, found.chat.id, { plans }, { now: deps.now });
          sendJson(res, 200, {
            ok: ok === results.length,
            partial: ok > 0 && ok < results.length,
            counts: {
              ok,
              conflict: results.filter((item) => item.status === "conflict").length,
              error: results.filter((item) => item.status === "error").length,
            },
            results,
          });
          return true;
        }

        if (route[1] === "plans" && route.length === 4 && route[3] === "undo" && method === "POST") {
          const found = findPlan(dataDir, route[2]);
          if (!found) throw new HttpError(404, "计划不存在");
          if (found.plan.status !== "executed") throw new HttpError(400, "只有执行过的计划才能撤销");
          const outcome = undoPlan({ store, indexer, dataDir }, found.plan);
          // fix-201：有跳过的就保持「已执行」，之后还能再点撤销重试剩下的；全部还原才算撤销完
          const status = outcome.skipped.length === 0 ? ("undone" as const) : ("executed" as const);
          const plans = found.chat.plans.map((entry) => (entry.id === found.plan.id ? { ...entry, status } : entry));
          patchChat(dataDir, found.chat.id, { plans }, { now: deps.now });
          sendJson(res, 200, { ok: outcome.skipped.length === 0, ...outcome });
          return true;
        }

        if (route[1] === "roots" && route.length === 2) {
          if (method === "GET") {
            sendJson(res, 200, { readRoots: readRoots(), notesRoot: store.notesRoot });
            return true;
          }
          if (method === "PUT") {
            const payload = await readJson(req);
            const list = Array.isArray(payload.readRoots)
              ? payload.readRoots.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
              : [];
            patchSection(dataDir, "agent", { readRoots: list });
            sendJson(res, 200, { readRoots: readRoots(), notesRoot: store.notesRoot });
            return true;
          }
        }

        throw new HttpError(404, `未知的 agent 接口：${url.pathname}`);
      }

      // —— 备份（通用 WebDAV）——
      if (route[0] === "backup") {
        const backup = deps.backup;
        if (!backup) throw new HttpError(503, "备份服务未启用");

        if (route.length === 1 && method === "GET") {
          sendJson(res, 200, backup.status());
          return true;
        }

        if (route.length === 1 && method === "POST") {
          try {
            const result = await backup.run();
            sendJson(res, 200, result);
          } catch (err) {
            const info = describeWebdavError(err);
            sendJson(res, info.code === "UNCONFIGURED" ? 400 : 502, {
              error: info.message,
              code: info.code,
            });
          }
          return true;
        }

        if (route[1] === "config" && method === "GET") {
          sendJson(res, 200, maskBackupConfig(loadBackupConfig(dataDir)));
          return true;
        }

        if (route[1] === "config" && method === "PUT") {
          const payload = await readJson(req);
          const cfg = saveBackupConfig(dataDir, {
            url: typeof payload.url === "string" ? payload.url.trim() : undefined,
            account: typeof payload.account === "string" ? payload.account.trim() : undefined,
            remoteRoot: typeof payload.remoteRoot === "string" ? payload.remoteRoot.trim() : undefined,
            intervalMinutes: payload.intervalMinutes as number | undefined,
            keepDays: payload.keepDays as number | undefined,
            requestBudget: payload.requestBudget as number | undefined,
            password: typeof payload.password === "string" ? payload.password : undefined,
          });
          backup.invalidate();
          sendJson(res, 200, maskBackupConfig(cfg));
          return true;
        }

        if (route[1] === "test" && method === "POST") {
          try {
            await backup.test();
            sendJson(res, 200, { ok: true });
          } catch (err) {
            const info = describeWebdavError(err);
            sendJson(res, info.code === "UNCONFIGURED" ? 400 : 502, { error: info.message, code: info.code });
          }
          return true;
        }

        if (route[1] === "snapshots" && route.length === 2 && method === "GET") {
          sendJson(res, 200, { items: backup.listSnapshots() });
          return true;
        }

        if (route[1] === "snapshots" && route.length === 3 && method === "GET") {
          const day = route[2];
          sendJson(res, 200, { day, items: backup.snapshotFiles(day) });
          return true;
        }

        if (route[1] === "snapshots" && route.length === 4 && route[3] === "file" && method === "GET") {
          const day = route[2];
          const relPath = url.searchParams.get("path") ?? "";
          try {
            const content = await backup.readSnapshotFile(day, relPath);
            if (content === null) throw new HttpError(404, "快照里没有这个文件");
            sendJson(res, 200, { day, path: relPath, content });
          } catch (err) {
            const info = describeWebdavError(err);
            if (info.code === "BAD_REQUEST") throw new HttpError(400, info.message);
            sendJson(res, 502, { error: info.message, code: info.code });
          }
          return true;
        }

        if (route[1] === "restore" && route.length === 2 && method === "POST") {
          const payload = await readJson(req);
          const day = typeof payload.day === "string" ? payload.day : "";
          const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
          const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : undefined;
          if (!day || !relPath) throw new HttpError(400, "缺少 day 或 relPath");
          let content: string | null;
          try {
            content = await backup.readSnapshotFile(day, relPath);
          } catch (err) {
            const info = describeWebdavError(err);
            if (info.code === "BAD_REQUEST") throw new HttpError(400, info.message);
            sendJson(res, 502, { error: info.message, code: info.code });
            return true;
          }
          if (content === null) throw new HttpError(404, "快照里没有这个文件");
          // 「本地原本有没有这篇」决定前端提示语：没有就是"按原路径复活"
          let existed = true;
          try {
            store.read(relPath);
          } catch {
            existed = false;
          }
          try {
            indexer.ignoreNext(relPath);
            const restored = store.restoreFromSnapshot(relPath, content, baseHash);
            indexer.indexFile(relPath);
            sendJson(res, 200, {
              ok: true,
              created: !existed,
              id: restored.id,
              relPath: restored.relPath,
              hash: restored.hash,
              meta: restored.parsed.meta,
            });
          } catch (err) {
            if (err instanceof ConflictError) {
              sendJson(res, 409, {
                error: "文件已被外部修改",
                currentHash: err.currentHash,
                diskUpdated: err.diskUpdated,
              });
              return true;
            }
            throw err;
          }
          return true;
        }
      }

      // /api/groups
      if (route[0] === "groups" && route.length === 1) {
        if (method === "GET") {
          sendJson(res, 200, groupsOverview(groupsDeps));
          return true;
        }
        if (method === "POST") {
          const body = await readJson(req);
          const name = typeof body.name === "string" ? body.name : "";
          sendJson(res, 200, createGroup(groupsDeps, name));
          return true;
        }
      }

      // /api/groups/:name
      if (route[0] === "groups" && route.length === 2) {
        const name = route[1];
        if (method === "PATCH") {
          const body = await readJson(req);
          const next = typeof body.name === "string" ? body.name : "";
          sendJson(res, 200, renameGroup(groupsDeps, name, next));
          return true;
        }
        if (method === "DELETE") {
          sendJson(res, 200, deleteGroup(groupsDeps, name));
          return true;
        }
      }

      return false;
    } catch (err) {
      if (err instanceof GroupsHttpError || err instanceof ReviewHttpError) {
        sendJson(res, err.status, { error: err.message });
        return true;
      }
      if (err instanceof BookHttpError || err instanceof TemplatesHttpError || err instanceof HelpHttpError) {
        sendJson(res, err.status, { error: err.message, ...err.extra });
        return true;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return true;
      }
      // 索引里还有、磁盘上已经没了（外部刚删，watcher 还没跟上）：按「不存在」回，前端据此判断被删
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        sendJson(res, 404, { error: "笔记文件已不存在" });
        return true;
      }
      sendJson(res, 500, { error: (err as Error).message });
      return true;
    }
  };
}
