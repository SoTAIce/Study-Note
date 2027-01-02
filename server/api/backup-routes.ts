/**
 * refactor-002：WebDAV 备份（/api/backup…）：状态、立即备份、测试连接、设置、快照列表与内容、从快照恢复单篇。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { sendJson } from "../app.ts";
import { describeWebdavError, loadBackupConfig, maskBackupConfig, saveBackupConfig } from "../backup.ts";
import { ConflictError } from "../store.ts";
import { type ApiContext, HttpError, readJson } from "./context.ts";

export function createBackupRoutes(ctx: ApiContext) {
  const { deps, store, indexer, dataDir } = ctx;
  return async function backupRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
    // —— 备份（通用 WebDAV）——
    if (route[0] === "backup") {
      const backup = deps.backup;
      if (!backup) throw new HttpError(503, "备份服务未启用");

      if (route.length === 1 && method === "GET") {
        sendJson(res, 200, backup.status());
        return true;
      }

      if (route.length === 1 && method === "POST") {
        try {
          const result = await backup.run();
          sendJson(res, 200, result);
        } catch (err) {
          const info = describeWebdavError(err);
          sendJson(res, info.code === "UNCONFIGURED" ? 400 : 502, {
            error: info.message,
            code: info.code,
          });
        }
        return true;
      }

      if (route[1] === "config" && method === "GET") {
        sendJson(res, 200, maskBackupConfig(loadBackupConfig(dataDir)));
        return true;
      }

      if (route[1] === "config" && method === "PUT") {
        const payload = await readJson(req);
        const cfg = saveBackupConfig(dataDir, {
          url: typeof payload.url === "string" ? payload.url.trim() : undefined,
          account: typeof payload.account === "string" ? payload.account.trim() : undefined,
          remoteRoot: typeof payload.remoteRoot === "string" ? payload.remoteRoot.trim() : undefined,
          intervalMinutes: payload.intervalMinutes as number | undefined,
          keepDays: payload.keepDays as number | undefined,
          requestBudget: payload.requestBudget as number | undefined,
          password: typeof payload.password === "string" ? payload.password : undefined,
        });
        backup.invalidate();
        sendJson(res, 200, maskBackupConfig(cfg));
        return true;
      }

      if (route[1] === "test" && method === "POST") {
        try {
          await backup.test();
          sendJson(res, 200, { ok: true });
        } catch (err) {
          const info = describeWebdavError(err);
          sendJson(res, info.code === "UNCONFIGURED" ? 400 : 502, { error: info.message, code: info.code });
        }
        return true;
      }

      if (route[1] === "snapshots" && route.length === 2 && method === "GET") {
        sendJson(res, 200, { items: backup.listSnapshots() });
        return true;
      }

      if (route[1] === "snapshots" && route.length === 3 && method === "GET") {
        const day = route[2];
        sendJson(res, 200, { day, items: backup.snapshotFiles(day) });
        return true;
      }

      if (route[1] === "snapshots" && route.length === 4 && route[3] === "file" && method === "GET") {
        const day = route[2];
        const relPath = url.searchParams.get("path") ?? "";
        try {
          const content = await backup.readSnapshotFile(day, relPath);
          if (content === null) throw new HttpError(404, "快照里没有这个文件");
          sendJson(res, 200, { day, path: relPath, content });
        } catch (err) {
          const info = describeWebdavError(err);
          if (info.code === "BAD_REQUEST") throw new HttpError(400, info.message);
          sendJson(res, 502, { error: info.message, code: info.code });
        }
        return true;
      }

      if (route[1] === "restore" && route.length === 2 && method === "POST") {
        const payload = await readJson(req);
        const day = typeof payload.day === "string" ? payload.day : "";
        const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
        const baseHash = typeof payload.baseHash === "string" ? payload.baseHash : undefined;
        if (!day || !relPath) throw new HttpError(400, "缺少 day 或 relPath");
        let content: string | null;
        try {
          content = await backup.readSnapshotFile(day, relPath);
        } catch (err) {
          const info = describeWebdavError(err);
          if (info.code === "BAD_REQUEST") throw new HttpError(400, info.message);
          sendJson(res, 502, { error: info.message, code: info.code });
          return true;
        }
        if (content === null) throw new HttpError(404, "快照里没有这个文件");
        // 「本地原本有没有这篇」决定前端提示语：没有就是"按原路径复活"
        let existed = true;
        try {
          store.read(relPath);
        } catch {
          existed = false;
        }
        try {
          indexer.ignoreNext(relPath);
          const restored = store.restoreFromSnapshot(relPath, content, baseHash);
          indexer.indexFile(relPath);
          sendJson(res, 200, {
            ok: true,
            created: !existed,
            id: restored.id,
            relPath: restored.relPath,
            hash: restored.hash,
            meta: restored.parsed.meta,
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
    }

    return false;
  };
}
