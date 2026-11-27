import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.ts";
import { createApi } from "../api.ts";
import { AiEmptyError, saveAiConfig } from "../ai.ts";
import { loadActiveAi, streamActiveAi } from "../ai-runtime.ts";
import { openDb } from "../db.ts";
import { Indexer } from "../indexer.ts";
import { saveProviders } from "../providers/index.ts";
import { NoteStore } from "../store.ts";

// 同一进程里别的测试文件会设 STUDY_AI_*，这里每条测试前清掉、测完还原
const AI_ENV = ["STUDY_AI_KEY", "STUDY_AI_BASE_URL", "STUDY_AI_MODEL"] as const;

const provider = (id: string, kind: "openai" | "anthropic", baseUrl: string, model: string, maxTokens?: number) => ({
  id,
  kind,
  label: `服务商${id}`,
  baseUrl,
  apiKey: `sk-${id}-0000000000`,
  models: [model],
  defaultModel: model,
  ...(maxTokens ? { maxTokens } : {}),
});

describe("应用内 AI 统一用服务商配置（ai-001）", () => {
  let dataDir: string;
  let saved: Array<string | undefined> = [];
  beforeEach(() => {
    saved = AI_ENV.map((name) => process.env[name]);
    for (const name of AI_ENV) delete process.env[name];
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-airt-"));
  });
  afterEach(() => {
    AI_ENV.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("什么都没配：null；只有旧的 AI 网关配置：沿用它，但输出上限用服务商的默认 16000", () => {
    assert.equal(loadActiveAi(dataDir), null);
    saveAiConfig(dataDir, { baseUrl: "https://old.example.com/v1", apiKey: "sk-old-0000000000", model: "old-model", maxTokens: 2048 });
    const active = loadActiveAi(dataDir)!;
    assert.equal(active.kind, "openai");
    assert.equal(active.baseUrl, "https://old.example.com/v1");
    assert.equal(active.model, "old-model");
    assert.equal(active.maxTokens, 16000);
  });

  test("保存过服务商：用当前选中的那个（地址、Key、模型、输出上限），不再看旧配置", () => {
    saveAiConfig(dataDir, { baseUrl: "https://old.example.com/v1", apiKey: "sk-old-0000000000", model: "old-model" });
    saveProviders(dataDir, {
      activeId: "b",
      items: [provider("a", "openai", "https://a.example.com/v1", "ma"), provider("b", "anthropic", "https://b.example.com", "mb", 32000)],
    });
    const active = loadActiveAi(dataDir)!;
    assert.deepEqual(
      { kind: active.kind, label: active.label, baseUrl: active.baseUrl, apiKey: active.apiKey, model: active.model, maxTokens: active.maxTokens },
      { kind: "anthropic", label: "服务商b", baseUrl: "https://b.example.com", apiKey: "sk-b-0000000000", model: "mb", maxTokens: 32000 },
    );
  });

  test("非 OpenAI 的服务商（Anthropic）：走它自己的适配器，只取文字；一个字没给就抛 AiEmptyError", async () => {
    saveProviders(dataDir, { activeId: "b", items: [provider("b", "anthropic", "https://b.example.com", "mb")] });
    const active = loadActiveAi(dataDir)!;
    let url = "";
    const reply = (events: Array<Record<string, unknown>>) =>
      (async (input: string | URL | Request) => {
        url = String(input);
        const body = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
    const out: string[] = [];
    for await (const delta of streamActiveAi(
      active,
      [
        { role: "system", content: "你是编辑" },
        { role: "user", content: "润色" },
      ],
      reply([
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "润色后" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
      ]),
    )) {
      out.push(delta);
    }
    assert.deepEqual(out, ["润色后"]);
    assert.match(url, /^https:\/\/b\.example\.com\//);

    await assert.rejects(async () => {
      for await (const _ of streamActiveAi(active, [{ role: "user", content: "x" }], reply([{ type: "message_delta", delta: { stop_reason: "end_turn" } }]))) {
        // 不该有输出
      }
    }, AiEmptyError);
  });

  test("接口：右栏 AI 打到当前服务商；GET /api/config 报的也是它；旧接口 PUT /api/config 改的是当前服务商", async () => {
    saveProviders(dataDir, {
      activeId: "a",
      items: [provider("a", "openai", "https://a.example.com/v1", "ma"), provider("c", "openai", "https://c.example.com/v1", "mc")],
    });
    const urls: string[] = [];
    const models: string[] = [];
    const aiFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      urls.push(String(input));
      models.push((JSON.parse(String(init.body)) as { model: string }).model);
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "好" } }] })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const notesRoot = path.join(dataDir, "notes");
    const store = new NoteStore({ notesRoot, historyDir: path.join(dataDir, "history"), trashDir: path.join(dataDir, "trash") });
    const db = openDb(path.join(dataDir, "index.db"));
    const api = createApi({ store, indexer: new Indexer({ db, store }), db, dataDir, aiFetch });
    const server = http.createServer(createApp({ dataDir, notesRoot, distDir: path.join(dataDir, "dist"), api }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (url: string, body: unknown, method = "POST") =>
      fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const res = await post("/api/ai/polish", { title: "t", body: "正文" });
      assert.equal(res.status, 200);
      await res.text();
      assert.deepEqual([urls[0], models[0]], ["https://a.example.com/v1/chat/completions", "ma"]);

      const view = (await (await fetch(`${base}/api/config`)).json()) as { baseUrl: string; model: string; configured: boolean; provider: string; maxTokens: number };
      assert.deepEqual(
        { baseUrl: view.baseUrl, model: view.model, configured: view.configured, provider: view.provider, maxTokens: view.maxTokens },
        { baseUrl: "https://a.example.com/v1", model: "ma", configured: true, provider: "服务商a", maxTokens: 16000 },
      );

      assert.equal((await post("/api/config", { baseUrl: "https://a2.example.com/v1", model: "ma2" }, "PUT")).status, 200);
      const again = await post("/api/ai/polish", { title: "t", body: "正文" });
      await again.text();
      assert.deepEqual([urls[1], models[1]], ["https://a2.example.com/v1/chat/completions", "ma2"]);
      assert.equal(loadActiveAi(dataDir)?.apiKey, "sk-a-0000000000", "没填 Key 时保留原来的");
      assert.ok(fs.readFileSync(path.join(dataDir, "config.json"), "utf8").includes("c.example.com"), "别的服务商不动");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
