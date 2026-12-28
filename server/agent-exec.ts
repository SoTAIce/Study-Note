import fs from "node:fs";
import path from "node:path";
import type { NormalizedOp, NormalizedPlan } from "./agent-plan.ts";
import type { NoteStore } from "./store.ts";
import type { Indexer } from "./indexer.ts";

export type OpResult = { index: number; status: "ok" | "conflict" | "error"; error?: string };

type BatchEntry = {
  index: number;
  kind: NormalizedOp["kind"];
  path: string;
  beforeHash: string;
  afterHash: string;
  snapshot?: string;
  ok?: boolean;
  /** trash 动作移进回收站后的条目名：撤销时从回收站原样搬回、不留副本（fix-204） */
  trashName?: string;
};

export type BatchMeta = { planId: string; entries: BatchEntry[] };

const BATCH_DIR = ["batches"] as const;

export function batchDirOf(dataDir: string, planId: string): string {
  return path.join(dataDir, ".history", ...BATCH_DIR, `b-${planId}`);
}

/**
 * 执行计划。顺序写、逐条独立成败：
 * 磁盘 hash 与计划生成时不一致（= 期间被人改过）就跳过那一条，绝不覆盖手工修改。
 */
export function executePlan(
  deps: { store: NoteStore; indexer: Indexer; dataDir: string },
  plan: NormalizedPlan,
  opts: { skip?: number[] } = {},
): { results: OpResult[] } {
  const skip = expandSkip(plan, opts.skip ?? []);
  const ops = plan.ops.filter((op) => !skip.has(op.index));
  const dir = batchDirOf(deps.dataDir, plan.id);
  // fix-201：同一批已经执行过（有成功写入的记录）就拒绝，免得第二次执行覆盖撤销用的快照
  const metaFile = path.join(dir, "meta.json");
  if (fs.existsSync(metaFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(metaFile, "utf8")) as BatchMeta;
      if (existing.entries.length > 0) throw new AlreadyExecutedError("这批改动已经执行过了，不能重复执行");
    } catch (err) {
      if (err instanceof AlreadyExecutedError) throw err;
    }
  }
  fs.mkdirSync(dir, { recursive: true });

  // 1) 先快照：撤销要靠它，且必须在动手之前写下来
  const entries: BatchEntry[] = ops.map((op) => {
    const entry: BatchEntry = {
      index: op.index,
      kind: op.kind,
      path: op.path,
      beforeHash: op.before.hash,
      afterHash: "",
    };
    // 只要执行前文件存在就留快照——0 字节的 .md 也是合法文件，空字符串照样能还原
    if (op.before.exists) {
      const snapshot = path.join(dir, `${op.index}.md`);
      fs.writeFileSync(snapshot, op.before.raw, "utf8");
      entry.snapshot = snapshot;
    }
    return entry;
  });

  // 2) 让 watcher 别把这次写入当外部变化重复索引；写完统一索引一次
  for (const op of ops) {
    if (op.before.exists) deps.indexer.ignoreNext(op.path);
  }

  const results: OpResult[] = [];

  for (const op of ops) {
    const entry = entries.find((item) => item.index === op.index)!;
    try {
      if (op.kind === "create") {
        deps.store.createAt(op.path, {
          title: op.title,
          body: op.after,
          ...(op.tags ? { tags: op.tags } : {}),
          ...(op.type ? { type: op.type } : {}),
          ...(op.group ? { group: op.group } : {}),
        });
      } else if (op.kind === "trash") {
        assertUnchanged(deps.store, op);
        entry.trashName = deps.store.moveToTrash(op.path).name;
      } else {
        assertUnchanged(deps.store, op);
        if (op.groupOnly) {
          // 只换分组：setGroup 不动 updated、不写历史快照
          deps.store.setGroup(op.path, op.group || null, { baseHash: op.before.hash });
        } else {
          deps.store.save(
            op.path,
            op.after,
            op.before.hash,
            // group 为空串表示移出分组（ai-004：同一篇的 move 和别的改动合成一条时会出现）
            { ...(op.group !== undefined ? { group: op.group || null } : {}), ...(op.meta?.title ? { title: op.meta.title } : {}), ...(op.meta?.tags ? { tags: op.meta.tags } : {}) },
            { checkpoint: "agent" },
          );
        }
      }
      entry.afterHash = currentHash(deps.store, op);
      entry.ok = true;
      results.push({ index: op.index, status: "ok" });
    } catch (err) {
      if (err instanceof UnchangedError) {
        results.push({ index: op.index, status: "conflict", error: err.message });
      } else {
        results.push({ index: op.index, status: "error", error: (err as Error).message });
      }
    }
  }

  // 3) 统一重建索引（逐条 indexFile 会把 FTS 反复重写）
  for (const result of results) {
    if (result.status !== "ok") continue;
    const op = ops.find((item) => item.index === result.index)!;
    try {
      if (op.kind === "trash") deps.indexer.removeFile(op.path);
      else deps.indexer.indexFile(op.path);
    } catch {
      // 索引失败不该让"笔记已写入"这件事变成失败
    }
  }

  const done = entries.filter((entry) => entry.ok);
  if (done.length === 0) {
    // 一条都没成：不留批次记录，计划保持待审批，处理完冲突可以再执行
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    writeMeta(dir, { planId: plan.id, entries: done });
  }

  return { results };
}

