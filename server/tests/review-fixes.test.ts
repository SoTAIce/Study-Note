/** 2026-12-28 审查 / 测试报告里一般和轻微问题（fix-205～fix-210）的服务端回归测试。 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executePlan } from "../agent-exec.ts";
import { normalizePlan } from "../agent-plan.ts";
import { openDb } from "../db.ts";
import { Indexer } from "../indexer.ts";
import { NoteStore } from "../store.ts";

function makeCtx() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-fixes-"));
  const notesRoot = path.join(dataDir, "notes");
  fs.mkdirSync(notesRoot, { recursive: true });
  const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, ".history"), trashDir: path.join(dataDir, ".trash") });
  const db = openDb(path.join(dataDir, "index.db"));
  const indexer = new Indexer({ db, store });
  return {
    dataDir,
    store,
    indexer,
    plan: (ops: unknown[]) => normalizePlan({ summary: "s", ops }, { store, notesRoot }),
    cleanup: () => {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("fix-206：计划", () => {
  test("G3：整篇改写时正文没变、只改了标题 / 标签（和分组）→ 当成改标题标签，执行后生效", () => {
    const ctx = makeCtx();
    try {
      const note = ctx.store.create({ title: "旧标题", body: "正文\n", tags: ["a"] });
      const plan = ctx.plan([{ kind: "rewrite", path: note.relPath, body: "正文\n", title: "新标题", tags: ["a", "b"], group: "新组" }]);
      assert.equal(plan.ops.length, 1);
      assert.equal(plan.ops[0].kind, "set_meta");
      assert.match(plan.ops[0].detail ?? "", /标题「旧标题」→「新标题」；标签 #a → #a #b；分组 →「新组」/);
      executePlan({ store: ctx.store, indexer: ctx.indexer, dataDir: ctx.dataDir }, plan);
      const meta = ctx.store.read(note.relPath).parsed.meta as { title: string; tags: string[]; group: string };
      assert.deepEqual([meta.title, meta.tags, meta.group], ["新标题", ["a", "b"], "新组"]);
      assert.equal(ctx.store.read(note.relPath).parsed.body, "正文\n");
    } finally {
      ctx.cleanup();
    }
  });
});
