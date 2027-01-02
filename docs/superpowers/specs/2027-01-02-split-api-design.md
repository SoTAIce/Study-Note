# refactor-002 拆分 server/api.ts 设计方案

状态：用户 2027-01-02 批准，当天按 5 步做完：api.ts 1576 → 94 行，server/api/ 下每个文件都不超过 400 行。

## 现状

`server/api.ts` 共 1576 行：

- **已经拆出去的**：复习、连读、模板、帮助四块，各有自己的路由模块（`review-api.ts`、`book.ts`、`templates.ts`、`help.ts`），`api.ts` 只按顺序分派给它们。
- **还留在 `createApi` 里的**：约 20 类路由，靠一条 if 链逐个判断 `route[0]`。包括：
  - 笔记：列表 / 新建 / 导入 / 移动 / 历史 / 单篇；
  - 搜索、反向链接、时间线、标签、推送通道、导出；
  - 回收站、附件、文件、快速捕获、索引；
  - 设置、密钥状态、右栏 AI、规整、生成模板；
  - AI 对话（agent）；
  - 备份；
  - 分组。
- **文件里还有**：`createApi` 内部的共用小函数（找笔记、读分组参数、重新索引、导出辅助等），以及最后把各种错误翻译成 HTTP 状态码的那一段。

## 目标

- **行为完全不变**：每个接口的路径、参数、返回、状态码、错误文案都不变，匹配顺序也不变。例如 `/api/notes/import`、`/api/notes/move` 必须排在 `/api/notes/:id` 之前，否则 `import`、`move` 会被当成笔记 id。
- **单个文件不超过 400 行**：这是功能清单原定的目标。按下面的拆法估算，每个文件都在 400 行以内。

## 拆法

新目录 `server/api/`：

| 文件 | 内容 | 估计行数 |
|---|---|---|
| `context.ts` | `HttpError`、`readJson`、分页参数、`summarize`，以及原来 `createApi` 里的共用小函数，打包成一个 `ApiContext` 给各路由用 | ~150 |
| `notes-routes.ts` | `/api/notes` 全部：列表、新建、导入、批量 / 单篇移动、历史、单篇读写删 | ~330 |
| `library-routes.ts` | 搜索、反向链接、时间线、标签、推送通道（events）、导出（单篇 / 整本） | ~170 |
| `files-routes.ts` | 回收站、附件、文件、快速捕获、单文件索引、重建索引 | ~160 |
| `ai-routes.ts` | 设置、密钥状态、右栏 AI、接受改写、生成模板、规整 | ~200 |
| `agent-routes.ts` | AI 对话：服务商、对话、计划执行 / 撤销 | ~250 |
| `backup-routes.ts` | 备份 | ~140 |
| `groups-routes.ts` | 分组 | ~50 |
| `api.ts`（留在原处） | `createApi`：建 context 和各路由，按原顺序分派，统一的错误翻译 | ~150 |

每个路由模块导出同一种形状：

```ts
createXxxRoutes(ctx: ApiContext) => (req, res, method, route, url) => Promise<boolean>
```

返回 true 表示已经处理。`api.ts` 按原来 if 链的顺序依次调用，一旦返回 true 就停。错误照旧往外抛，由 `api.ts` 统一翻译成状态码。

路由代码**原样搬运**（用脚本按原文切段，不手改逻辑），共用函数通过 `ctx.xxx` 访问。`createApi` 的参数和返回值不变，`main.ts`、`app.ts` 和所有测试都不用改。

## 做法（分步提交，每步都全绿）

每步搬一到两个模块，搬完跑 `pnpm typecheck && pnpm test`（接口测试覆盖了这些路由）。每两步再跑一次构建和 E2E。

1. `context.ts` + `groups-routes.ts`（先搭好共用部分，拿最小的一块试形状）
2. `notes-routes.ts`
3. `library-routes.ts` + `files-routes.ts`
4. `ai-routes.ts` + `backup-routes.ts`
5. `agent-routes.ts`
6. 收尾：核对每个文件的行数、`server/README.md` 模块地图、证据、`./init.sh`、CI 两平台、并 main

## 风险

- **路由顺序**：同一个 `route[0]` 的几条路由都放在同一个模块里，保持原来的先后；不同模块之间路径前缀不同，互不影响。
- **`readJson` 只能读一次请求体**：和原来一样，每条路由在自己里面读。
- **推送通道（events）是长连接**：搬过去后照样由它自己接管 `res`，不经过统一的 JSON 返回。
- 接口测试覆盖了大部分路由；少数只有 E2E 覆盖的（导出 PDF、推送通道），每两步跑一次 E2E 兜住。