/**
 * 撤销一批计划。逐条检查"当前 hash 是否还等于执行后记录的 hash"：
 * 一致才还原，不一致就跳过并报告——不覆盖用户在这期间的手工修改。
 */
export function undoPlan(
  deps: { store: NoteStore; indexer: Indexer; dataDir: string },
  plan: NormalizedPlan,
): { restored: number; skipped: Array<{ path: string; reason: string }> } {
  const dir = batchDirOf(deps.dataDir, plan.id);
  const metaFile = path.join(dir, "meta.json");
  const skipped: Array<{ path: string; reason: string }> = [];
  if (!fs.existsSync(metaFile)) {
    return { restored: 0, skipped: plan.ops.map((op) => ({ path: op.path, reason: "没有找到这一批的快照" })) };
  }
  const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as BatchMeta;

  let restored = 0;
  const remaining: BatchEntry[] = [];
  for (const entry of [...meta.entries].reverse()) {
    const op = plan.ops.find((item) => item.index === entry.index);
    if (!op) continue;
    const hash = currentHash(deps.store, op);
    if (hash !== entry.afterHash) {
      skipped.push({ path: entry.path, reason: "执行之后这篇又被改过，跳过以免覆盖" });
      remaining.push(entry);
      continue;
    }
    deps.indexer.ignoreNext(entry.path);
    try {
      if (entry.kind === "create") {
        if (fs.existsSync(deps.store.absPath(entry.path))) deps.store.moveToTrash(entry.path);
      } else if (entry.kind === "trash" && entry.trashName && trashEntryExists(deps.store, entry.trashName)) {
        // fix-204：从回收站原样搬回原路径（路径此刻是空的，上面校验过），回收站里不再留一份
        deps.store.restore(entry.trashName);
      } else if (entry.snapshot && fs.existsSync(entry.snapshot)) {
        // fix-204：经 store 原子写回快照原文（以前直接 fs.writeFileSync，不走 store、写到一半会坏）
        deps.store.writeRawAtomic(entry.path, fs.readFileSync(entry.snapshot, "utf8"));
      } else {
        skipped.push({ path: entry.path, reason: "快照丢了" });
        remaining.push(entry);
        continue;
      }
      restored += 1;
      if (fs.existsSync(deps.store.absPath(entry.path))) deps.indexer.indexFile(entry.path);
      else deps.indexer.removeFile(entry.path);
    } catch (err) {
      skipped.push({ path: entry.path, reason: (err as Error).message });
      remaining.push(entry);
    }
  }

  // fix-201：只留下没还原的条目，下次「撤销」只重试它们（已还原的不会再被当成「之后又被改过」）
  writeMeta(dir, { planId: plan.id, entries: remaining.reverse() });
  return { restored, skipped };
}

class UnchangedError extends Error {}

export class AlreadyExecutedError extends Error {}

function writeMeta(dir: string, meta: BatchMeta): void {
  const file = path.join(dir, "meta.json");
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function trashEntryExists(store: NoteStore, name: string): boolean {
  return fs.existsSync(path.join(store.trashDir, name));
}

/**
 * 合并展开出来的几条动作（同一个 bundle）要么一起执行、要么一起跳过（fix-202）：
 * 跳过了其中任意一条，就把整组都跳过——不能只跳过「新建」而照样把来源删掉。
 */
export function expandSkip(plan: NormalizedPlan, skip: number[]): Set<number> {
  const out = new Set(skip);
  for (const op of plan.ops) {
    if (!out.has(op.index) || !op.bundle) continue;
    for (const other of plan.ops) if (other.bundle === op.bundle) out.add(other.index);
  }
  return out;
}

function assertUnchanged(store: NoteStore, op: NormalizedOp): void {
  const hash = currentHash(store, op);
  if (hash !== op.before.hash) {
    throw new UnchangedError(`${op.path} 在执行前被改过（计划时 ${op.before.hash || "无"}，现在 ${hash || "无"}）`);
  }
}

function currentHash(store: NoteStore, op: NormalizedOp): string {
  try {
    if (!fs.existsSync(store.absPath(op.path))) return "";
    return store.read(op.path).hash;
  } catch {
    return "";
  }
}
