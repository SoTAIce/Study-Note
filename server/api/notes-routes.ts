/**
 * refactor-002：笔记（/api/notes…）：列表（分页）、新建、拖入导入、批量 / 单篇移动、历史版本、单篇读写删。同一前缀的几条按原顺序排：import、move 必须在 /:id 之前。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../app.ts";
import { groupFilterSql, upsertGroup } from "../groups.ts";
import { type NoteType } from "../parse.ts";
import { ConflictError, HistoryNotFoundError, type HistoryReason } from "../store.ts";
import { isValidVersionId } from "../history.ts";
import { resolveNewNoteTemplate } from "../templates.ts";
import { IMPORT_MAX_BYTES, isMarkdownFileName } from "../import-md.ts";
import { templateSkeleton } from "../../web/src/lib/templates.ts";
import { type ApiContext, pageParams, HttpError, type NoteRow, summarize, readJson } from "./context.ts";

export function createNotesRoutes(ctx: ApiContext) {
  const { store, indexer, db, dataDir, findNote, groupValue, groupInput, tagsOf, reindex } = ctx;
  return async function notesRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
    // /api/notes
    if (route[0] === "notes" && route.length === 1) {
      if (method === "GET") {
        const type = url.searchParams.get("type");
        const tag = url.searchParams.get("tag");
        const rawGroup = url.searchParams.get("group");
        const where: string[] = [];
        const params: Array<string> = [];
        if (type) {
          where.push("n.type = ?");
          params.push(type);
        }
        if (tag) {
          where.push("n.id IN (SELECT note_id FROM tags WHERE tag = ?)");
          params.push(tag);
        }
        if (rawGroup && rawGroup.trim().toLowerCase() === "none") {
          where.push("(n.group_name IS NULL OR n.group_name = '')");
        } else if (rawGroup) {
          // 父分组包含它的子项目（agent → agent/looprun）
          const filter = groupFilterSql("n.group_name", rawGroup);
          where.push(filter.sql);
          params.push(...filter.params);
        }
        // 分页（perf-004）：以前写死 LIMIT 2000，超过的笔记看不到也没有提示
        const { limit, offset } = pageParams(url);
        const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
        const total = (db.prepare(`SELECT COUNT(*) AS c FROM notes n ${whereSql}`).get(...params) as { c: number }).c;
        const rows = db
          .prepare(
            `SELECT n.id, n.path, n.title, n.type, n.created, n.updated, n.excerpt, n.group_name AS "group"
               FROM notes n ${whereSql}
              ORDER BY n.updated DESC, n.path LIMIT ? OFFSET ?`,
          )
          .all(...params, limit, offset) as NoteRow[];
        // 只取这一页笔记的标签
        const byNote = new Map<string, string[]>();
        if (rows.length > 0) {
          const tagRows = db
            .prepare(`SELECT note_id, tag FROM tags WHERE note_id IN (${rows.map(() => "?").join(", ")})`)
            .all(...rows.map((row) => row.id)) as Array<{ note_id: string; tag: string }>;
          for (const t of tagRows) {
            const list = byNote.get(t.note_id) ?? [];
            list.push(t.tag);
            byNote.set(t.note_id, list);
          }
        }
        sendJson(res, 200, {
          items: rows.map((row) => summarize(row, (byNote.get(row.id) ?? []).sort())),
          total,
          offset,
          limit,
        });
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        let text = typeof body.body === "string" ? body.body : "";
        const type: NoteType =
          body.type === "idea" || body.type === "source" || body.type === "index" ? (body.type as NoteType) : "note";
        const groupName = groupValue(body.group);
        // 模板（tpl-001）只给普通笔记，想法、来源、目录不套用。
        // 显式指定的：记下模板名，正文空着就预填骨架；没指定的：只在正文空着时自动套用组的默认模板，
        // 免得「正文是别处来的、文件头却写着某个模板」
        const template =
          type === "note" && (body.template !== undefined || !text.trim())
            ? resolveNewNoteTemplate(dataDir, groupName, body.template)
            : null;
        if (template && !text.trim()) text = templateSkeleton(template);
        const group = groupInput(body.group);
        const note = store.create({
          title: typeof body.title === "string" ? body.title : undefined,
          body: text,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          type,
          source: typeof body.source === "string" ? body.source : undefined,
          group,
          template: template?.name ?? null,
        });
        reindex(note.relPath);
        sendJson(res, 201, {
          id: note.id,
          relPath: note.relPath,
          hash: note.hash,
          meta: note.parsed.meta,
          body: note.parsed.body,
        });
        return true;
      }
    }

    // /api/notes/import（import-001）：拖进来的一个 .md 导入成新笔记；同样要排在 /api/notes/:id 之前
    if (route[0] === "notes" && route.length === 2 && route[1] === "import" && method === "POST") {
      const payload = await readJson(req);
      const fileName = typeof payload.fileName === "string" ? payload.fileName.trim() : "";
      const content = typeof payload.content === "string" ? payload.content : null;
      if (!fileName || !isMarkdownFileName(fileName)) throw new HttpError(400, "只能导入 .md 文件");
      if (content === null) throw new HttpError(400, "缺少文件内容");
      if (Buffer.byteLength(content, "utf8") > IMPORT_MAX_BYTES) {
        throw new HttpError(413, `文件超过 ${IMPORT_MAX_BYTES / 1024 / 1024}MB，不能导入`);
      }
      if (content.includes("\uFFFD")) throw new HttpError(400, "文件不是 UTF-8 编码（读出来有乱码），先另存为 UTF-8 再导入");
      const title = typeof payload.title === "string" ? payload.title : undefined;
      if (title !== undefined && ([...title.trim()].length > 200 || /[\u0000-\u001f]/.test(title))) {
        throw new HttpError(400, "参数错误：标题太长或有不可见字符");
      }
      const group = groupInput(payload.group);
      const note = store.importNote({
        fileName,
        content,
        title,
        group,
        idTaken: (id) => db.prepare("SELECT 1 FROM notes WHERE id = ?").get(id) !== undefined,
      });
      reindex(note.relPath);
      sendJson(res, 201, {
        id: note.id,
        relPath: note.relPath,
        hash: note.hash,
        meta: note.parsed.meta,
        body: note.parsed.body,
      });
      return true;
    }

    // /api/notes/move（批量）——必须排在 /api/notes/:id 之前，否则 "move" 会被当成笔记 id
    if (route[0] === "notes" && route.length === 2 && route[1] === "move" && method === "POST") {
      const payload = await readJson(req);
      const ids = Array.isArray(payload.ids) ? payload.ids.map(String).filter(Boolean) : [];
      if (ids.length === 0) throw new HttpError(400, "参数错误：ids 不能为空");
      if (ids.length > 200) throw new HttpError(400, "参数错误：一次最多移动 200 篇");
      // 缺字段不能默认成 null：那等于静默把一批笔记的 group 行删掉（显式传 null 才算移出）
      if (!("group" in payload)) throw new HttpError(400, "参数错误：缺少 group 字段（移出分组请传 null）");
      const group = groupValue(payload.group);

      const moved: string[] = [];
      const failed: Array<{ id: string; reason: string }> = [];
      for (const id of ids) {
        try {
          const row = findNote(id);
          store.setGroup(row.path, group, { baseHash: row.hash ?? undefined });
          reindex(row.path);
          moved.push(id);
        } catch (err) {
          failed.push({
            id,
            reason: err instanceof ConflictError ? "文件已被改动，请刷新后重试" : (err as Error).message,
          });
        }
      }
      // 只有真的移动成功了才登记分组：失败的请求不该凭空多出一个空组
      if (group && moved.length > 0) upsertGroup(dataDir, group);
      sendJson(res, 200, { moved, failed });
      return true;
    }

    // /api/notes/:id/move（单篇）
    if (route[0] === "notes" && route.length === 3 && route[2] === "move" && method === "POST") {
      const payload = await readJson(req);
      if (!("group" in payload)) throw new HttpError(400, "参数错误：缺少 group 字段");
      const group = groupValue(payload.group);
      const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : undefined;
      const row = findNote(route[1]);
      try {
        const moved = store.setGroup(row.path, group, { baseHash });
        if (group) upsertGroup(dataDir, group);
        reindex(row.path);
        sendJson(res, 200, {
          ok: true,
          id: moved.id,
          relPath: moved.relPath,
          hash: moved.hash,
          group: moved.parsed.meta.group ?? null,
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          sendJson(res, 409, {
            error: "文件已被外部改动，请刷新后重试",
            // hash 与 currentHash 都给：move 历史上用 hash，PUT 用 currentHash，前端两边都认
            hash: err.currentHash,
            currentHash: err.currentHash,
            diskUpdated: err.diskUpdated,
          });
          return true;
        }
        throw err;
      }
      return true;
    }

    // /api/notes/:id/history[/:versionId[/restore]]
    if (route[0] === "notes" && route.length >= 3 && route[2] === "history") {
      const row = findNote(route[1]);
      const versionId = route[3];
      if (versionId !== undefined && !isValidVersionId(versionId)) {
        throw new HttpError(400, "版本 ID 不合法");
      }
      try {
        if (route.length === 3 && method === "GET") {
          const note = store.read(row.path);
          sendJson(res, 200, { items: store.listHistory(note.id) });
          return true;
        }
        if (route.length === 4 && method === "GET") {
          const note = store.read(row.path);
          const version = store.readVersion(note.id, versionId);
          const { raw: _raw, ...rest } = version;
          sendJson(res, 200, rest);
          return true;
        }
        if (route.length === 5 && route[4] === "restore" && method === "POST") {
          const payload = await readJson(req);
          const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : "";
          if (!baseHash) throw new HttpError(400, "缺少 baseHash 字段");
          indexer.ignoreNext(row.path);
          const restored = store.restoreVersion(row.path, versionId, baseHash);
          indexer.indexFile(row.path);
          sendJson(res, 200, {
            id: restored.id,
            relPath: restored.relPath,
            hash: restored.hash,
            meta: restored.parsed.meta,
            body: restored.parsed.body,
          });
          return true;
        }
      } catch (err) {
        if (err instanceof ConflictError) {
          sendJson(res, 409, {
            error: "文件已被外部修改",
            currentHash: err.currentHash,
            diskUpdated: err.diskUpdated,
          });
          return true;
        }
        if (err instanceof HistoryNotFoundError) throw new HttpError(404, err.message);
        if (err instanceof Error && err.message.startsWith("参数错误")) throw new HttpError(400, err.message);
        throw err;
      }
      throw new HttpError(405, "不支持的请求方法");
    }

    // /api/notes/:id
    if (route[0] === "notes" && route.length === 2) {
      const id = route[1];
      if (method === "GET") {
        const row = findNote(id);
        const note = store.read(row.path);
        sendJson(res, 200, {
          id: row.id,
          relPath: row.path,
          meta: note.parsed.meta,
          body: note.parsed.body,
          hash: note.hash,
          mtime: note.mtime,
          tags: tagsOf(row.id),
          group: note.parsed.meta.group ?? null,
        });
        return true;
      }
      if (method === "PUT") {
        const payload = await readJson(req);
        const row = findNote(id);
        const body = typeof payload.body === "string" ? payload.body : null;
        const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : "";
        if (body === null) throw new HttpError(400, "缺少 body 字段");
        const patch: { title?: string; tags?: string[]; template?: string | null } = {};
        if (typeof payload.title === "string" && payload.title.trim()) patch.title = payload.title.trim();
        // template（tpl-001）：字符串 = 记下这个模板名，null = 去掉文件头那一行；不要求模板还存在
        if (payload.template === null) patch.template = null;
        else if (typeof payload.template === "string") {
          const name = payload.template.trim();
          if ([...name].length > 40 || /[\u0000-\u001f]/.test(name)) throw new HttpError(400, "参数错误：template 不合法");
          patch.template = name || null;
        }
        if (Array.isArray(payload.tags)) patch.tags = payload.tags.map(String);
        // 前端只能要求 edit / ai 两种存档点；restore、agent 等由服务端自己决定
        const checkpoint: HistoryReason | undefined =
          payload.checkpoint === "edit" || payload.checkpoint === "ai" ? payload.checkpoint : undefined;
        try {
          indexer.ignoreNext(row.path);
          const saved = store.save(row.path, body, baseHash, patch, { checkpoint });
          const indexed = indexer.indexFile(row.path);
          sendJson(res, 200, {
            id: saved.id,
            relPath: saved.relPath,
            hash: saved.hash,
            meta: saved.parsed.meta,
            body: saved.parsed.body,
            // perf-001：前端据此决定要不要刷新左栏 / 反链，并就地更新列表里的摘要和标签
            excerpt: indexed?.excerpt ?? "",
            indexTags: indexed?.tags ?? saved.parsed.meta.tags,
            changes: indexed?.changes ?? { title: true, tags: true, meta: true, links: true },
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            sendJson(res, 409, {
              error: "文件已被外部修改",
              currentHash: err.currentHash,
              diskUpdated: err.diskUpdated,
            });
            return true;
          }
          throw err;
        }
        return true;
      }
      if (method === "DELETE") {
        const row = findNote(id);
        const { name } = store.moveToTrash(row.path);
        indexer.removeFile(row.path);
        sendJson(res, 200, { ok: true, name });
        return true;
      }
    }

    return false;
  };
}
