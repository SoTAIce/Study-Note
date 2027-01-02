# server/ 模块地图

Node 24 直接运行 `.ts` 源码（类型擦除），零运行时框架。入口 `main.ts`：建 `NoteStore` → 建索引 → 监听文件变化 → 起 HTTP（只听 127.0.0.1）。

## 数据流

```
data/notes/*.md  ──(唯一真源)──►  store.ts  ──►  indexer.ts ──► data/index.db（SQLite，可随时重建）
        ▲                             │
        └── 外部编辑器改动 ── fs.watch ┘          api.ts 读索引列表/搜索，读写笔记一律经 store.ts
```

## 文件职责

| 文件 | 职责 | 改它时要注意 |
|---|---|---|
| `app.ts` | HTTP 闸门（Host / Origin / Content-Type 校验）、静态文件 | 安全闸门有测试 `tests/guard.test.ts`，不要放宽 |
| `api.ts` | `/api/*` 入口：建共用 context 和各路由，按顺序分派，统一把错误翻译成状态码（refactor-002 后 94 行） | 加新接口放进 `api/` 下对应资源的文件；同一前缀的几条要注意先后（如 `/notes/import` 在 `/notes/:id` 前） |
| `api/context.ts` | 共用部分：`HttpError`、`readJson`、分页参数、找笔记、分组参数、重新索引（写笔记前 `indexer.ignoreNext()`，写完 `indexer.indexFile()`）、导出出口，以及复习 / 连读 / 模板 / 帮助这几个已有路由模块 | 各路由文件从 `ctx` 按原名取用 |
| `api/notes-routes.ts` 等 | 按资源的路由：`notes`（笔记）、`library`（搜索 / 导出 / 反链 / 时间线 / 标签 / 推送通道）、`files`（回收站 / 附件 / 文件 / 捕获 / 索引）、`ai`（设置 / 右栏 AI / 规整 / 生成模板）、`agent`（AI 对话）、`backup`（备份）、`groups`（分组） | 每个导出 `createXxxRoutes(ctx)`，返回 true 表示已处理；错误往外抛给 api.ts |
| `store.ts` | 笔记读写、原子写、冲突检测（baseHash）、回收站（清空 `emptyTrash`、超过 30 天自动清理 `purgeTrash`）、历史版本 | 所有写入都带 baseHash；整理动作（setGroup / setTemplate）不改 updated、不写历史；改已有笔记（save、恢复历史、从备份恢复）用 `parse.ts` 的 `rewriteFrontmatter` 只改变了的文件头键，应用不认识的键、块状 tags、顺序、换行风格原样保留（data-001），不要再用 `serializeNote` 整块重写已有文件 |
| `history.ts` | 历史版本命名 / 解析 / 分层稀疏（纯函数） | 设计：`docs/superpowers/specs/2026-11-12-note-history-design.md` |
| `parse.ts` | frontmatter 解析与序列化、标签/双链提取；只改文件头一行的 `patchFrontmatterGroup` / `patchFrontmatterTemplate`；`stripHtmlComments`（去 `<!-- -->`，代码里的不动、行号不变）；`rewriteFrontmatter` 保存时只改变了的键；文件头按顶格键分组读（块状列表 `tags:\n  - a` 认得出，缩进的嵌套键不顶替外层） | 与前端 `web/src/lib/markdown.ts` 的标签规则保持一致 |
| `indexer.ts` / `db.ts` / `search.ts` / `index-diff.ts` | SQLite 索引、FTS5 trigram 全文检索；`indexFile` 返回索引前后对比（保存接口据此告诉前端要不要刷新左栏 / 反链） | 索引是派生数据：schema 变了就重建，不做迁移。`notes_fts.note_id` 是 UNINDEXED 列，按它查 / 删会扫整张全文表——要定位单行用 rowid（全文行的 rowid 与 notes 行对齐，SCHEMA_VERSION 4 起）；`reindexAll` 跳过内容 hash 没变的文件，左栏「重建索引」传 force 全量重写。搜索改动后跑 `pnpm bench:search`，索引改动后跑 `pnpm bench:index` |
| `export.ts` | 导出 PDF：自包含 HTML（复用前端 `renderMarkdown` 和样式；本地图片用 `inlineImages` 嵌成 data:，总量 50MB）、找 Edge / Chrome、经调试管道 `Page.printToPDF`；整本导出（book-003）`buildBookExportHtml`：封面 + 目录页、每章新起一页、章内标题降一级让书签成「章 → 小标题」、书内双链变文档内跳转（`/api/export/book/{pdf,html}`） | 不加依赖；HTML 禁止脚本；浏览器参数全由服务端拼，不含用户输入 |
| `groups.ts` / `groups-api.ts` / `migrate-groups.ts` | 分组（frontmatter 的 `group:`）；`父分组/子项目` 两层，父分组筛选 / 改名 / 删除连带子项目（`groupFilterSql`、`isInGroup`） | 设计：`docs/superpowers/specs/2026-11-02-note-groups-design.md`、子项目见 `2026-11-18-project-book-view-design.md` |
| `ai.ts` / `agent*.ts` / `providers/` | 右栏 AI 动作、AI 对话代理（计划 → 人审批 → 执行 → 可撤销）。ai-001 起：计划动作有 create / append / rewrite / **edit**（`find` 逐字照抄、全文唯一才换，见 `applyEdits`）/ **set_meta**（只改标题、标签）/ **move**（只改分组）/ trash；回复被输出上限截断（`finishReason: "length"`，三个适配器截断优先于工具调用）时不执行、让模型拆小重来，连续 3 次停下报 `AI_TRUNCATED`；工具结果按字数保留（`KEEP_TOOL_CHARS` 6 万字）；工具轮次 `MAX_TOOL_ROUNDS` 30；ai-002 起多了读工具 list_tags / list_groups / get_links / find_similar / read_notes（一次最多 10 篇、6 万字），计划多了 **merge**（`expandMerge` 展开成 create + 来源 trash + 别处双链改指向的 edit，`retargetLinks` 改 `[[旧]]` / `[[旧|别名]]` / `[[旧#节]]` / `![[旧]]`；展开后最多 60 条；ai-006 起 path 可写成某篇来源 = 合并进那篇（就地 rewrite），其余来源 trash）；ai-004 起同一篇的多条动作在 `normalizePlan` 里按顺序在前一条结果上算（`working` 状态），最后 `coalesce` 合成一条（取最「重」的动作类型，差异按磁盘原文算），同一篇既删又改直接拒绝；改写 / 追加 / 删除的卡片标题取文件头标题；每个服务商有 `maxTokens`（默认 16000，`clampMaxTokens` 夹在 1024～200000） | 改笔记必须走计划审批；执行前快照到 `.history/batches/`；fix-201 起执行接口先读完请求体再同步地「查状态 → 执行 → 写状态」（不会执行两遍），同一批已有成功记录时 `executePlan` 抛 `AlreadyExecutedError`，一条没成就不留批次、计划保持待审批，撤销只留下没还原的条目（可重试），AI 回合写回计划列表时现读现写；fix-202 起合并展开的动作共用 `bundle`，`expandSkip` 让它们一起跳过；fix-203 起超过 `MAX_NOTE_BODY`（4 万字，AI 读到的是截断的）的笔记不许 rewrite / merge；fix-204 起撤销删除用 `store.restore` 从回收站搬回、撤销修改用 `store.writeRawAtomic`；同一篇在一个计划里写两条，第二条会在执行时冲突跳过（提示词里叫模型合成一条 edit） |
| `backup.ts` / `webdav.ts` | WebDAV 单向备份与快照恢复；图片附件按二进制只传 `latest/`，不进每日快照 / 月度归档；复习日志（`_review/`）和模板（`_templates/templates.json`）跟着笔记备份，不出现在「从快照恢复笔记」里 | 免费额度每 30 分钟 600 次请求 |
| `book.ts` | 连读（book-001）：`GET /api/book?group=` 按组里 `type: index` 目录笔记的 [[链接]] 顺序组装整本（外来章、缺章、未排入目录）；`POST /api/book/index` 生成目录 / 追加章节（带 baseHash）；`POST /api/book/chapters` 在某章之后新建一章（book-002，`insertIndexLinkAfter` 沿用那一行的列表样式）；`createBookService` 供整本导出复用 | 正文从 store 读，数据库只用来找有哪些笔记；设计：`2026-11-18-project-book-view-design.md` |
| `templates.ts` | 笔记模板（tpl-001）：`data/templates.json` 读写（没有文件 = 内置两种，第一次修改才写盘；写坏了报 500 不悄悄覆盖）、`version` 防两个标签页互相覆盖、子项目默认模板（`groupDefaults`，分组改名 / 删除时 `renameGroupDefaults` / `removeGroupDefaults` 跟着变）、模板改名连带改笔记文件头（`store.setTemplate`，只改 `template:` 一行）；`resolveNewNoteTemplate` 决定新建笔记 / 章节用哪个模板（fix-209：没指定模板时 templates.json 坏了就当不用模板，笔记照样建；明确指定了才报错）。校验、骨架、提示词是纯函数，在 `web/src/lib/templates.ts` 前后端共用 | 笔记文件头 `template:` 是唯一记录，索引 `notes.template` 列可重建；HTML 注释（小节提示）不进摘要、全文索引、简卡解析（`parse.ts` 的 `stripHtmlComments`）；设计：`2026-11-18-note-templates-design.md` |
| `arrange.ts` | 按模板规整（tpl-002）：`POST /api/ai/arrange` 的实现，切块 → 请应用内 AI 只回分配方案（JSON）→ 校验 → 逐字拼好正文，返回给前端预览。切块、校验、拼接是纯函数，在 `web/src/lib/arrange.ts` 前后端共用 | **不写盘**：应用由前端走 AI 整篇替换（历史版本、可撤销）；模型只能回编号，正文每个字来自原文 |
| `template-gen.ts` | AI 生成模板（tpl-003）：`POST /api/ai/template`，三种请求（选 1～5 篇笔记归纳 / 一句话描述 / 按小节改写专属提示词），读笔记时去掉文件头和提示注释、按上限截断，请应用内 AI 只回 JSON，校验后返回。截断、消息、解析与校验是纯函数，在 `web/src/lib/template-gen.ts` | **不写盘**：模板由面板预览、人确认后加入列表，点「保存」才写进 `templates.json` |
| `import-md.ts` | 拖入 .md 导入（import-001）：`prepareImport` 决定标题、合并文件头（未知键和块状 tags 原样保留，id 冲突换新，created 不合法补上，group 按选的来），`store.importNote` 按标题起文件名、原子写；路由 `POST /api/notes/import` | 正文一个字不改；只收前端读好的文本，服务端不去读任意路径；单个文件 ≤ 2MB |
| `help.ts` | 使用手册（help-001）：读仓库里的 `manual/*.md`（文件名排序 = 章节顺序，文件头 title / part，版本 = 内容哈希）；在「使用手册/练习」子项目里生成练习笔记（每章一篇 + `type: index` 目录，文件头带 `manual:`）、重新生成、删除 | 练习笔记经 `store.importNote` 写盘、`moveToTrash` 删除；只动练习子项目里带 `manual:` 行的笔记 |
| `cards.ts` / `fsrs.ts` / `review.ts` / `review-api.ts` | 知识简卡（srs-001）：从正文解析 `> [!card] 标题` 和 `概念 :: 解释`（索引进 `cards` 表）；FSRS 调度；`data/review/log.jsonl` 只追加的复习日志（打分 / 撤回 / 别名），启动重放算状态；卡片墙、今日队列、打分接口 | 复习状态只在日志里，SQLite 只放可重建的卡片；卡片 id 不写进笔记，改标题靠别名接上记录 |
| `attachments.ts` | 图片附件：按文件头认类型（PNG / JPEG / GIF / WebP）、起名（带内容指纹，去重）、原子写到 `attachments/`；读文件接口的白名单 | 不收 SVG；读文件只限库内图片、隐藏目录不给，越界一律 404 |
| `app-stamp.ts` | 代码指纹（repo-003）：`appStamp` 对 server/、web/、构建配置和依赖清单（不含测试和文档）做内容哈希，服务启动时算一次放进 `/api/health` 和推送通道的 hello；`depsStamp` 只看依赖清单；`preparePlan` 决定要不要重装依赖 / 重建前端。`scripts/prestart.ts`（`bin/start.ps1` 调用）照它安装 / 构建并写 `node_modules/.study-deps-stamp`、`dist/.study-build-stamp` | 只用 Node 内置模块（依赖没装时也要能跑）；Windows 上的完整流程由 CI 跑 `scripts/test-start.ps1` 验证 |
| `config.ts` / `net.ts` / `sse.ts` | 配置读写、网络错误翻译、SSE | `config.ts` 读出来是明文、写盘前加密（sec-001），原子写；只替换传进来的顶层段，其余段按文件原文保留；`migrateSecrets` 启动时把明文改成密文，`secretStatus` 给 `GET /api/secrets/status`；fix-209：config.json 坏了时读出来当空（`configCorrupt`），写盘前先改名备份成 `config.json.bad-<时间>`，启动日志和设置页（`configCorrupt` / `configBackups`）都会提示，不会悄悄覆盖 |
| `ai-runtime.ts` | 应用内 AI 用哪个模型（ai-001）：`loadActiveAi` 取服务商配置里当前选中的那个（没保存过服务商时 `loadProviders` 把旧的 AI 网关配置当成一个服务商）；`streamActiveAi` 只要文字的一次生成，OpenAI 兼容走 `ai.ts` 的 `streamAi`，Anthropic / Gemini 走各自的适配器 | 右栏 AI（`POST /api/ai/:mode`）、按模板规整、生成模板都经它；`GET /api/config` 报当前服务商，`PUT /api/config` 在已保存服务商时改的是当前那个 |
| `library.ts` | 给 AI 看库的全貌（ai-002）：`listTags`（大小写合并、按篇数排）、`listGroups`（分组树含父分组和空分组、篇数含子项目）、`linksOf`（出链、反链、提到标题却没加链接的地方）、`findSimilar`（字符三元组重合度，按较短那篇算；给 path 找最像的几篇，给 group 找两两最像的几对，默认 0.5 以上才报） | 只读 SQLite 索引，不碰 .md；不加依赖、不上向量库；分组内两两比最多取 200 篇 |
| `arrange.ts` | 按模板规整（tpl-002）：严格模式切块 → AI 只回分配方案 → 逐字拼好；ai-003 起有自由模式（`mode: "free"`）：`freeArrangeMessages` 让 AI 按模板重写整篇，`cleanFreeReply` 去外层围栏和客套话，`normalizeFreeHeadings`（ai-005）把「## 小节名：说明」「## 1. 小节名」之类改回模板小节名，`web/src/lib/coverage.ts` 的 `checkCoverage` 核对丢掉的硬信息，结果里带 `missing` | 都不写盘，只出预览；应用由前端走 AI 整篇替换（存历史、可撤销） |
| `secrets.ts` | 密钥加密存放（sec-001）：任何层级叫 `apiKey` / `appPassword` 的字段存成 `enc:v1:<钥匙指纹>:<iv>:<tag>:<密文>`（AES-256-GCM，`node:crypto`）；钥匙文件在 `%APPDATA%\StudyNotes\secret.key`（其他系统 `~/.config/study-notes/`，`STUDY_SECRET_DIR` 可改），第一次加密时才生成 | 钥匙每次现读，不缓存；解不开（钥匙不在 / 不对 / 密文被改）当空串，不会把密文当 Key 发出去；明文没变就沿用原密文；测试和 E2E 一律把钥匙目录指到临时目录（`server/tests/setup-env.ts`） |
| `events.ts` | 笔记变化推送（`GET /api/events`）的合并：300ms 一批、同一路径留最后一次、超过 100 条改发 resync | 事件由 `Indexer.onChange` 发出（外部编辑和应用自己的写入都走这里），只说哪篇变了，不带正文 |

