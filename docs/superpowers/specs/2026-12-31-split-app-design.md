# refactor-001 拆分 App.tsx 设计方案

状态：用户 2027-01-01 批准；2027-01-02 做完第 1～5 步和第 6 步的一部分（首页、三条浮层）后，用户决定就此收尾，App.tsx 2313 → 1283 行（原定 500 行）。

## 现状

`web/src/App.tsx` 2313 行：58 个 `useState`、18 个 `useEffect`，所有状态和处理函数都在一个组件里。按注释分块，大致是：

| 块 | 行数（约） | 内容 |
|---|---|---|
| 状态声明 + refs | 170 | 左栏数据、当前笔记与草稿、右栏、弹层、备份、模板、撤销、外观、简卡 |
| 提示 / 列表加载 / 备份状态 | 110 | toast、`loadList` / `loadMoreNotes` / `refreshSidebar` |
| 自动保存 | 140 | `scheduleSave` / `doSave`、保存状态 |
| 打开 / 关闭笔记、标签页 | 180 | `openNote`、`closeTab`、新建 |
| 分组操作 | 290 | 新建 / 改名 / 删除分组、移动当前笔记 |
| 冲突处理 | 40 | 409 |
| 外部编辑同步 | 270 | 订阅、决策、删除确认 |
| 导出 / 历史 / 捕获 / 回收站 / AI 插入 | 130 | |
| 快捷键 / `?` / 拖入导入 / 阅览翻篇 | 240 | |
| 渲染 | 640 | 左栏、主区各屏、欢迎页、右栏、十几个弹层 |

## 目标

- **行为完全不变**：不改任何界面、文案、快捷键、接口调用顺序。验证靠现有的 754 个单测和 46 步 E2E，不放宽、不改断言。
- `App.tsx` 降到 **500 行以内**（功能清单原定的目标）：它只负责把各块接起来，再渲染外层布局。

## 拆法

新目录 `web/src/app/`，每个文件一块：

### Hooks（状态 + 处理函数）

| 文件 | 管什么 | 对外给出 |
|---|---|---|
| `use-toast.ts` | 提示条 | `toast`、`showToast` |
| `use-lists.ts` | 左栏数据：笔记列表（分页）、时间线、标签、分组、未分组数、备份状态行 | 数据 + `loadList` / `loadMoreNotes` / `refreshSidebar` / `refreshBackupStatus` |
| `use-editor.ts` | 当前笔记、草稿、自动保存、保存状态、打开 / 关闭、标签页、409 冲突 | `current`、`draft`、`openNote`、`doSave`、`scheduleSave`、`closeTab`…… |
| `use-group-actions.ts` | 分组新建 / 改名 / 删除 / 移动当前笔记 | 处理函数 |
| `use-live-sync.ts` | 外部编辑同步（订阅、决策、删除确认） | `appUpdated` 等提示状态 |
| `use-shortcuts.ts` | 全局快捷键、`?` 打开速查 | 无（只挂监听） |
| `use-md-import.ts` | 拖 .md 进窗口：遮罩、落点、导入框 | `dropHint`、`importing`、处理函数 |

hooks 之间的依赖用参数显式传。比如 `use-group-actions` 需要 `current`、`openNote`、`refreshSidebar`，就由 App 传进去。不引入全局 store，也不加新依赖。现有的「ref 存最新值、避免闭包拿到旧状态」的写法原样搬过去，不改逻辑。

### 组件（渲染）

| 文件 | 内容 |
|---|---|
| `WelcomeScreen.tsx` | 首页：问候、统计卡片、最近更新 |
| `MainScreens.tsx` | 主区按 `screen` 切换：编辑页 / 新建页 / AI 对话 / 简卡 / 连读 / 回收站 |
| `Overlays.tsx` | 搜索、阅览模式、导出、历史、捕获、拖入遮罩、帮助、导入、规整、模板、备份、应用已更新提示、toast |
| `MobileNav.tsx` | 窄屏顶栏和抽屉 |

## 做法（分步提交，每步都全绿）

每一步只搬一块，搬完跑 `pnpm typecheck && pnpm test && pnpm build && pnpm e2e`，全绿才提交：

1. `use-toast` + `use-lists`
2. `use-editor`（最大、牵扯最多，单独一步）
3. `use-group-actions` + 冲突处理
4. `use-live-sync`
5. `use-shortcuts` + `use-md-import` + 阅览翻篇
6. 渲染拆成 `WelcomeScreen` / `MainScreens` / `Overlays` / `MobileNav`
7. 收尾：行数核对、文档（`web/README.md` 模块地图）、证据、`./init.sh`、CI 两平台、并 main

中途某一步 E2E 不过，就先修好再往下走，不叠着改。

## 风险

- 这是纯搬移，最容易出问题的是**闭包和 effect 依赖**：搬进 hook 后，某个处理函数拿到的是旧状态。现有的 E2E 覆盖了保存、冲突、外部编辑、分组、拖入导入、快捷键等主要流程，能兜住大部分。
- 有两处 E2E 覆盖不到、只能靠仔细对照：
  - 窄屏抽屉；
  - 「应用已更新」提示。
- 改动面大，跨好几次提交。如果中途要停，每一步都是能用的状态。
