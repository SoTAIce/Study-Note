/**
 * refactor-002：密钥状态、旧的 AI 设置（/api/config）、右栏 AI（改写 / 问答，流式）、接受改写、AI 生成模板、按模板规整。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { AiEmptyError, buildMessages, maskConfig, REWRITE_MODES, saveAiConfig, type AiConfig, type AiMode } from "../ai.ts";
import { sendJson } from "../app.ts";
import { readSection, secretStatus } from "../config.ts";
import { loadActiveAi, streamActiveAi } from "../ai-runtime.ts";
import { loadProviders, saveProviders } from "../providers/index.ts";
import { stripHtmlComments } from "../parse.ts";
import { search } from "../search.ts";
import { toLocalIso } from "../store.ts";
import { arrangeNote, ArrangeHttpError } from "../arrange.ts";
import { generateTemplate, TemplateGenHttpError } from "../template-gen.ts";
import { type ApiContext, AI_MODES, HttpError, readJson } from "./context.ts";

export function createAiRoutes(ctx: ApiContext) {
  const { deps, store, db, dataDir, findNote } = ctx;
  return async function aiRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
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

    return false;
  };
}
