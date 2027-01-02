# web/ 模块地图

React 19 + Vite，无状态管理库。入口 `src/main.tsx` → `src/App.tsx`。

## 结构

| 位置 | 职责 |
|---|---|
| `src/App.tsx` | 把各块接起来 + 外层布局渲染：筛选、弹层开关、AI 整篇替换与规整、新建页、导出、历史、回收站、左栏 / 主区 / 右栏 / 弹层。状态和逻辑大头在 `src/app/`（refactor-001） |
| `src/app/` | refactor-001 从 App.tsx 拆出来的：`use-toast` 提示条；`use-lists` 左栏数据（列表分页、时间线、标签、分组、备份状态行）；`use-editor` 当前笔记、草稿、自动保存（停手 5 秒 / 连续输入最多 30 秒，节奏见 `lib/save-plan.ts`）、保存冲突、打开 / 关闭 / 标签页、反向链接、自存版本记录；`use-group-actions` 分组新建 / 改名 / 删除 / 移动；`use-live-sync` 外部编辑同步 + 应用已更新提示；`use-shortcuts` 全局快捷键、? 速查、失焦立即存、关页面前提醒；`use-md-import` 拖 .md 导入；`use-reading-nav` 阅览翻篇、双链标题找笔记；`WelcomeScreen` 首页；`AppBanners` 拖入遮罩 / 更新提示 / 提示条；`types.ts` 共用的 Screen。hooks 之间靠参数显式传依赖，代码是原样搬过来的 |
| `src/api.ts` / `groups-api.ts` / `agent-api.ts` / `review-api.ts` / `book-api.ts` / `templates-api.ts` | 类型化 API 客户端，字段与 `server/api.ts` 一一对齐 |
| `src/components/` | 视图组件。`Sidebar` 左栏、`EditorPane` 编辑页、`RightRail`+`AiPanel` 右栏、`HistoryPanel` 历史版本、`BackupPanel` 备份、`AiChatPage` AI 对话页（计划卡片 `PlanCard`，ai-001 起认得局部修改 / 改标题标签 / 移动分组，每条有一句话说明）、`AiChatPage` 输入框上方有三个整理配方按钮（ai-002，`web/src/lib/ai-recipes.ts`：点了把要求填进输入框并选中【】占位；右栏 `AiPanel` 的「整理」组点了由 App 带上当前笔记，经 `request` 让对话页开新对话直接发送）、`ProviderSettings` AI 服务商设置（ai-001 起右栏 AI 的「设置」也打开它，旧的「AI 网关」设置窗口已删；每个服务商可设「单次最多输出」）、`ReadingMode` 阅览模式（read-002 起可分屏：两篇左右并排，分隔条可拖，翻篇 / 导出 / 编辑作用于当前栏）、`ReadingPane` 阅览模式的一栏（目录、滚动、读到的位置、版心）、`ExportDialog` 导出 PDF、`CardsView` 知识简卡（卡片墙 + 今日复习）、`BookView` 连读（目录 + 整个项目连成一篇，书内链接本页跳转，`[` / `]` 翻章；book-002 起可双击就地编辑一章、在此后新建一章、点任务框；book-003 导出整本 PDF，复用 `ExportDialog` 的 `book` 模式）、`MarkdownTextarea` 正文框（快捷键、[[ 补全、粘贴链接、贴图上传；编辑页和连读共用）、`TemplatesPanel` 笔记模板管理（tpl-001：模板列表与排序、小节标题 + 提示、骨架预览、子项目默认模板；tpl-003 起有专属提示词、「让 AI 改写提示词」、预览可切到「复制成提示词」；入口在左栏底部、新建页「管理模板」、分组行的模板按钮、Ctrl+K 输入「模板」）、`ComposeView` 新建页（tpl-001 起可选模板预填骨架、复制成提示词）、`HelpPanel` 帮助面板（help-001：速查 + 使用手册两个页签，生成 / 重新生成 / 删除练习笔记；入口：`?`、左栏底部「帮助」、Ctrl+K「帮助」「快捷键」）、`ImportDialog` 拖入 .md 后的导入框（import-001：标题、分组、正文开头、会保留的文件头键；拖动遮罩和落点判断在 App 的窗口级拖放监听里，分组行和连读页用 `data-drop-group` 标出项目）、`TemplateGenDialog` 让 AI 生成模板（tpl-003：一句话描述或选 1～5 篇笔记归纳，预览里能改，加入模板面板的列表）、`ArrangeDialog` 按模板规整的预览（tpl-002：每个小节收了哪几块 + 前后差异，应用走 AI 整篇替换；ai-003 起可切「自由」模式，左边换成 `lib/coverage.ts` 的核对结果，能一键把缺的原文补到「其他」，还缺着就要勾选确认才能应用）、`ArrangeHint` 粘贴大段后的「要按模板规整吗」提示条、`DiffView` 逐行差异（历史版本面板和规整预览共用）、`SearchPalette` 搜索（`commands` 让关键词命中的命令排在最前）、`ConfirmDialog` 应用内确认框（`ConfirmProvider` 包在根上，组件里 `useConfirm()`；不要再用 `window.confirm`）、`SecretNotice` 密钥加密保存的说明（sec-001：钥匙在哪、换电脑要一起拷；有已保存的密钥解不开时多一条提示；放在 AI 服务商、备份设置里）、`Icon` 内置图标 |
| `src/lib/` | 纯函数（都有 `*.test.ts`）：markdown 渲染、diff、快捷键、时间、主题偏好；`live.ts` 外部编辑同步（连接 `/api/events` + 「当前这篇变了怎么办」的决策）；`save-plan.ts` 自动保存节奏、保存后刷新什么、回声过滤；`reading.ts` 阅览模式的目录 / 当前小节 / 上一篇下一篇 / 位置记忆 / 行宽档位与自动版心（`readingLayout`，read-003）/ 分屏的比例、能否分屏、翻篇作用到哪一栏（read-002）；`export.ts` 导出选项与下载文件名；`trash.ts` 回收站条目还剩几天自动清理；`edit-ops.ts` 正文框的缩进 / 列表续行 / 加粗斜体链接；`image-src.ts` 图片地址换算（相对笔记目录 → 库内路径，`![[图片]]` 的候选位置，前后端共用）；`attachments.ts` 粘贴 / 拖入时挑图片、拼插入文本；`wikilink-complete.ts` 输入 [[ 补全；`scroll-sync.ts` 分栏同步滚动的换算；`preview-delay.ts` 长笔记预览防抖；`caret-coords.ts` 量正文框里字符的位置（DOM，无单测）；`textarea-edit.ts` 把替换用 insertText 应用到正文框（保留浏览器撤销栈，编辑键和 AI 插入 / 整篇替换都走它）；`focus-trap.ts` + `use-dialog-focus.ts` 弹窗焦点陷阱（新弹窗都要接 `useDialogFocus(ref, open)`）；`announce.ts` AI 回复的读屏播报文案；`sidebar-pref.ts` 左栏收起状态（localStorage）；`book.ts` 连读的纯逻辑（去重复标题、目录项、按标题找章、翻章、双击定位光标、整本重取时编辑中那章的去留）；`group-tree.ts` 子项目：平铺分组 → 两层树、前缀判断与替换、树的折叠状态（localStorage）；`review-format.ts` 简卡的间隔 / 到期 / 熟练度文案；`card-signature.ts` 正文里简卡相关行的签名（右栏只在它变时重查）；`download.ts` 下载导出文件 / 打开打印对话框（DOM，无单测，单篇与整本导出共用）；`templates.ts` 笔记模板的内置两种、校验、骨架、给外部 AI 的提示词、分组默认模板（前后端共用，tpl-001）；`arrange.ts` 按模板规整的切块、分配方案解析与校验、逐字拼接、发给模型的消息（前后端共用，tpl-002）；`template-gen.ts` AI 生成模板的笔记截断、发给模型的消息、回复解析与重名处理（前后端共用，tpl-003）；`ai-json.ts` 从模型回复里取 JSON（规整和生成模板共用）；`help.ts` 速查表数据（应用级快捷键带按键组合，单测拿 keyboard.ts 核对）、筛选、`?` 键判断、手册章节分组与章内链接（help-001）；`md-import.ts` 拖入 .md 导入时挑文件、预选分组、预览标题与保留的键、本地图片提醒（import-001）；`clipboard.ts` 复制文字（DOM，无单测）。`markdown.ts` 渲染时去掉完整的 `<!-- -->`（模板小节提示），没闭合的和代码里的照旧显示 |
| `src/styles/global.css` | 设计 token：浅色 / 深色两套，颜色只用这里的变量（带透明度用 `rgba(var(--accent-rgb), x)`） |
| `src/styles/app.css` | 组件样式，按区块分节 |
| `src/styles/content.css` / `reading.css` | 正文排版（预览 / 阅览 / PDF 共用）与阅读排版（字号随容器、代码换行、表格不截断） |

## 约定

- 新颜色先加 token，组件里不写十六进制颜色。
- 视觉规则以仓库根目录的 `DESIGN.md` 为准；`src/lib/design-rules.test.ts` 把其中能机械检查的几条变成了测试。
- 新图标加到 `components/Icon.tsx` 的 `PATHS`，不引图标库（要离线可用）。
- 窄屏断点 760px：左栏变抽屉。改布局后跑 `pnpm e2e`（含 390px 宽度不溢出检查）。
- 自动保存相关的 ref（`dirtyRef` / `hashRef` / `checkpointRef`）是并发正确性的关键，改动前读 `doSave()` 注释。
- 外部编辑同步：收到变化后先等进行中的保存落地，再拉一次磁盘版本比 hash（`checkCurrentNoteExternally`）。规则：一致就忽略；干净就重载；有未保存修改就出冲突；404 隔 1.5 秒复查后把编辑器内容存进回收站再关闭。

### 2026-12-28 审查修复（fix-206～fix-210）补充

- `PlanCard`：每条写笔记标题，路径小字跟在后面；展开后先看「逐行差异」（`DiffView`，只留改动附近 3 行），「改动前」不再把文件头当正文渲染（`plan-view.ts` 的 `bodyOfRaw`）（fix-206）。
- `lib/arrange.ts` 的 `normalizeFreeHeadings` 认更多标题写法（「一、背景」「（二）」「第三节」「**背景**」「背景 说明」，`~~~` 围栏里的不动）；`cleanFreeReply` 围栏后面跟着话时不留孤立的 ```；`lib/coverage.ts` 数字和英文术语按词边界核对、补回时跳过代码块（fix-207）。
- `lib/md-import.ts` 判断文件头的规则和服务端 `parse.ts` 逐条一致（Obsidian 顶格的 `- a` 列表）（fix-208）。
- `SecretNotice` 在 config.json 损坏 / 有损坏备份时提示；App 读不到模板时弹一条提示（fix-209）。
- fix-210：`CaptureModal` 焦点不在输入框时 Esc 也能关；`api.errorMessage` 去掉「参数错误：」前缀；`ProviderSettings` 有「清除 Key」，清空「单次最多输出」= 回默认；`HelpPanel` 页签带 `aria-controls` / `tabpanel`；`ArrangeDialog` 已有结果时点遮罩先确认；编辑页标题区工具栏可以换行，右栏开着时标题不被挤窄；右栏整理配方先确认存盘成功再去对话页。
- fix-211：`lib/reading.ts` 阅读位置表改成有序数组 `[id, 比例]`（`positionOf` 取值），全数字的笔记 id 不再被当成最早读的淘汰；localStorage 里旧的对象格式照样能读。
- perf-004：`lib/paging.ts`（翻页去重、还有没有下一页、底部提示文案）；`Sidebar` 列表底部「已显示 X / 共 Y 篇 · 加载更多」（滚到看得见自动加载），时间流先渲染 300 条、滚到底再多渲染；`MarkdownTextarea` 的 `[[` 补全标题改从时间线取。左栏真正滚动的容器是 `.sidebar__body`。
- link-003 别名：`lib/wikilink-complete.ts` 的 `completionNames`（补全候选含别名、记下指向）；`App` 的 knownTitles / openTitle / resolveTitle 认别名；`EditorPane` 信息行「别名：…」；`lib/book.ts` 的 `findChapter` 可按别名找章。
- perf-005 按需加载：`components/lazy.tsx` 里的 12 个页面 / 面板（AI 对话、简卡、连读、回收站、阅览、导出、历史、帮助、规整、模板、备份、服务商设置）是 React.lazy 的，**在 App / AiPanel / RightRail / Sidebar / EditorPane 里要从 `./components/lazy.tsx` 引入，不要直接 import 原文件**（`lib/lazy-imports.test.ts` 会拦）。带 `open` 的面板第一次打开才挂上，之后一直挂着。简卡的 `CardsIntent` / `useReviewSummary` 在 `components/cards-shared.ts`。
- backup-001：`BackupPanel` 设置里「每 30 分钟最多请求」、状态里「请求额度」一行；文案在 `lib/backup-budget.ts`（默认额度和服务端一致有单测）。
