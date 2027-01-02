/**
 * refactor-002：回收站（救回 / 列表 / 清空 / 还原）、附件上传、库内文件读取、快速捕获、单文件索引、重建索引。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { sendJson } from "../app.ts";
import { type NoteMeta, type NoteType } from "../parse.ts";
import { TRASH_RETENTION_DAYS } from "../store.ts";
import { AttachmentError, MAX_UPLOAD_BODY, saveAttachment, servedFile } from "../attachments.ts";
import { type ApiContext, HttpError, readJson } from "./context.ts";

export function createFilesRoutes(ctx: ApiContext) {
  const { deps, store, indexer, findNote, reindex } = ctx;
  return async function filesRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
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

    return false;
  };
}
