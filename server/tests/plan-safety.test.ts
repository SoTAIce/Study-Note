/**
 * 2026-12-28 审查报告的四个严重问题（fix-201～fix-204）的回归测试：
 * S1 回合结束冲掉已执行的计划、S2 同一计划执行两次、G5 部分失败的状态、S3 合并展开的一组被拆开执行、
 * S4 截断的长笔记被整篇改写 / 合并、G4 撤销删除不走 store。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.ts";
import { createApi } from "../api.ts";
import { runTurn } from "../agent.ts";
import { createChat, getChat, patchChat, type StoredPlan } from "../agent-chats.ts";
import { AlreadyExecutedError, batchDirOf, executePlan, expandSkip, undoPlan } from "../agent-exec.ts";
import { MAX_NOTE_BODY, normalizePlan, PlanError } from "../agent-plan.ts";
import { createTools } from "../agent-tools.ts";
import { openDb } from "../db.ts";
import { Indexer } from "../indexer.ts";
import type { ProviderEvent, ProviderRuntime } from "../providers/types.ts";
import { NoteStore } from "../store.ts";

function makeCtx() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-safety-"));
  const notesRoot = path.join(dataDir, "notes");
  fs.mkdirSync(notesRoot, { recursive: true });
  const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, ".history"), trashDir: path.join(dataDir, ".trash") });
  const db = openDb(path.join(dataDir, "index.db"));
  const indexer = new Indexer({ db, store });
  const tools = createTools({ db, store, notesRoot, readRoots: [notesRoot] });
  const exec = { store, indexer, dataDir };
  return {
    dataDir,
    notesRoot,
    store,
    db,
    indexer,
    tools,
    exec,
    plan: (ops: unknown[]) => normalizePlan({ summary: "s", ops }, { ...tools.planDeps }),
    raw: (rel: string) => fs.readFileSync(path.join(notesRoot, rel), "utf8"),
    cleanup: () => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function planCall(id: string, ops: unknown[]): ProviderEvent {
  return { type: "done", turn: { text: "", toolCalls: [{ id, name: "propose_plan", args: { summary: id, ops } }], finishReason: "tool" } };
}

const RUNTIME: ProviderRuntime = { kind: "openai", baseUrl: "https://x.test/v1", apiKey: "k", model: "m" };

describe("fix-201：计划状态与执行可靠", () => {
  test("S1：第二轮回答进行中执行了第一张卡片，回答结束后它仍是「已执行」，结果不丢", async () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.createAt("a.md", { title: "A", body: "aaa\n" });
      ctx.indexer.reindexAll();
      const chat = createChat(ctx.dataDir, { providerId: "p", model: "m" });
      let round = 0;
      let midTurn: (() => void) | null = null;
      const streamTurn = (async function* (): AsyncGenerator<ProviderEvent> {
        round += 1;
        if (round === 1) {
          yield planCall("c1", [{ kind: "edit", path: note.relPath, edits: [{ find: "aaa", replace: "AAA" }] }]);
          return;
        }
        // 第二轮：模型先查一次（用户趁这时执行了第一张卡片），再提新计划
        if (round === 2) {
          midTurn?.();
          yield { type: "done", turn: { text: "", toolCalls: [{ id: "r", name: "list_notes", args: {} }], finishReason: "tool" } };
          return;
        }
        yield planCall("c3", [{ kind: "create", title: "X", body: "x" }]);
      }) as unknown as Parameters<typeof runTurn>[0]["streamTurn"];
      await runTurn({ dataDir: ctx.dataDir, chatId: chat.id, text: "t1", tools: ctx.tools, runtime: RUNTIME, streamTurn }, () => {});
      const first = getChat(ctx.dataDir, chat.id).plans[0];
      midTurn = () => {
        const { results } = executePlan(ctx.exec, first);
        const c = getChat(ctx.dataDir, chat.id);
        patchChat(ctx.dataDir, chat.id, { plans: c.plans.map((p) => (p.id === first.id ? { ...p, status: "executed", results } : p)) });
      };
      await runTurn({ dataDir: ctx.dataDir, chatId: chat.id, text: "t2", tools: ctx.tools, runtime: RUNTIME, streamTurn }, () => {});
      const plans = getChat(ctx.dataDir, chat.id).plans;
      assert.deepEqual(plans.map((p) => `${p.summary}:${p.status}`), ["c1:executed", "c3:pending"]);
      assert.equal(plans[0].results?.[0].status, "ok", "执行结果还在");
    } finally {
      ctx.cleanup();
    }
  });

  test("S2：同一计划第二次执行被拒（AlreadyExecutedError），第一次的改动仍能撤销", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "A", body: "aaa\n" });
      const before = ctx.raw(note.relPath);
      const plan = ctx.plan([{ kind: "edit", path: note.relPath, edits: [{ find: "aaa", replace: "AAA" }] }]);
      assert.equal(executePlan(ctx.exec, plan).results[0].status, "ok");
      assert.throws(() => executePlan(ctx.exec, plan), AlreadyExecutedError);
      const undone = undoPlan(ctx.exec, plan);
      assert.equal(undone.restored, 1);
      assert.equal(ctx.raw(note.relPath), before);
    } finally {
      ctx.cleanup();
    }
  });

  test("G5：一条都没成功时不留批次记录，可以再执行；撤销有跳过时只留下没还原的，重试不会重复还原", () => {
    const ctx = makeCtx();
    try {
      const a = ctx.store.create({ title: "A", body: "aaa\n" });
      const b = ctx.store.create({ title: "B", body: "bbb\n" });
      const plan = ctx.plan([
        { kind: "edit", path: a.relPath, edits: [{ find: "aaa", replace: "AAA" }] },
        { kind: "edit", path: b.relPath, edits: [{ find: "bbb", replace: "BBB" }] },
      ]);
      // 两篇都在执行前被人改了：一条都不成
      ctx.store.save(a.relPath, "改过 aaa\n", ctx.store.read(a.relPath).hash);
      const bAfterEdit = ctx.store.save(b.relPath, "改过 bbb\n", ctx.store.read(b.relPath).hash);
      const failed = executePlan(ctx.exec, plan);
      assert.deepEqual(failed.results.map((r) => r.status), ["conflict", "conflict"]);
      assert.equal(fs.existsSync(batchDirOf(ctx.dataDir, plan.id)), false, "没成功的批次不留记录");
      assert.ok(bAfterEdit);

      // 重新出计划、执行成功后，B 又被改了：撤销只还原 A，B 留着等重试
      const plan2 = ctx.plan([
        { kind: "edit", path: a.relPath, edits: [{ find: "aaa", replace: "AAA" }] },
        { kind: "edit", path: b.relPath, edits: [{ find: "bbb", replace: "BBB" }] },
      ]);
      const aBefore = ctx.raw(a.relPath);
      assert.deepEqual(executePlan(ctx.exec, plan2).results.map((r) => r.status), ["ok", "ok"]);
      ctx.store.save(b.relPath, "又改了\n", ctx.store.read(b.relPath).hash);
      const first = undoPlan(ctx.exec, plan2);
      assert.equal(first.restored, 1);
      assert.deepEqual(first.skipped.map((s) => s.path), [b.relPath]);
      assert.equal(ctx.raw(a.relPath), aBefore);
      const again = undoPlan(ctx.exec, plan2);
      assert.equal(again.restored, 0);
      assert.deepEqual(again.skipped.map((s) => s.path), [b.relPath], "已还原的 A 不会再被报成「之后又被改过」");
    } finally {
      ctx.cleanup();
    }
  });

  test("接口：并发两次执行只有一次成功；全部冲突时计划保持待审批并回 ok:false；撤销有跳过时保持已执行", async () => {
    const ctx = makeCtx();
    const api = createApi({ store: ctx.store, indexer: ctx.indexer, db: ctx.db, dataDir: ctx.dataDir });
    const server = http.createServer(createApp({ dataDir: ctx.dataDir, notesRoot: ctx.notesRoot, distDir: path.join(ctx.dataDir, "dist"), api }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (url: string) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    try {
      const a = ctx.store.create({ title: "A", body: "aaa\n" });
      const chat = createChat(ctx.dataDir, { providerId: "p", model: "m" });
      const put = (plan: ReturnType<typeof ctx.plan>) => {
        const stored: StoredPlan = { ...plan, status: "pending" };
        patchChat(ctx.dataDir, chat.id, { plans: [...getChat(ctx.dataDir, chat.id).plans, stored] });
        return plan.id;
      };
      const id1 = put(ctx.plan([{ kind: "edit", path: a.relPath, edits: [{ find: "aaa", replace: "AAA" }] }]));
      const [r1, r2] = await Promise.all([post(`/api/agent/plans/${id1}/execute`), post(`/api/agent/plans/${id1}/execute`)]);
      assert.deepEqual([r1.status, r2.status].sort(), [200, 400], "并发的两次只有一次执行");
      assert.match(ctx.raw(a.relPath), /AAA/);
      assert.equal((await post(`/api/agent/plans/${id1}/undo`)).status, 200);
      assert.match(ctx.raw(a.relPath), /aaa/);

      const id2 = put(ctx.plan([{ kind: "edit", path: a.relPath, edits: [{ find: "aaa", replace: "AAA" }] }]));
      ctx.store.save(a.relPath, "被人改了 aaa\n", ctx.store.read(a.relPath).hash);
      const res = (await (await post(`/api/agent/plans/${id2}/execute`)).json()) as { ok: boolean; partial: boolean; counts: Record<string, number> };
      assert.deepEqual({ ok: res.ok, partial: res.partial, counts: res.counts }, { ok: false, partial: false, counts: { ok: 0, conflict: 1, error: 0 } });
      assert.equal(getChat(ctx.dataDir, chat.id).plans.find((p) => p.id === id2)?.status, "pending", "一条没成就保持待审批");

      const id3 = put(ctx.plan([{ kind: "edit", path: a.relPath, edits: [{ find: "被人改了", replace: "AI 改了" }] }]));
      assert.equal((await post(`/api/agent/plans/${id3}/execute`)).status, 200);
      ctx.store.save(a.relPath, "执行后又被改\n", ctx.store.read(a.relPath).hash);
      const undo = (await (await post(`/api/agent/plans/${id3}/undo`)).json()) as { ok: boolean; skipped: unknown[] };
      assert.equal(undo.ok, false);
      assert.equal(undo.skipped.length, 1);
      assert.equal(getChat(ctx.dataDir, chat.id).plans.find((p) => p.id === id3)?.status, "executed", "有跳过的撤销后仍可重试");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.cleanup();
    }
  });
});

describe("fix-202：合并展开的一组要么一起执行、要么一起跳过", () => {
  test("只跳过合并的「新建」→ 整组跳过：来源不进回收站，别处双链不改", () => {
    const ctx = makeCtx();
    try {
      const a = ctx.store.createAt("a.md", { title: "甲", body: "重复内容 x\n" });
      const b = ctx.store.createAt("b.md", { title: "乙", body: "重复内容 y\n" });
      const ref = ctx.store.createAt("ref.md", { title: "引用", body: "看 [[甲]] 和 [[乙]]\n" });
      ctx.indexer.reindexAll();
      const plan = ctx.plan([{ kind: "merge", paths: [a.relPath, b.relPath], title: "合并", body: "重复内容 x y\n" }]);
      assert.ok(plan.ops.every((op) => op.bundle === plan.ops[0].bundle && op.bundle), "展开的几条共用一个 bundle");
      const createIndex = plan.ops.find((op) => op.kind === "create")!.index;
      assert.deepEqual([...expandSkip(plan, [createIndex])].sort(), plan.ops.map((op) => op.index).sort());
      const refBefore = ctx.raw(ref.relPath);
      const { results } = executePlan(ctx.exec, plan, { skip: [createIndex] });
      assert.deepEqual(results, [], "整组都跳过了");
      assert.ok(fs.existsSync(path.join(ctx.notesRoot, a.relPath)) && fs.existsSync(path.join(ctx.notesRoot, b.relPath)));
      assert.equal(ctx.raw(ref.relPath), refBefore);
    } finally {
      ctx.cleanup();
    }
  });
});

describe("fix-203：截断的长笔记不能整篇改写或合并", () => {
  test("超过上限的笔记：rewrite、merge 被拒并说明原因；edit 照常可以", () => {
    const ctx = makeCtx();
    try {
      const long = ctx.store.create({ title: "长文", body: `开头\n${"字".repeat(MAX_NOTE_BODY + 10)}\n结尾\n` });
      const short = ctx.store.create({ title: "短文", body: "短\n" });
      const err = (ops: unknown[]) => {
        try {
          ctx.plan(ops);
          return "NO_ERROR";
        } catch (e) {
          return `${(e as PlanError).code}: ${(e as Error).message}`;
        }
      };
      assert.match(err([{ kind: "rewrite", path: long.relPath, body: "新正文" }]), /BAD_OP: .*超过 40000 字，你读到的是截断的，不能整篇改写/);
      assert.match(err([{ kind: "merge", paths: [long.relPath, short.relPath], title: "合", body: "x" }]), /不能拿去合并/);
      const ok = ctx.plan([{ kind: "edit", path: long.relPath, edits: [{ find: "结尾", replace: "新结尾" }] }]);
      assert.equal(ok.ops[0].kind, "edit");
    } finally {
      ctx.cleanup();
    }
  });

  test("read_note 截断时的提示里写明只能局部修改", async () => {
    const ctx = makeCtx();
    try {
      const long = ctx.store.create({ title: "长文", body: "字".repeat(MAX_NOTE_BODY + 10) });
      const res = await ctx.tools.run("read_note", { path: long.relPath });
      assert.match(res.content, /已截断.*只能用 edit 局部修改/);
    } finally {
      ctx.cleanup();
    }
  });
});

describe("fix-204：撤销删除从回收站原样搬回，撤销修改走 store 原子写", () => {
  test("撤销 trash：笔记逐字回到原处，回收站里不再留一份；撤销 edit：内容逐字还原、不留临时文件", () => {
    const ctx = makeCtx();
    try {
      const gone = ctx.store.create({ title: "要删的", body: "删掉的内容\n" });
      const kept = ctx.store.create({ title: "要改的", body: "原文\n" });
      const goneRaw = ctx.raw(gone.relPath);
      const keptRaw = ctx.raw(kept.relPath);
      const plan = ctx.plan([
        { kind: "trash", path: gone.relPath },
        { kind: "edit", path: kept.relPath, edits: [{ find: "原文", replace: "新文" }] },
      ]);
      executePlan(ctx.exec, plan);
      assert.equal(ctx.store.listTrash().length, 1);
      const undone = undoPlan(ctx.exec, plan);
      assert.equal(undone.restored, 2);
      assert.equal(ctx.raw(gone.relPath), goneRaw);
      assert.equal(ctx.raw(kept.relPath), keptRaw);
      assert.equal(ctx.store.listTrash().length, 0, "回收站里不再多一份");
      assert.deepEqual(fs.readdirSync(ctx.notesRoot).filter((name) => name.includes(".tmp")), []);
    } finally {
      ctx.cleanup();
    }
  });

  test("回收站里那份已经被清掉时，退回用快照原子写回", () => {
    const ctx = makeCtx();
    try {
      const gone = ctx.store.create({ title: "要删的", body: "删掉的内容\n" });
      const goneRaw = ctx.raw(gone.relPath);
      const plan = ctx.plan([{ kind: "trash", path: gone.relPath }]);
      executePlan(ctx.exec, plan);
      ctx.store.emptyTrash();
      assert.equal(undoPlan(ctx.exec, plan).restored, 1);
      assert.equal(ctx.raw(gone.relPath), goneRaw);
    } finally {
      ctx.cleanup();
    }
  });
});
