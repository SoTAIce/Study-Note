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

describe("fix-209：配置文件损坏", () => {
  test("坏的 config.json：读出来当空、状态里报损坏；保存前先备份成 config.json.bad-*，备份里是原文；之后状态报有备份", async () => {
    const { configBackups, configCorrupt, patchConfig, readConfig, secretStatus } = await import("../config.ts");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-cfg-bad-"));
    try {
      const bad = '{ "providers": { "items": [ 坏掉';
      fs.writeFileSync(path.join(dataDir, "config.json"), bad);
      assert.deepEqual(readConfig(dataDir), {});
      assert.equal(configCorrupt(dataDir), true);
      assert.equal(secretStatus(dataDir).configCorrupt, true);
      patchConfig(dataDir, { model: "m" });
      const backups = configBackups(dataDir);
      assert.equal(backups.length, 1);
      assert.match(backups[0], /^config\.json\.bad-\d{8}-\d{6}$/);
      assert.equal(fs.readFileSync(path.join(dataDir, backups[0]), "utf8"), bad, "备份里是坏文件原文");
      assert.deepEqual(readConfig(dataDir), { model: "m" });
      assert.equal(configCorrupt(dataDir), false);
      assert.deepEqual(secretStatus(dataDir).configBackups, backups);
      patchConfig(dataDir, { model: "m2" });
      assert.equal(configBackups(dataDir).length, 1, "好的文件再保存不会再备份");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("坏的 templates.json：没指定模板的新建照样成功（不套模板）；明确指定了模板仍报错", async () => {
    const { resolveNewNoteTemplate } = await import("../templates.ts");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-tpl-bad-"));
    try {
      fs.writeFileSync(path.join(dataDir, "templates.json"), "{ broken");
      assert.equal(resolveNewNoteTemplate(dataDir, "某组", undefined), null);
      assert.equal(resolveNewNoteTemplate(dataDir, null, null), null);
      assert.throws(() => resolveNewNoteTemplate(dataDir, null, "实现详情"));
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("fix-210：小问题", () => {
  test("L1：合并改双链时，代码块和行内代码里的 [[旧]] 不改", async () => {
    const { retargetLinks } = await import("../agent-plan.ts");
    const body = "看 [[旧]]\n\n```md\n[[旧]] 是例子\n```\n\n还有 `[[旧]]` 和 ~~~\n不是围栏\n\n[[旧|别名]]";
    const out = retargetLinks(body, "旧", "新");
    assert.equal(out.count, 2);
    assert.equal(out.body, "看 [[新]]\n\n```md\n[[旧]] 是例子\n```\n\n还有 `[[旧]]` 和 ~~~\n不是围栏\n\n[[新|别名]]");
  });

  test("G11：propose_plan 的说明不再说「第二条会冲突」（ai-004 起会合成一条）", async () => {
    const { PROPOSE_PLAN_SPEC } = await import("../agent-tools.ts");
    assert.equal(PROPOSE_PLAN_SPEC.description.includes("冲突跳过"), false);
    assert.match(PROPOSE_PLAN_SPEC.description, /写成几条也会被合成一条/);
  });
});

describe("fix-210：错误提示", () => {
  test("界面上的错误去掉「参数错误：」前缀", async () => {
    const { errorMessage } = await import("../../web/src/api.ts");
    assert.equal(errorMessage(new Error("参数错误：最多两层：父分组/子项目")), "最多两层：父分组/子项目");
    assert.equal(errorMessage(new Error("别的错")), "别的错");
  });
});

describe("fix-210：服务商设置", () => {
  test("L5：clearApiKeys 清掉已保存的 Key；maxTokens 传 0 回到默认", async () => {
    const { loadProviders, saveProviders, clampMaxTokens } = await import("../providers/index.ts");
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-prov-"));
    try {
      const item = { id: "p1", name: "P", kind: "openai", baseUrl: "https://x.example/v1", apiKey: "sk-1", models: ["m"], defaultModel: "m", maxTokens: 2048 };
      saveProviders(dataDir, { activeId: "p1", items: [item as never] });
      assert.equal(loadProviders(dataDir).items[0].apiKey, "sk-1");
      saveProviders(dataDir, { items: [{ ...item, apiKey: "", maxTokens: 0 } as never] });
      assert.equal(loadProviders(dataDir).items[0].apiKey, "sk-1", "没点清除：空 Key 不覆盖");
      assert.equal(loadProviders(dataDir).items[0].maxTokens, clampMaxTokens(0));
      saveProviders(dataDir, { items: [{ ...item, apiKey: "" } as never], clearApiKeys: ["p1"] });
      assert.equal(loadProviders(dataDir).items[0].apiKey, "");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("fix-211：对话上下文封顶（审查 L8）", () => {
  test("被拒的大计划：工具调用参数也算字数，早的那轮被省略成一行", async () => {
    const { compactRounds } = await import("../agent.ts");
    const big = "字".repeat(80_000);
    const msgs: any[] = [{ role: "user", content: "整理" }];
    for (let i = 0; i < 3; i += 1) {
      msgs.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "propose_plan", args: { ops: [{ op: "rewrite", body: big }] } }] });
      msgs.push({ role: "tool", toolCallId: `c${i}`, content: "计划被拒：BAD_OP" });
    }
    const out = compactRounds(msgs, 60_000);
    const kept = out.filter((m: any) => m.role === "assistant" && m.toolCalls);
    assert.equal(kept.length, 1, "只留最新一轮");
    assert.equal(out.filter((m: any) => m.role === "system" && /已省略更早的一轮/.test(m.content)).length, 2);
    // tool_call / tool_result 仍然配对
    for (let i = 0; i < out.length; i += 1) if ((out[i] as any).role === "tool") assert.ok((out[i - 1] as any).toolCalls, "tool 消息前面必须是它的调用");
  });

  test("聊天历史封顶：超出时从最早的整段对话省略，只在用户消息处切，最新一问起全留", async () => {
    const { compactContext } = await import("../agent.ts");
    const msgs: any[] = [];
    for (let i = 0; i < 200; i += 1) msgs.push({ role: i % 2 ? "assistant" : "user", content: `${i} ` + "聊".repeat(999) });
    msgs.push({ role: "user", content: "最新的问题" });
    const out = compactContext(msgs, 50_000);
    const size = out.reduce((sum: number, m: any) => sum + m.content.length, 0);
    assert.ok(size <= 50_000 + 200, `总字数 ${size}`);
    assert.equal(out[0].role, "system");
    assert.match(out[0].content, /已省略更早的 \d+ 条消息/);
    assert.equal(out[1].role, "user", "省略后从一条用户消息开始");
    assert.equal(out.at(-1)?.content, "最新的问题");
    // 没超就原样返回
    assert.deepEqual(compactContext(msgs.slice(-5), 50_000), msgs.slice(-5));
  });
});
