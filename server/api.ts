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
import { createApiContext, AI_MODES, type ApiDeps, HttpError, type NoteRow, pageParams, readJson, summarize } from "./api/context.ts";
import { createGroupsRoutes } from "./api/groups-routes.ts";
import { createNotesRoutes } from "./api/notes-routes.ts";
import { createLibraryRoutes } from "./api/library-routes.ts";
import { createFilesRoutes } from "./api/files-routes.ts";
import { createAiRoutes } from "./api/ai-routes.ts";
import { createBackupRoutes } from "./api/backup-routes.ts";
export { NOTES_PAGE, NOTES_PAGE_MAX, type ApiDeps } from "./api/context.ts";

export function createApi(deps: ApiDeps) {
  const ctx = createApiContext(deps);
  const {
    store,
    indexer,
    db,
    dataDir,
    exportLayout,
    sendExport,
    findNote,
    groupValue,
    groupInput,
    tagsOf,
    reindex,
    groupsDeps,
    reviewLog,
    reviewRoutes,
    templateFor,
    bookService,
    bookRoutes,
    templatesRoutes,
    helpRoutes,
    bootId,
  } = ctx;

  const backupRoutes = createBackupRoutes(ctx);
  const aiRoutes = createAiRoutes(ctx);
  const filesRoutes = createFilesRoutes(ctx);
  const libraryRoutes = createLibraryRoutes(ctx);
  const notesRoutes = createNotesRoutes(ctx);
  const groupsRoutes = createGroupsRoutes(ctx);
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

      if (await notesRoutes(req, res, method, route, url)) return true;
      if (await libraryRoutes(req, res, method, route, url)) return true;
      if (await filesRoutes(req, res, method, route, url)) return true;
      if (await aiRoutes(req, res, method, route, url)) return true;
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

      if (await backupRoutes(req, res, method, route, url)) return true;
      if (await groupsRoutes(req, res, method, route, url)) return true;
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
