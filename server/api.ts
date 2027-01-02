/**
 * HTTP 接口入口（refactor-002 之后）：建共用的 context 和各路由模块，按原来的顺序依次分派，
 * 最后把各种错误统一翻译成状态码。各路由的代码在 server/api/ 下（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./app.ts";
import { GroupsHttpError } from "./groups-api.ts";
import { ReviewHttpError } from "./review-api.ts";
import { BookHttpError } from "./book.ts";
import { TemplatesHttpError } from "./templates.ts";
import { HelpHttpError } from "./help.ts";
import { createApiContext, type ApiDeps, HttpError, readJson } from "./api/context.ts";
import { createGroupsRoutes } from "./api/groups-routes.ts";
import { createNotesRoutes } from "./api/notes-routes.ts";
import { createLibraryRoutes } from "./api/library-routes.ts";
import { createFilesRoutes } from "./api/files-routes.ts";
import { createAiRoutes } from "./api/ai-routes.ts";
import { createBackupRoutes } from "./api/backup-routes.ts";
import { createAgentRoutes } from "./api/agent-routes.ts";
export { NOTES_PAGE, NOTES_PAGE_MAX, type ApiDeps } from "./api/context.ts";

export function createApi(deps: ApiDeps) {
  const ctx = createApiContext(deps);
  // 早就拆出去的复习 / 连读 / 模板 / 帮助
  const { reviewRoutes, bookRoutes, templatesRoutes, helpRoutes } = ctx;

  // 各资源的路由（refactor-002），顺序和下面分派的顺序一致
  const notesRoutes = createNotesRoutes(ctx);
  const libraryRoutes = createLibraryRoutes(ctx);
  const filesRoutes = createFilesRoutes(ctx);
  const aiRoutes = createAiRoutes(ctx);
  const agentRoutes = createAgentRoutes(ctx);
  const backupRoutes = createBackupRoutes(ctx);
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
      if (await agentRoutes(req, res, method, route, url)) return true;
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
