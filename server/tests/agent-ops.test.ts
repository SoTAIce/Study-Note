import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executePlan, undoPlan } from "../agent-exec.ts";
import { applyEdits, normalizePlan, PlanError } from "../agent-plan.ts";
import { NoteStore } from "../store.ts";
import { Indexer } from "../indexer.ts";
import { openDb } from "../db.ts";

function makeCtx() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-ops-"));
  const notesRoot = path.join(dataDir, "notes");
  fs.mkdirSync(notesRoot, { recursive: true });
  const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, ".history"), trashDir: path.join(dataDir, ".trash") });
  const db = openDb(path.join(dataDir, "index.db"));
  const indexer = new Indexer({ db, store });
  indexer.reindexAll();
  const deps = { store, notesRoot };
  return {
    dataDir,
    store,
    db,
    indexer,
    plan: (ops: unknown[]) => normalizePlan({ summary: "s", ops }, deps),
    raw: (rel: string) => fs.readFileSync(path.join(notesRoot, rel), "utf8"),
    cleanup: () => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function errorOf(fn: () => unknown): string {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return `${(err as PlanError).code}: ${(err as Error).message}`;
  }
}

const BODY = "## 背景\n\nGo 的 context 用来传递取消信号。\n\n## 要点\n\n- 超时\n- 取消\n";

describe("局部修改动作（ai-001）", () => {
  test("applyEdits：按顺序逐处替换；找不到、出现多次、find 为空都拒绝并说清是第几处", () => {
    assert.equal(applyEdits("甲乙丙", [{ find: "乙", replace: "B" }, { find: "B丙", replace: "BC" }], "a.md").after, "甲BC");
    assert.match(errorOf(() => applyEdits("甲乙丙", [{ find: "丁", replace: "x" }], "a.md")), /BAD_OP: a\.md 第 1 处：正文里找不到/);
    assert.match(errorOf(() => applyEdits("- 超时\n- 超时", [{ find: "超时", replace: "x" }], "a.md")), /出现了 2 次/);
    assert.match(errorOf(() => applyEdits("甲", [{ find: "", replace: "x" }], "a.md")), /find 为空/);
    assert.match(errorOf(() => applyEdits("甲", [], "a.md")), /缺少 edits/);
    // replace 里的 $ 不当成正则替换符
    assert.equal(applyEdits("价格", [{ find: "价格", replace: "$& 元" }], "a.md").after, "$& 元");
  });

  test("edit：正文只改那几处，可以顺便改标题、标签、分组；执行后其余内容一字不差，能撤销", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY, tags: ["go"] });
      const plan = ctx.plan([
        {
          kind: "edit",
          path: note.relPath,
          edits: [
            { find: "传递取消信号。", replace: "传递取消信号，见 [[并发模式]]。" },
            { find: "- 取消\n", replace: "- 取消\n- 传值（少用）\n" },
          ],
          tags: ["#go", "并发", "go"],
          title: "Go context",
          group: "Go 学习",
        },
      ]);
      const op = plan.ops[0];
      assert.equal(op.kind, "edit");
      assert.deepEqual(op.meta, { title: "Go context", tags: ["go", "并发"] });
      assert.equal(op.group, "Go 学习");
      assert.match(op.detail ?? "", /改了 2 处.*标题「context」→「Go context」.*标签 #go → #go #并发.*分组 →「Go 学习」/);
      assert.equal(op.add, 2);
      assert.equal(op.del, 1);

      const { results } = executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      assert.equal(results[0].status, "ok", JSON.stringify(results));
      const saved = ctx.store.read(note.relPath);
      const meta = saved.parsed.meta as { title: string; tags: string[]; group: string };
      assert.equal(meta.title, "Go context");
      assert.deepEqual(meta.tags, ["go", "并发"]);
      assert.equal(meta.group, "Go 学习");
      assert.equal(
        saved.parsed.body,
        "## 背景\n\nGo 的 context 用来传递取消信号，见 [[并发模式]]。\n\n## 要点\n\n- 超时\n- 取消\n- 传值（少用）\n",
      );

      const before = op.before.raw;
      undoPlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      assert.equal(ctx.raw(note.relPath), before);
    } finally {
      ctx.cleanup();
    }
  });

  test("set_meta：只改标题 / 标签，正文不动；什么都没变就是空操作", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY, tags: ["go"] });
      const plan = ctx.plan([{ kind: "set_meta", path: note.relPath, tags: ["go", "标准库"] }]);
      assert.equal(plan.ops[0].after, ctx.store.read(note.relPath).parsed.body);
      assert.equal(plan.ops[0].detail, "标签 #go → #go #标准库");
      executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      const saved = ctx.store.read(note.relPath);
      assert.deepEqual((saved.parsed.meta as { tags: string[] }).tags, ["go", "标准库"]);
      assert.equal(saved.parsed.body, BODY);

      assert.match(errorOf(() => ctx.plan([{ kind: "set_meta", path: note.relPath, tags: ["go", "标准库"] }])), /没有实际改动/);
    } finally {
      ctx.cleanup();
    }
  });

  test("move：只换分组，空串移出分组；已经在那个分组就是空操作", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY });
      const plan = ctx.plan([{ kind: "move", path: note.relPath, group: "Go 学习/并发" }]);
      assert.equal(plan.ops[0].groupOnly, true);
      assert.equal(plan.ops[0].detail, "分组「未分组」→「Go 学习/并发」");
      executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      assert.equal((ctx.store.read(note.relPath).parsed.meta as { group: string }).group, "Go 学习/并发");
      assert.equal(ctx.store.read(note.relPath).parsed.body, BODY);

      assert.match(errorOf(() => ctx.plan([{ kind: "move", path: note.relPath, group: "Go 学习/并发" }])), /没有实际改动/);
      const out = ctx.plan([{ kind: "move", path: note.relPath, group: "" }]);
      executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, out);
      assert.equal((ctx.store.read(note.relPath).parsed.meta as { group?: string }).group, undefined);
    } finally {
      ctx.cleanup();
    }
  });

  test("不认识的动作：报错里列出可用的动作", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY });
      assert.match(errorOf(() => ctx.plan([{ kind: "rename", path: note.relPath }])), /可用：create \/ append \/ rewrite \/ edit \/ set_meta \/ move \/ trash \/ merge/);
    } finally {
      ctx.cleanup();
    }
  });
});