## 测试

`tests/*.test.ts`，`pnpm test` 一起跑（node:test）。每个模块的测试文件同名。接口测试在 `tests/api.test.ts` 起真 HTTP 服务。

### 2026-12-28 审查修复（fix-205～fix-210）补充

- `agent-tools.ts`：`read_file` / `read_dir` 的禁读规则是 `DenyRule`（denied：数据目录、钥匙目录 `secretDir()`；allowed：笔记库 `notesRoot`）。笔记库在数据目录里面也能读，`config.json`、`chats/`、钥匙目录即使白名单写了根目录也读不到（fix-205）。
- `agent-plan.ts`：整篇改写正文没变、只改标题 / 标签 / 分组时当成 `set_meta`（fix-206，以前被当成只改分组、标题标签丢了）；合并改双链时跳过代码块和行内代码（fix-210）。
- `ai.ts` / `ai-runtime.ts`：`streamAi` / `streamActiveAi` 多一个 `onFinish(reason)`，报出 `stop` 还是 `length`（被输出上限截断）；超时按 `aiTimeoutMs(maxTokens)` 放宽（至少 120 秒，最多 15 分钟）。`arrange.ts` 自由模式被截断时回 422 `ARRANGE_TRUNCATED`（fix-207）。
- `api.ts`：回收站还原的条目名非法 / 不存在回 400（fix-210）；`PUT /api/agent/providers` 认 `clearApiKeys`。
- fix-211：`agent.ts` 的 `compactRounds` 把工具调用参数也算进一轮的字数；`compactContext` 再把整段对话封顶在 `KEEP_HISTORY_CHARS`（16 万字），只在用户消息处切、最新一问起全留，`runTurn` 发给模型前用它。
- perf-004：`GET /api/notes` 分页（`limit` 默认 200、上限 1000，`offset`），响应带 `total`；`GET /api/timeline` 不再封顶 2000（它是全部笔记的轻量元数据：首页计数、双链解析、`[[` 补全都靠它）；`notes_created` 索引。
- link-003 别名：`parse.ts` 的 `meta.aliases`（只读）；`db.ts` 的 `aliases` 表（索引版本 7）；`indexer.ts` 解析双链「标题优先、再别名、多篇按路径」，索引 / 删除一篇时对相关链接名重新解析；别名进全文的 title 列；timeline / backlinks / 连读 / 合并都认别名。设计：`2026-12-29-wikilink-aliases-design.md`。
- backup-001 请求额度：`backup.ts` 按滚动 30 分钟窗口给 WebDAV 请求计数（`data/backup-state.json` 的 `requests`），到 `requestBudget`（默认 550）就停下、保存进度、记 `resumeAt`，自动备份到点接着传；先传 `latest/`，快照（`complete`）和归档（`monthlyProgress`）断点续传。`webdav.ts` 把坚果云的 503 `BlockedTemporarily` 当限流。设计：`2026-12-31-backup-request-budget-design.md`。
