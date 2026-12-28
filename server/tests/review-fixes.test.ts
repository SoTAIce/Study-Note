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

describe("fix-208：拖入导入的预览和服务端对文件头的判断一致", () => {
  test("Obsidian 顶格列表、CRLF + BOM、带引号、值里有冒号、不像文件头的 --- 块：前端预览和服务端的标题、正文是否带文件头一致", async () => {
    const { previewMarkdown } = await import("../../web/src/lib/md-import.ts");
    const { previewImport } = await import("../import-md.ts");
    const samples: Record<string, string> = {
      obsidian: "---\ntitle: 我的标题\ntags:\n- go\n- 并发\naliases: [x]\n---\n\n# 正文标题\n内容\n",
      crlfBom: "\uFEFF---\r\ntitle: T2\r\n---\r\nbody\r\n",
      quoted: '---\ntitle: "a: b"\n---\nbody\n',
      colonInValue: "---\ntitle: C++ 学习: 指针\n---\nbody\n",
      notFrontmatter: "---\n这一段不是文件头\n---\n# 标题\n",
      dashSeparator: "---\n\n# 只有分隔线\n",
    };
    for (const [name, content] of Object.entries(samples)) {
      const front = previewMarkdown("2026-01-01-file-name.md", content);
      const server = previewImport("2026-01-01-file-name.md", content);
      assert.equal(front.title, server.title, `${name} 标题`);
      assert.equal(front.body.startsWith("---"), server.body.startsWith("---"), `${name} 正文是否带着 ---`);
    }
    const obs = previewMarkdown("x.md", samples.obsidian);
    assert.equal(obs.title, "我的标题");
    assert.deepEqual(obs.keptKeys, ["tags", "aliases"]);
  });
});

describe("fix-207：超时按输出上限放宽", () => {
  test("aiTimeoutMs：至少 120 秒，按每秒 50 token 估，最多 15 分钟", async () => {
    const { aiTimeoutMs } = await import("../ai.ts");
    assert.equal(aiTimeoutMs(2048), 120_000);
    assert.equal(aiTimeoutMs(16_000), 320_000);
    assert.equal(aiTimeoutMs(200_000), 900_000);
  });
});