describe("同一篇的多条动作合成一条（ai-004）", () => {
  test("edit + set_meta + move 写在三条里：后一条在前一条结果上算，合成一条，执行后全部生效", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY, tags: ["go"] });
      const plan = ctx.plan([
        { kind: "edit", path: note.relPath, edits: [{ find: "传递取消信号。", replace: "传递取消信号，见 [[并发模式]]。" }] },
        { kind: "set_meta", path: note.relPath, tags: ["go", "并发"] },
        // 第三条的 find 是第一条改完之后的文字：说明是在前一条的结果上算的
        { kind: "edit", path: note.relPath, edits: [{ find: "见 [[并发模式]]。", replace: "见 [[并发模式]] 和 [[Go 内存模型]]。" }] },
        { kind: "move", path: note.relPath, group: "Go 学习" },
      ]);
      assert.equal(plan.ops.length, 1);
      const op = plan.ops[0];
      assert.equal(op.kind, "edit");
      assert.equal(op.title, "context");
      assert.deepEqual(op.meta, { tags: ["go", "并发"] });
      assert.equal(op.group, "Go 学习");
      assert.equal(op.groupOnly, undefined, "有正文改动，不能只走 setGroup");
      assert.match(op.detail ?? "", /改了 1 处；标签 #go → #go #并发；改了 1 处；分组「未分组」→「Go 学习」（同一篇的 4 条改动已合成一条）/);

      const { results } = executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      assert.deepEqual(results.map((r) => r.status), ["ok"], JSON.stringify(results));
      const saved = ctx.store.read(note.relPath);
      assert.match(saved.parsed.body, /传递取消信号，见 \[\[并发模式\]\] 和 \[\[Go 内存模型\]\]。/);
      assert.deepEqual((saved.parsed.meta as { tags: string[] }).tags, ["go", "并发"]);
      assert.equal((saved.parsed.meta as { group: string }).group, "Go 学习");
      undoPlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      assert.equal(ctx.raw(note.relPath), op.before.raw);
    } finally {
      ctx.cleanup();
    }
  });

  test("两条 move：一条移进分组、一条移出 → 合成一条只换分组的动作，最终移出", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context", body: BODY, group: "旧组" });
      const plan = ctx.plan([
        { kind: "move", path: note.relPath, group: "新组" },
        { kind: "set_meta", path: note.relPath, title: "Go context" },
        { kind: "move", path: note.relPath, group: "" },
      ]);
      assert.equal(plan.ops.length, 1);
      assert.equal(plan.ops[0].kind, "set_meta");
      assert.equal(plan.ops[0].group, "");
      executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      const meta = ctx.store.read(note.relPath).parsed.meta as { title: string; group?: string };
      assert.equal(meta.title, "Go context");
      assert.equal(meta.group, undefined, "最终移出分组");
    } finally {
      ctx.cleanup();
    }
  });

  test("同一篇既要进回收站又要改：计划阶段就拒绝；改写 / 追加 / 删除的卡片标题用笔记标题而不是文件名", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "context 用法", body: BODY });
      assert.match(
        errorOf(() => ctx.plan([{ kind: "set_meta", path: note.relPath, tags: ["a"] }, { kind: "trash", path: note.relPath }])),
        /CONFLICT: 《context 用法》在同一个计划里既要移入回收站/,
      );
      assert.match(
        errorOf(() => ctx.plan([{ kind: "trash", path: note.relPath }, { kind: "set_meta", path: note.relPath, tags: ["a"] }])),
        /CONFLICT: .*已经要移入回收站/,
      );
      for (const op of [
        { kind: "rewrite", path: note.relPath, body: "新正文" },
        { kind: "append", path: note.relPath, text: "补一句" },
        { kind: "trash", path: note.relPath },
      ]) {
        assert.equal(ctx.plan([op]).ops[0].title, "context 用法", op.kind);
      }
    } finally {
      ctx.cleanup();
    }
  });
});
