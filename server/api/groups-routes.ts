/**
 * refactor-002：分组（/api/groups、/api/groups/:name）：列表、新建、改名、删除。
 * 代码原样从 server/api.ts 搬过来（设计：docs/superpowers/specs/2027-01-02-split-api-design.md）。
 * 返回 true 表示这个请求已经处理；false 交给下一个路由。错误照旧往外抛，由 api.ts 统一翻译成状态码。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../app.ts";
import { createGroup, deleteGroup, groupsOverview, renameGroup } from "../groups-api.ts";
import { type ApiContext, readJson } from "./context.ts";

export function createGroupsRoutes(ctx: ApiContext) {
  const { groupsDeps } = ctx;
  return async function groupsRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    route: string[],
    url: URL,
  ): Promise<boolean> {
    // /api/groups
    if (route[0] === "groups" && route.length === 1) {
      if (method === "GET") {
        sendJson(res, 200, groupsOverview(groupsDeps));
        return true;
      }
      if (method === "POST") {
        const body = await readJson(req);
        const name = typeof body.name === "string" ? body.name : "";
        sendJson(res, 200, createGroup(groupsDeps, name));
        return true;
      }
    }

    // /api/groups/:name
    if (route[0] === "groups" && route.length === 2) {
      const name = route[1];
      if (method === "PATCH") {
        const body = await readJson(req);
        const next = typeof body.name === "string" ? body.name : "";
        sendJson(res, 200, renameGroup(groupsDeps, name, next));
        return true;
      }
      if (method === "DELETE") {
        sendJson(res, 200, deleteGroup(groupsDeps, name));
        return true;
      }
    }

    return false;
  };
}
