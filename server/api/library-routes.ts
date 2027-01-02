/**
 * refactor-002：搜索、单篇 / 整本导出、反向链接、时间线、标签、推送通道（/api/events，长连接，自己接管 res）。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { sendJson } from "../app.ts";
import { sseStart } from "../sse.ts";
import { ChangeBatcher } from "../events.ts";
import { buildBookExportHtml, buildExportHtml, exportFileName, imageInliner, inlineImages, loadExportCss, type ExportOptions } from "../export.ts";
import { search } from "../search.ts";
import { toLocalIso } from "../store.ts";
import { groupParam } from "../book.ts";
import { type ApiContext, HttpError, readJson } from "./context.ts";

export function createLibraryRoutes(ctx: ApiContext) {
  const { deps, store, indexer, db, exportLayout, sendExport, findNote, bookService, bootId } = ctx;
  return async function libraryRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
    if (route[0] === "search" && route.length === 1 && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const tag = url.searchParams.get("tag") ?? undefined;
      const limitRaw = Number(url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 20;
      sendJson(res, 200, { items: search(db, q, { tag, limit }) });
      return true;
    }

    // —— 导出（export-001）：pdf 由后台浏览器生成；html 给找不到浏览器时的打印对话框兜底 ——
    if (route[0] === "export" && route.length === 2 && (route[1] === "pdf" || route[1] === "html") && method === "POST") {
      const payload = await readJson(req);
      const id = typeof payload.id === "string" ? payload.id : "";
      if (!id) throw new HttpError(400, "缺少 id");
      const options: ExportOptions = {
        layout: exportLayout(payload.layout),
        dark: payload.dark === true,
        meta: payload.meta !== false,
      };
      const row = findNote(id);
      const note = store.read(row.path);
      const meta = note.parsed.meta;
      const html = buildExportHtml(
        { title: meta.title, body: note.parsed.body, updated: meta.updated, group: meta.group ?? null, tags: meta.tags },
        options,
        loadExportCss(),
        inlineImages(store, row.path),
      );
      await sendExport(res, route[1], html, exportFileName(meta.title));
      return true;
    }

    // —— 整本导出（book-003）：连读的章节顺序，封面 + 目录页 + 每章新起一页 ——
    if (route[0] === "export" && route.length === 3 && route[1] === "book" && (route[2] === "pdf" || route[2] === "html") && method === "POST") {
      const payload = await readJson(req);
      const group = groupParam(payload.group);
      const book = bookService.buildBook(group);
      const chapters = book.chapters.flatMap((chapter) =>
        chapter.kind === "note"
          ? [{ title: chapter.title, body: chapter.body, path: chapter.path, from: chapter.foreign ? chapter.group : null }]
          : [],
      );
      if (chapters.length === 0) throw new HttpError(400, "这个项目还没有可导出的章节");
      const title = group.includes("/") ? group.slice(group.indexOf("/") + 1) : group;
      const html = buildBookExportHtml(
        {
          title,
          group,
          overview: book.index ? { body: book.index.body, path: book.index.path, title: book.index.title } : null,
          chapters,
          date: toLocalIso((deps.now ?? (() => new Date()))()).slice(0, 10),
        },
        { layout: exportLayout(payload.layout), dark: payload.dark === true },
        loadExportCss(),
        imageInliner(store),
      );
      // 整本可能上百页：比单篇多给些时间
      await sendExport(res, route[2], html, exportFileName(title), 120_000);
      return true;
    }

    if (route[0] === "backlinks" && route.length === 2 && method === "GET") {
      const id = route[1];
      const row = findNote(id);
      const backlinks = db
        .prepare(
          `SELECT DISTINCT n.id, n.path, n.title FROM links l
             JOIN notes n ON n.id = l.src_id
            WHERE l.target_id = ? OR (l.target_id IS NULL AND (l.target_title = ?
               OR l.target_title IN (SELECT alias FROM aliases WHERE note_id = ?)))`,
        )
        .all(id, row.title, id) as Array<{ id: string; path: string; title: string }>;
      const outlinks = db
        .prepare("SELECT target_title, target_id FROM links WHERE src_id = ?")
        .all(id) as Array<{ target_title: string; target_id: string | null }>;
      sendJson(res, 200, {
        backlinks: backlinks.map((b) => ({ id: b.id, title: b.title, relPath: b.path })),
        outlinks: outlinks.map((o) => ({
          title: o.target_title,
          targetId: o.target_id,
          resolved: Boolean(o.target_id),
        })),
      });
      return true;
    }

    if (route[0] === "timeline" && route.length === 1 && method === "GET") {
      const from = url.searchParams.get("from");
      const to = url.searchParams.get("to");
      const where: string[] = [];
      const params: string[] = [];
      if (from) {
        where.push("created >= ?");
        params.push(from);
      }
      if (to) {
        where.push("created <= ?");
        params.push(to);
      }
      const rows = db
        .prepare(
          `SELECT id, path, title, type, created, updated FROM notes
            ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
            ORDER BY created DESC, updated DESC`,
        )
        .all(...params) as Array<{
        id: string;
        path: string;
        title: string;
        type: string;
        created: string;
        updated: string;
      }>;
      // 别名（link-003）：前端靠时间线判断「已知笔记」、点双链跳转、[[ 补全
      const aliasesOf = new Map<string, string[]>();
      for (const a of db.prepare("SELECT note_id, alias FROM aliases ORDER BY alias").all() as Array<{ note_id: string; alias: string }>) {
        const list = aliasesOf.get(a.note_id) ?? [];
        list.push(a.alias);
        aliasesOf.set(a.note_id, list);
      }
      sendJson(res, 200, {
        items: rows.map((r) => ({
          id: r.id,
          relPath: r.path,
          title: r.title,
          aliases: aliasesOf.get(r.id) ?? [],
          type: r.type,
          created: r.created,
          updated: r.updated,
        })),
      });
      return true;
    }

    if (route[0] === "tags" && route.length === 1 && method === "GET") {
      const rows = db
        .prepare("SELECT tag, COUNT(*) AS count FROM tags GROUP BY tag ORDER BY count DESC, tag")
        .all() as Array<{ tag: string; count: number }>;
      sendJson(res, 200, { items: rows });
      return true;
    }

    // 笔记变化推送（SSE）：只说哪篇变了，不带正文
    if (route[0] === "events" && route.length === 1 && method === "GET") {
      const session = sseStart(res);
      session.send("hello", { bootId, stamp: deps.stamp ?? null });
      const batcher = new ChangeBatcher({ send: (message) => session.send("notes", message) });
      const unsubscribe = indexer.onChange((event) => batcher.push(event));
      await new Promise<void>((resolve) => {
        if (session.signal.aborted) resolve();
        else session.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      unsubscribe();
      batcher.close();
      await session.close();
      return true;
    }

    return false;
  };
}
