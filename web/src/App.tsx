import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as api from "./api.ts";
import { appendPage, hasMore, LIST_PAGE } from "./lib/paging.ts";
import { useConfirm } from "./components/ConfirmDialog.tsx";
import CardsView, { useReviewSummary, type CardsIntent } from "./components/CardsView.tsx";
import type {
  BacklinksResult,
  BackupStatus,
  CaptureResult,
  ConflictInfo,
  NoteDetail,
  NoteSummary,
  TagCount,
  TimelineItem,
} from "./api.ts";
import Sidebar from "./components/Sidebar.tsx";
import EditorPane from "./components/EditorPane.tsx";
import type { SaveStatus } from "./components/EditorPane.tsx";
import RightRail from "./components/RightRail.tsx";
import SearchPalette from "./components/SearchPalette.tsx";
import CaptureModal from "./components/CaptureModal.tsx";
import TrashView from "./components/TrashView.tsx";
import ComposeView from "./components/ComposeView.tsx";
import BookView from "./components/BookView.tsx";
import AiChatPage from "./components/AiChatPage.tsx";
import ReadingMode from "./components/ReadingMode.tsx";
import ExportDialog from "./components/ExportDialog.tsx";
import { downloadBlob, printHtml } from "./lib/download.ts";
import type { ExportPrefs } from "./lib/export.ts";
import BackupPanel from "./components/BackupPanel.tsx";
import HistoryPanel from "./components/HistoryPanel.tsx";
import NoteTabs from "./components/NoteTabs.tsx";
import { isInGroup, replacePrefix } from "./lib/group-tree.ts";
import * as groupsApi from "./groups-api.ts";
import type { GroupView } from "./groups-api.ts";
import { resolveKey } from "./lib/keyboard.ts";
import { cardSignature } from "./lib/card-signature.ts";
import { readSidebarCollapsed, writeSidebarCollapsed } from "./lib/sidebar-pref.ts";
import { filterLabel, type Filter } from "./lib/nav.ts";
import { closeNoteTab, renameNoteTab, syncNoteTabTitles, upsertNoteTab, type NoteTab } from "./lib/note-tabs.ts";
import { neighbors } from "./lib/reading.ts";
import type { Edit } from "./lib/edit-ops.ts";
import { applyEditUndoable } from "./lib/textarea-edit.ts";
import { connectLive, decideExternalChange, DELETE_CONFIRM_MS, needsReload, touchesNote, type NoteChange } from "./lib/live.ts";
import {
  autosaveDelay,
  dropOwnEchoes,
  echoKey,
  patchTimeline,
  QUICK_SAVE_MS,
  refreshAfterSave,
} from "./lib/save-plan.ts";
import { isScreenVisible } from "./lib/screen-visibility.ts";
import { relativeTime } from "./lib/time.ts";
import {
  applyThemePref,
  nextThemePref,
  readThemePref,
  readViewMode,
  saveViewMode,
  THEME_LABEL,
  type ThemePref,
  type ViewMode,
} from "./lib/theme.ts";
import Icon from "./components/Icon.tsx";
import TemplatesPanel from "./components/TemplatesPanel.tsx";
import * as templatesApi from "./templates-api.ts";
import type { TemplatesState } from "./templates-api.ts";
import { findTemplate, groupDefaultTemplate, isBlankOrSkeleton, sameTemplate } from "./lib/templates.ts";
import { ARRANGE_PASTE_MIN } from "./lib/arrange.ts";
import ArrangeDialog from "./components/ArrangeDialog.tsx";
import ArrangeHint from "./components/ArrangeHint.tsx";
import ImportDialog from "./components/ImportDialog.tsx";
import HelpPanel, { type HelpTab } from "./components/HelpPanel.tsx";
import { isHelpKey, MANUAL_GROUP } from "./lib/help.ts";
import { defaultImportGroup, hasImageItem, isFileDrag, pickMarkdown } from "./lib/md-import.ts";
import "./styles/app.css";
import "./styles/content.css";
import "./styles/reading.css";
import { recipePrompt, type RecipeId } from "./lib/ai-recipes.ts";

type Screen = "notes" | "trash" | "compose" | "ai" | "cards" | "book";
type ToastKind = "info" | "ok" | "error";
type Toast = { id: number; text: string; kind: ToastKind };


export default function App() {
  // —— 左栏数据 ——
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const confirm = useConfirm();
  const [screen, setScreen] = useState<Screen>("notes");
  const [aiMounted, setAiMounted] = useState(false);
  /** 右栏点了整理配方（ai-002）：交给 AI 对话页开新对话发出去 */
  const [aiRequest, setAiRequest] = useState<{ text: string; nonce: number } | null>(null);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  /** 当前筛选下一共多少篇（perf-004 分页）；null = 还不知道 */
  const [notesTotal, setNotesTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const listOpts = useRef<NonNullable<Parameters<typeof api.listNotes>[0]>>({});
  const [tags, setTags] = useState<TagCount[]>([]);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [groups, setGroups] = useState<GroupView[]>([]);
  const [ungroupedCount, setUngroupedCount] = useState(0);
  const [listsLoading, setListsLoading] = useState(true);
  /** 侧栏统计（时间流 / 标签 / 分组）是否至少成功加载过一次；之前首页显示占位，而不是 0 或「还没有笔记」 */
  const [statsReady, setStatsReady] = useState(false);
  const [listsError, setListsError] = useState<string | null>(null);
  /**
   * 已有笔记的标题，预览用来淡化指向不存在笔记的双链（ui-006）。
   * 时间流还没加载时不判断，宁可不标也不误标。perf-004 起时间线不再封顶 2000，笔记再多也是全的。
   */
  const knownTitles = useMemo(
    // link-003：别名也算已有笔记，[[别名]] 不淡化
    () => (statsReady ? new Set(timeline.flatMap((item) => [item.title, ...(item.aliases ?? [])])) : undefined),
    [statsReady, timeline],
  );
  const [reindexing, setReindexing] = useState(false);

  // —— 当前笔记与草稿 ——
  const [current, setCurrent] = useState<NoteDetail | null>(null);
  const [noteTabs, setNoteTabs] = useState<NoteTab[]>([]);
  const [draft, setDraft] = useState<{ title: string; body: string }>({ title: "", body: "" });
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  // —— 右栏 ——
  const [railOpen, setRailOpen] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.innerWidth >= 1100;
  });
  const [backlinks, setBacklinks] = useState<BacklinksResult | null>(null);
  const [backlinksLoading, setBacklinksLoading] = useState(false);
  const [backlinksError, setBacklinksError] = useState<string | null>(null);
  const [selectionLength, setSelectionLength] = useState(0);
  const [aiFocusSignal, setAiFocusSignal] = useState(0);

  // —— 弹层 / 提示 ——
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);

  // —— WebDAV 备份（侧栏只显示一行状态，面板自己再拉详细状态） ——
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null);

  // —— 笔记模板（tpl-001）：新建页、连读新建章用；面板打开时可定位到某个分组的默认模板 ——
  const [templates, setTemplates] = useState<TemplatesState | null>(null);
  const [templatesPanel, setTemplatesPanel] = useState<{ focusGroup: string | null } | null>(null);
  /** 服务已经是新版本、这一页还是旧界面（repo-003） */
  const [appUpdated, setAppUpdated] = useState(false);

  // —— 新建页 / AI 整篇替换的撤销 ——
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [aiUndoAvailable, setAiUndoAvailable] = useState(false);
  const aiUndoRef = useRef<string | null>(null);
  /** 按模板规整（tpl-002）：预览面板；body 是打开时的正文，应用前要和当前一致 */
  const [arrange, setArrange] = useState<{ initialTemplate: string | null; body: string } | null>(null);
  /** 粘贴大段后的提示条（10 秒自动消失） */
  const [arrangeHint, setArrangeHint] = useState<{ template: string | null } | null>(null);
  /** 帮助面板（help-001）：打开时停在哪个页签；null = 关着 */
  const [helpOpen, setHelpOpen] = useState<HelpTab | null>(null);
  /** 拖文件进窗口时的遮罩（import-001）：group = 指针下的项目（左栏分组行、连读页），null = 任意处 */
  const [dropHint, setDropHint] = useState<{ group: string | null } | null>(null);
  /** 拖进来的 .md，等人在框里确认 */
  const [importing, setImporting] = useState<{ fileName: string; content: string; skipped: number; initialGroup: string | null } | null>(null);
  /** 下次保存顺带写进文件头的模板名（规整后补 template:） */
  const pendingTemplateRef = useRef<string | null | undefined>(undefined);
  /** 自己刚删掉的笔记：推送通道随后会报「被删了」，那是自己的回声，不再去读它（读了只会 404） */
  const selfDeletedRef = useRef(new Set<string>());
  /** 规整前文件头里的模板名：「撤销 AI 改写」时一起还原（undefined = 这次替换没动模板） */
  const aiUndoTemplateRef = useRef<string | null | undefined>(undefined);
  const composeReturnRef = useRef<Screen>("notes");
  const composeGroupRef = useRef("");
  /** 每篇笔记离开时的光标、选区、滚动位置（editor-005，只在本次打开期间记） */
  const viewStateRef = useRef(new Map<string, { start: number; end: number; top: number }>());

  // —— 全屏预览 ——
  const [previewFull, setPreviewFull] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  /** 要导出的不是正在编辑的这篇（分屏阅读里导出右栏那篇，read-002）；null = 当前这篇 */
  const [exportTarget, setExportTarget] = useState<{ id: string; title: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  // —— 外观：主题 / 编辑视图 / 窄屏导航抽屉 ——
  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());
  const [viewMode, setViewMode] = useState<ViewMode>(() => readViewMode());
  const [navOpen, setNavOpen] = useState(false);
  // —— 知识简卡（srs-001） ——
  const [cardsIntent, setCardsIntent] = useState<CardsIntent>({ review: false, seq: 0 });
  const [reviewTick, setReviewTick] = useState(0);
  const reviewSummary = useReviewSummary(reviewTick);
  const reviewTodo = reviewSummary ? reviewSummary.due + reviewSummary.fresh : null;
  // 右栏简卡数只在保存后的正文里简卡相关的行变了时重新查
  const currentCardSig = useMemo(() => cardSignature(current?.body ?? ""), [current?.body]);
  // 连读（book-001）：正在读哪个分组；外部改了笔记时递增 bookTick 让连读整本重取
  const [bookGroup, setBookGroup] = useState<string | null>(null);
  const [bookTick, setBookTick] = useState(0);
  /** 整理配方（ai-002）：先存盘，带上当前笔记的路径、标题、分组，切到 AI 对话页开新对话 */
  async function runRecipe(id: RecipeId): Promise<void> {
    const note = currentRef.current;
    if (!note) return;
    // fix-210：先存盘成功才去对话页，否则 AI 读到的是旧内容
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再让 AI 整理", "error");
      return;
    }
    const text = recipePrompt(id, { path: note.relPath, title: draft.title || note.meta.title, group: note.meta.group ?? null });
    setAiRequest((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }));
    setAiMounted(true);
    setScreen("ai");
    setRailOpen(false);
  }

  function openBook(group: string): void {
    void doSave();
    setNavOpen(false);
    setBookGroup(group);
    setBookTick((n) => n + 1);
    setScreen("book");
    setBacklinks(null);
  }
  function openCards(review: boolean, note?: { id: string; title: string }): void {
    void doSave();
    setNavOpen(false);
    setCardsIntent((prev) => ({ review, note, seq: prev.seq + 1 }));
    setScreen("cards");
    setBacklinks(null);
  }
  /** 宽屏左栏收起成一条窄边（ui-009，Ctrl+\），刷新后记住；窄屏仍是抽屉，不受影响 */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    readSidebarCollapsed(typeof window === "undefined" ? null : window.localStorage),
  );
  function toggleSidebar(): void {
    // 窄屏：左栏是抽屉，快捷键就开关抽屉
    if (window.matchMedia("(max-width: 760px)").matches) {
      setNavOpen((value) => !value);
      return;
    }
    setSidebarCollapsed((value) => {
      writeSidebarCollapsed(window.localStorage, !value);
      return !value;
    });
  }

  // —— refs（自动保存与异步竞态） ——
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const saveTimer = useRef<number | null>(null);
  const savingRef = useRef(false);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const dirtyRef = useRef(false);
  const hashRef = useRef("");
  const noteIdRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  const conflictRef = useRef(false);
  /** 下一次保存要不要强制存一份历史版本：打开笔记后第一次保存 = edit，AI 改写后 = ai */
  const checkpointRef = useRef<"edit" | "ai" | null>(null);
  const listSeq = useRef(0);
  // —— 外部编辑同步（sync-001）：订阅只建一次，处理函数每次渲染更新，避免闭包拿到旧状态 ——
  const currentRef = useRef<NoteDetail | null>(null);
  const noteTabsRef = useRef<NoteTab[]>([]);
  const filterRef = useRef(filter);
  const liveRefreshTimer = useRef<number | null>(null);
  /** 自己保存过的版本（id:hash），推送通道里再看到就是回声，不刷新（perf-001） */
  const ownSavesRef = useRef<string[]>([]);
  /** 上次保存之后第一次改动的时间，用来算「连续输入最多 30 秒存一次」 */
  const firstDirtyAtRef = useRef<number | null>(null);
  /** 只挂一次的事件监听里调用最新的 doSave */
  const doSaveRef = useRef<() => Promise<boolean>>(async () => true);
  const externalCheckRef = useRef<Promise<void>>(Promise.resolve());
  const liveHandlersRef = useRef<{ onChanges: (changes: NoteChange[]) => void; onResync: () => void } | null>(null);
  /** 阅览模式的右栏（read-002）也要知道哪篇变了：null = 整体重新同步 */
  const liveListenersRef = useRef(new Set<(changes: NoteChange[] | null) => void>());
  const subscribeChanges = useCallback((listener: (changes: NoteChange[] | null) => void) => {
    liveListenersRef.current.add(listener);
    return () => {
      liveListenersRef.current.delete(listener);
    };
  }, []);
  const navigateSeq = useRef(0);
  const toastTimer = useRef<number | null>(null);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  useEffect(() => {
    // 读不到（旧服务端、templates.json 写坏了）就当没有模板：新建页照常能用，面板里会显示原因；
    // fix-209：同时提示一句，免得人以为模板都没了
    templatesApi.getTemplates().then(setTemplates, (err: unknown) => {
      setTemplates(null);
      showToast(`笔记模板读不出来：${api.errorMessage(err)}。新建笔记先不套用模板，修好 data/templates.json 后刷新`, "error");
    });
  }, []);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);
  useEffect(() => {
    noteTabsRef.current = noteTabs;
  }, [noteTabs]);
  useEffect(() => {
    filterRef.current = filter;
  }, [filter]);
  useEffect(() => {
    const stop = connectLive({
      onChanges: (changes) => liveHandlersRef.current?.onChanges(changes),
      onResync: () => liveHandlersRef.current?.onResync(),
      // 服务换成了新版本（repo-003）：这一页还是旧界面，提示刷新
      onStamp: (stamp) => setAppUpdated(needsReload(__APP_STAMP__, stamp)),
    });
    return () => {
      stop();
      if (liveRefreshTimer.current !== null) window.clearTimeout(liveRefreshTimer.current);
    };
  }, []);
  useEffect(() => {
    conflictRef.current = conflict !== null;
  }, [conflict]);

  useEffect(() => {
    document.title = current ? `${draft.title || current.meta.title} · Study Notes` : "Study Notes";
  }, [current, draft.title]);

  function cycleTheme(): void {
    const next = nextThemePref(themePref);
    applyThemePref(next);
    setThemePref(next);
    showToast(`主题：${THEME_LABEL[next]}`, "info");
  }

  function changeViewMode(mode: ViewMode): void {
    setViewMode(mode);
    saveViewMode(mode);
  }

  /** 窄屏下，左栏里点了东西就把抽屉收起来。 */
  function fromNav<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    return (...args: A) => {
      setNavOpen(false);
      fn(...args);
    };
  }

  // —— 提示 ——
  function showToast(text: string, kind: ToastKind = "info"): void {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), text, kind });
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 2400);
  }
  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, []);

  // —— 列表加载 ——
  async function loadList(target: Filter): Promise<void> {
    if (target.kind === "timeline" || target.kind === "day") {
      setNotes([]);
      setNotesTotal(null);
      setListsLoading(false);
      return;
    }
    const seq = ++listSeq.current;
    setListsLoading(true);
    setListsError(null);
    try {
      const opts =
        target.kind === "tag"
          ? { tag: target.tag }
          : target.kind === "inbox"
            ? { type: "idea" as const }
            : target.kind === "group"
              ? { group: target.name }
              : target.kind === "none"
                ? { group: "none" }
                : {};
      listOpts.current = opts;
      const res = await api.listNotes({ ...opts, limit: LIST_PAGE });
      if (seq !== listSeq.current) return;
      setNotes(res.items);
      setNotesTotal(res.total);
    } catch (err) {
      if (seq !== listSeq.current) return;
      setListsError(api.errorMessage(err));
    } finally {
      if (seq === listSeq.current) setListsLoading(false);
    }
  }

  /** 左栏滚到底：再要一页（perf-004） */
  async function loadMoreNotes(): Promise<void> {
    if (loadingMore || listsLoading || !hasMore(notes.length, notesTotal)) return;
    const seq = listSeq.current;
    setLoadingMore(true);
    try {
      const res = await api.listNotes({ ...listOpts.current, limit: LIST_PAGE, offset: notes.length });
      if (seq !== listSeq.current) return;
      setNotes((prev) => appendPage(prev, res.items));
      setNotesTotal(res.total);
    } catch (err) {
      if (seq === listSeq.current) showToast(`加载更多笔记失败：${api.errorMessage(err)}`, "error");
    } finally {
      setLoadingMore(false);
    }
  }

  async function refreshSidebar(): Promise<TimelineItem[] | null> {
    // 笔记变了，简卡也可能跟着变：顺带刷新今日复习数
    setReviewTick((n) => n + 1);
    try {
      const [tagRes, timelineRes, groupRes] = await Promise.all([
        api.getTags(),
        api.getTimeline(),
        groupsApi.listGroups(),
      ]);
      setTags(tagRes.items);
      setTimeline(timelineRes.items);
      setGroups(groupRes.items);
      setUngroupedCount(groupRes.ungrouped);
      setStatsReady(true);
      return timelineRes.items;
    } catch (err) {
      setListsError(api.errorMessage(err));
      return null;
    }
  }

  useEffect(() => {
    void loadList(filter);
    void refreshSidebar();
  }, [filter]);

  // —— 备份状态：只喂侧栏那一行字，读不到就当没有（不拿它打扰使用者） ——
  async function refreshBackupStatus(): Promise<void> {
    try {
      setBackupStatus(await api.getBackupStatus());
    } catch {
      setBackupStatus(null);
    }
  }

  useEffect(() => {
    void refreshBackupStatus();
  }, []);

  // —— 自动保存 ——
  /** delay 不给时按自动保存节奏：停手 5 秒，连续输入最多 30 秒（perf-001）；Ctrl+S 直接 doSave */
  function scheduleSave(delay?: number): void {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    if (delay === undefined) {
      const now = Date.now();
      if (firstDirtyAtRef.current === null) firstDirtyAtRef.current = now;
      delay = autosaveDelay(now, firstDirtyAtRef.current);
    }
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void doSave();
    }, delay);
  }

  async function doSave(): Promise<boolean> {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    // 已有保存在飞行中：等它结束再判断是否还有新改动。
    if (savingRef.current) {
      await savePromiseRef.current;
    }

    const id = noteIdRef.current;
    if (!id || !dirtyRef.current) return true;

    savingRef.current = true;
    const snapshot = {
      id,
      body: draftRef.current.body,
      title: draftRef.current.title,
      baseHash: hashRef.current,
      checkpoint: checkpointRef.current,
      template: pendingTemplateRef.current,
    };
    checkpointRef.current = null;
    firstDirtyAtRef.current = null;
    setSaveStatus("saving");
    setSaveError(null);

    const task = (async (): Promise<boolean> => {
      try {
        const saved = await api.saveNote(snapshot.id, {
          body: snapshot.body,
          baseHash: snapshot.baseHash,
          title: snapshot.title.trim() ? snapshot.title.trim() : undefined,
          ...(snapshot.checkpoint ? { checkpoint: snapshot.checkpoint } : {}),
          ...(snapshot.template !== undefined ? { template: snapshot.template } : {}),
        });
        if (snapshot.template !== undefined && pendingTemplateRef.current === snapshot.template) {
          pendingTemplateRef.current = undefined;
        }

        // 期间已经切换了笔记：这次结果只更新列表，不碰当前草稿。
        rememberOwnSave(saved.id, saved.hash);
        if (noteIdRef.current === snapshot.id) {
          hashRef.current = saved.hash;
          const stillDirty =
            draftRef.current.body !== snapshot.body || draftRef.current.title !== snapshot.title;
          dirtyRef.current = stillDirty;
          setCurrent((prev) =>
            prev && prev.id === saved.id
              ? { ...prev, meta: saved.meta, body: saved.body, hash: saved.hash, relPath: saved.relPath }
              : prev,
          );
          setDraft((prev) => ({
            title: prev.title.trim() ? prev.title : saved.meta.title,
            body: prev.body,
          }));
          setSaveStatus(stillDirty ? "dirty" : "saved");
          setNotes((prev) =>
            prev.map((note) =>
              note.id === saved.id
                ? {
                    ...note,
                    title: saved.meta.title,
                    updated: saved.meta.updated,
                    tags: saved.indexTags ?? saved.meta.tags,
                    excerpt: saved.excerpt ?? note.excerpt,
                  }
                : note,
            ),
          );
          // 只改正文时不重新拉左栏和反链；时间线就地更新 updated（首页「最近」靠它排序）
          setTimeline((items) =>
            patchTimeline(items, {
              id: saved.id,
              title: saved.meta.title,
              updated: saved.meta.updated,
              relPath: saved.relPath,
            }),
          );
          const refresh = refreshAfterSave(saved.changes);
          if (refresh.sidebar) void refreshSidebar();
          if (refresh.backlinks) void loadBacklinks(saved.id);
          if (stillDirty) scheduleSave();
        }
        return true;
      } catch (err) {
        if (noteIdRef.current === snapshot.id) {
          const info = api.conflictInfo(err);
          if (info) {
            setConflict(info);
            setSaveStatus("conflict");
            dirtyRef.current = false;
          } else {
            setSaveError(api.errorMessage(err));
            setSaveStatus("error");
            dirtyRef.current = true;
            // 没存成功：存档点要留给下一次重试
            if (snapshot.checkpoint && checkpointRef.current === null) checkpointRef.current = snapshot.checkpoint;
          }
        }
        return false;
      } finally {
        savingRef.current = false;
        savePromiseRef.current = null;
      }
    })();

    savePromiseRef.current = task;
    return task;
  }

  function applyDraftPatch(patch: Partial<{ title: string; body: string }>): void {
    setDraft((prev) => ({ ...prev, ...patch }));
    draftRef.current = { ...draftRef.current, ...patch };
    if (patch.title !== undefined && noteIdRef.current) {
      setNoteTabs((tabs) => renameNoteTab(tabs, noteIdRef.current!, patch.title!));
    }
    dirtyRef.current = true;
    setSaveError(null);
    if (conflictRef.current) return; // 冲突未决：不再自动覆盖
    setSaveStatus((prev) => (prev === "saving" ? prev : "dirty"));
    scheduleSave();
  }

  // —— 打开 / 关闭笔记 ——
  async function loadBacklinks(id: string): Promise<void> {
    if (noteIdRef.current !== id) return;
    setBacklinksLoading(true);
    setBacklinksError(null);
    try {
      const res = await api.getBacklinks(id);
      if (noteIdRef.current === id) setBacklinks(res);
    } catch (err) {
      if (noteIdRef.current === id) setBacklinksError(api.errorMessage(err));
    } finally {
      if (noteIdRef.current === id) setBacklinksLoading(false);
    }
  }

  /** 记下当前这篇的光标和滚动位置，切回来时恢复 */
  function rememberView(): void {
    const id = noteIdRef.current;
    const ta = textareaRef.current;
    if (!id || !ta) return;
    viewStateRef.current.set(id, { start: ta.selectionStart, end: ta.selectionEnd, top: ta.scrollTop });
  }

  function clearEditor(): void {
    rememberView();
    noteIdRef.current = null;
    hashRef.current = "";
    dirtyRef.current = false;
    aiUndoRef.current = null;
    setAiUndoAvailable(false);
    pendingTemplateRef.current = undefined;
    setArrange(null);
    setArrangeHint(null);
    setPreviewFull(false);
    setHistoryOpen(false);
    checkpointRef.current = null;
    setCurrent(null);
    setDraft({ title: "", body: "" });
    setSaveStatus("idle");
    setSaveError(null);
    setConflict(null);
    setBacklinks(null);
    setSelectionLength(0);
  }

  async function openNote(id: string): Promise<void> {
    if (noteIdRef.current === id) {
      setScreen("notes");
      return;
    }
    // 保存没成功（冲突/出错）就不切换：否则当前草稿会被覆盖，改动既没落盘也没提示
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再切换", "error");
      return;
    }
    rememberView();
    const seq = ++navigateSeq.current;
    setLoadingNote(true);
    setNoteError(null);
    setSelectionLength(0);
    try {
      const detail = await api.getNote(id);
      if (seq !== navigateSeq.current) return;
      noteIdRef.current = detail.id;
      hashRef.current = detail.hash;
      dirtyRef.current = false;
      checkpointRef.current = "edit";
      setHistoryOpen(false);
      aiUndoRef.current = null;
      setAiUndoAvailable(false);
      pendingTemplateRef.current = undefined;
      setArrange(null);
      setArrangeHint(null);
      setCurrent(detail);
      setDraft({ title: detail.meta.title, body: detail.body });
      setNoteTabs((tabs) => upsertNoteTab(tabs, { id: detail.id, title: detail.meta.title }));
      setSaveStatus("saved");
      setSaveError(null);
      setConflict(null);
      setScreen("notes");
      void loadBacklinks(detail.id);
    } catch (err) {
      if (seq !== navigateSeq.current) return;
      setNoteError(api.errorMessage(err));
      setCurrent(null);
      setDraft({ title: "", body: "" });
    } finally {
      if (seq === navigateSeq.current) setLoadingNote(false);
    }
  }

  /** 回到首页（欢迎界面）：那里是「新建笔记」的入口，不再一进来就困在编辑器里。 */
  async function goHome(): Promise<void> {
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再离开", "error");
      return;
    }
    clearEditor();
    setScreen("notes");
  }

  async function closeTab(id: string): Promise<void> {
    const currentId = noteIdRef.current;
    const visibleActiveId = screen === "notes" ? currentId : null;
    if (currentId === id && !(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再关闭", "error");
      return;
    }

    const result = closeNoteTab(noteTabs, id, visibleActiveId);
    setNoteTabs(result.tabs);
    if (currentId !== id) return;

    if (visibleActiveId !== id) {
      clearEditor();
      return;
    }

    if (result.nextActiveId) {
      await openNote(result.nextActiveId);
    } else {
      clearEditor();
      setScreen("notes");
    }
  }

  /** 打开「新建笔记」页：不落盘，取消就什么都不留。 */
  async function openCompose(): Promise<void> {
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再新建", "error");
      return;
    }
    composeReturnRef.current = screen;
    // 正在看某个分组时新建：默认放进这个分组（group-001）；连读里新建放进正在读的项目（book-001）
    composeGroupRef.current =
      screen === "book" && bookGroup ? bookGroup : filter.kind === "group" ? filter.name : "";
    setComposeError(null);
    setScreen("compose");
  }

  function cancelCompose(): void {
    setScreen(composeReturnRef.current);
    setComposeError(null);
  }

  async function createFromCompose(input: {
    title: string;
    body: string;
    group: string | null;
    template: string | null;
  }): Promise<void> {
    if (composeBusy) return;
    setComposeBusy(true);
    setComposeError(null);
    // 在当前分组里新建就留在这个分组；其他情况回到全部笔记
    const nextFilter: Filter =
      input.group && filter.kind === "group" && isInGroup(input.group, filter.name)
        ? filter
        : { kind: "all" };
    try {
      const created = await api.createNote({
        title: input.title || undefined,
        body: input.body,
        tags: [],
        ...(input.group ? { group: input.group } : {}),
        // 显式传：null = 用户选了「不用模板」，服务端就不会再自动套用分组默认模板
        template: input.template,
      });
      setFilter(nextFilter);
      setScreen("notes");
      await Promise.all([loadList(nextFilter), refreshSidebar()]);
      await openNote(created.id);
      showToast(input.group ? `已创建，放进「${input.group}」` : "已创建，开始写吧", "ok");
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      setComposeError(api.errorMessage(err));
    } finally {
      setComposeBusy(false);
    }
  }

  // —— 分组：新建 / 改名 / 删除 / 把当前笔记移进去 ——
  async function handleCreateGroup(name: string): Promise<void> {
    try {
      const res = await groupsApi.createGroup(name);
      await refreshSidebar();
      showToast(res.created ? `已建分组「${name}」` : `分组「${name}」已经有了`, "ok");
    } catch (err) {
      showToast(`新建分组失败：${api.errorMessage(err)}`, "error");
    }
  }

  async function reloadTemplates(): Promise<void> {
    try {
      setTemplates(await templatesApi.getTemplates());
    } catch {
      // 读不到就保留旧的
    }
  }

  async function handleRenameGroup(from: string, to: string): Promise<void> {
    try {
      const res = await groupsApi.renameGroup(from, to);
      const failed = res.failed.length;
      // 当前正开着这个组里的笔记：跟着改筛选，别让用户看着空列表
      // 改父分组名时，正在看的子项目也跟着换前缀
      const followUp: Filter =
        filter.kind === "group" && isInGroup(filter.name, from)
          ? { kind: "group", name: replacePrefix(filter.name, from, to) }
          : filter;
      if (followUp !== filter) setFilter(followUp);
      // 子项目默认模板（tpl-001）跟着分组改名 / 删除变了，重读一次
      await Promise.all([loadList(followUp), refreshSidebar(), reloadTemplates()]);
      if (current) await refreshCurrentNote();
      showToast(
        failed === 0 ? `已改名为「${to}」` : `已改名，但有 ${failed} 篇没改成功（可能刚被外部改过）`,
        failed === 0 ? "ok" : "error",
      );
    } catch (err) {
      showToast(`改名失败：${api.errorMessage(err)}`, "error");
    }
  }

  async function handleDeleteGroup(name: string): Promise<void> {
    try {
      const res = await groupsApi.deleteGroup(name);
      const followUp: Filter = filter.kind === "group" && isInGroup(filter.name, name) ? { kind: "all" } : filter;
      if (followUp !== filter) setFilter(followUp);
      // 子项目默认模板（tpl-001）跟着分组改名 / 删除变了，重读一次
      await Promise.all([loadList(followUp), refreshSidebar(), reloadTemplates()]);
      if (current) await refreshCurrentNote();
      showToast(
        res.failed.length === 0
          ? `已删除分组「${name}」，${res.ungrouped} 篇笔记退回未分组`
          : `分组已删，但 ${res.failed.length} 篇没改成功`,
        res.failed.length === 0 ? "ok" : "error",
      );
    } catch (err) {
      showToast(`删除分组失败：${api.errorMessage(err)}`, "error");
    }
  }

  /** 重新读当前笔记的元信息（移动/改名会改磁盘 hash，不刷新会让下次保存撞冲突）。 */
  async function refreshCurrentNote(): Promise<void> {
    const id = noteIdRef.current;
    if (!id) return;
    try {
      const detail = await api.getNote(id);
      if (noteIdRef.current !== id) return;
      hashRef.current = detail.hash;
      setCurrent(detail);
      setNotes((prev) =>
        prev.map((note) => (note.id === detail.id ? { ...note, group: detail.meta.group ?? detail.group ?? null } : note)),
      );
    } catch (err) {
      // 读不到就别装作同步好了：告诉用户，下一次保存可能撞冲突，好过他莫名其妙失败
      showToast(`刷新笔记状态失败：${api.errorMessage(err)}`, "error");
    }
  }

  /** 把当前笔记移到某个组（null = 移出分组）。组织动作不改 updated，也不写历史。 */
  async function handleMoveToGroup(group: string | null): Promise<boolean> {
    const note = current;
    if (!note) return false;
    const before = note.meta.group ?? null;
    // 大小写不同算同一个组（服务端也不区分大小写），别再发一次没用的移动
    if ((before ?? "").toLowerCase() === (group ?? "").toLowerCase()) return true;
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再分组", "error");
      return false;
    }
    try {
      // 带上 baseHash：移动前如果有人改过磁盘上的文件，这里会 409 而不是覆盖掉
      await groupsApi.moveNote(note.id, group, hashRef.current ?? undefined);
      // hash 变了，先刷新当前笔记，再刷列表/侧栏，免得下次保存用旧 hash 撞冲突
      await refreshCurrentNote();
      const followUp: Filter = filter.kind === "group" || filter.kind === "none" ? { kind: "all" } : filter;
      if (followUp !== filter) setFilter(followUp);
      await Promise.all([loadList(followUp), refreshSidebar()]);
      showToast(group ? `已移到「${group}」` : "已移出分组", "ok");
      return true;
    } catch (err) {
      showToast(`分组失败：${api.errorMessage(err)}`, "error");
      return false;
    }
  }

  /** AI 整篇替换：记下旧正文，编辑页会出现「撤销 AI 改写」。 */
  function replaceWholeBody(next: string): void {
    const prev = draftRef.current.body;
    aiUndoRef.current = prev;
    aiUndoTemplateRef.current = undefined;
    checkpointRef.current = "ai";
    setAiUndoAvailable(true);
    setBodyFromAi({ from: 0, to: prev.length, insert: next, selStart: 0, selEnd: 0 }, true);
    showToast("已整篇替换，Ctrl+Z 或「撤销 AI 改写」都能还原", "ok");
  }

  /**
   * AI 改正文（editor-002）：优先走正文框的撤销栈，这样 Ctrl+Z 能一步步撤回；
   * 正文框不在（例如只看预览）时退回直接改状态。两条路最后都按「AI 改动」快速保存。
   */
  function setBodyFromAi(edit: Edit, keepScroll: boolean): void {
    const body = draftRef.current.body;
    const textarea = textareaRef.current;
    const scrollTop = textarea?.scrollTop ?? 0;
    const viaUndoStack = textarea !== null && textarea.value === body && applyEditUndoable(textarea, edit);
    if (viaUndoStack) {
      if (keepScroll && textarea) textarea.scrollTop = scrollTop;
      setSelectionLength(Math.abs(edit.selEnd - edit.selStart));
    } else {
      const next = body.slice(0, edit.from) + edit.insert + body.slice(edit.to);
      setDraft((currentDraft) => ({ ...currentDraft, body: next }));
      draftRef.current = { ...draftRef.current, body: next };
      dirtyRef.current = true;
      setSaveError(null);
      window.requestAnimationFrame(() => {
        const element = textareaRef.current;
        if (!element) return;
        element.setSelectionRange(edit.selStart, edit.selEnd);
        if (keepScroll) element.scrollTop = scrollTop;
      });
    }
    if (!conflictRef.current) {
      setSaveStatus((prevStatus) => (prevStatus === "saving" ? prevStatus : "dirty"));
      scheduleSave(QUICK_SAVE_MS);
    }
  }

  function undoReplace(): void {
    const prev = aiUndoRef.current;
    if (prev === null) return;
    aiUndoRef.current = null;
    setAiUndoAvailable(false);
    if (aiUndoTemplateRef.current !== undefined) {
      pendingTemplateRef.current = aiUndoTemplateRef.current;
      aiUndoTemplateRef.current = undefined;
    }
    setBodyFromAi({ from: 0, to: draftRef.current.body.length, insert: prev, selStart: 0, selEnd: 0 }, true);
    showToast("已还原到 AI 改写前", "ok");
  }

  /** 规整用哪个模板：文件头里的（还存在的话）→ 所在子项目的默认 → 没有（让人选） */
  function arrangeTemplateFor(note: NoteDetail | null): string | null {
    if (!note || !templates) return null;
    const own = findTemplate(templates.templates, note.meta.template ?? null);
    if (own) return own.name;
    return groupDefaultTemplate(templates.groupDefaults, templates.templates, note.meta.group ?? null)?.name ?? null;
  }

  /** 打开「按模板规整」预览（tpl-002）：先落盘，服务端读到的就是现在的正文 */
  async function openArrange(template?: string | null): Promise<void> {
    if (!current) return;
    setArrangeHint(null);
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再规整", "error");
      return;
    }
    if (!templates || templates.templates.length === 0) {
      showToast("还没有模板，先在「笔记模板」里建一个", "error");
      return;
    }
    setArrange({ initialTemplate: template ?? arrangeTemplateFor(current), body: draftRef.current.body });
  }

  /** 应用规整结果：走 AI 整篇替换（存历史版本、可撤销），文件头补上 template: */
  function applyArrange(result: api.ArrangeResult): void {
    const opened = arrange;
    setArrange(null);
    if (!current || !opened) return;
    if (draftRef.current.body !== opened.body || hashRef.current !== result.baseHash) {
      showToast("规整期间正文改过了，没有套用；请重新规整", "error");
      return;
    }
    const before = current.meta.template ?? null;
    replaceWholeBody(result.body);
    if (!sameTemplate(before, result.template)) {
      pendingTemplateRef.current = result.template;
      aiUndoTemplateRef.current = before;
    }
    void api.acceptAi(result.callId);
  }

  const dismissArrangeHint = useCallback(() => setArrangeHint(null), []);

  /** 正文框里一次粘贴了一大段：粘贴前几乎是空的才提示要不要规整 */
  function handleLargePaste(pasted: string, before: string): void {
    if (!current || !templates || templates.templates.length === 0) return;
    if ([...pasted.trim()].length <= ARRANGE_PASTE_MIN) return;
    if (!isBlankOrSkeleton(before, templates.templates)) return;
    setArrangeHint({ template: arrangeTemplateFor(current) });
  }

  /**
   * 应用自己把几篇移进了回收站（帮助里删 / 重新生成练习笔记，help-001）：
   * 当成自删——推送回声不再当外部删除去读、去「抢救」；开着的标签页关掉，正在编辑的这篇清空编辑器。
   */
  function forgetTrashed(ids: string[]): void {
    if (ids.length === 0) return;
    for (const id of ids) selfDeletedRef.current.add(id);
    setNoteTabs((tabs) => tabs.filter((tab) => !ids.includes(tab.id)));
    if (noteIdRef.current && ids.includes(noteIdRef.current)) clearEditor();
  }

  /** 导入（import-001）：服务端合并文件头、写盘；成功后打开它的编辑页。返回错误文字，成功返回 null */
  async function importDropped(input: { title: string; group: string | null }): Promise<string | null> {
    const pending = importing;
    if (!pending) return null;
    try {
      const created = await api.importNote({ fileName: pending.fileName, content: pending.content, title: input.title, group: input.group });
      setImporting(null);
      setPreviewFull(false);
      await Promise.all([refreshSidebar(), loadList(filter)]);
      await openNote(created.id);
      setScreen("notes");
      showToast(`已导入《${created.meta.title}》${input.group ? `到「${input.group}」` : "（不分组）"}`, "ok");
      return null;
    } catch (err) {
      return api.errorMessage(err);
    }
  }

  /** 双链 / 出链里点到不存在的标题：按标题建一条。 */
  async function openTitle(title: string): Promise<void> {
    const found =
      timeline.find((item) => item.title === title) ??
      notes.find((item) => item.title === title) ??
      // link-003：标题都没对上再按别名找，不新建空笔记
      timeline.find((item) => item.aliases?.includes(title));
    if (found) {
      await openNote(found.id);
      return;
    }
    try {
      const created = await api.createNote({ title, body: `# ${title}\n`, tags: [] });
      await Promise.all([refreshSidebar(), loadList(filter)]);
      await openNote(created.id);
      showToast(`已新建「${title}」`, "ok");
    } catch (err) {
      showToast(`新建「${title}」失败：${api.errorMessage(err)}`, "error");
    }
  }

  async function deleteCurrent(): Promise<void> {
    const note = current;
    if (!note) return;
    const ok = await confirm({
      title: `删除「${note.meta.title || "无标题"}」？`,
      message: "会先移入回收站，需要时可以从回收站恢复。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    dirtyRef.current = false;
    selfDeletedRef.current.add(note.id);
    try {
      await api.deleteNote(note.id);
      const result = closeNoteTab(noteTabs, note.id, note.id);
      setNoteTabs(result.tabs);
      if (noteIdRef.current === note.id) {
        clearEditor();
        if (result.nextActiveId) await openNote(result.nextActiveId);
      }
      await Promise.all([loadList(filter), refreshSidebar()]);
      showToast("已移入回收站", "ok");
    } catch (err) {
      selfDeletedRef.current.delete(note.id);
      showToast(`删除失败：${api.errorMessage(err)}`, "error");
    }
  }

  // —— 409 冲突处理 ——
  async function resolveOverwrite(): Promise<void> {
    const info = conflict;
    const id = noteIdRef.current;
    if (!info || !id) return;
    hashRef.current = info.currentHash; // 以磁盘 hash 作为 baseHash，强制覆盖
    setConflict(null);
    dirtyRef.current = true;
    await doSave();
  }

  async function resolveReload(message = "已重新加载磁盘版本"): Promise<void> {
    const id = noteIdRef.current;
    if (!id) return;
    const seq = ++navigateSeq.current;
    setLoadingNote(true);
    try {
      const detail = await api.getNote(id);
      if (seq !== navigateSeq.current) return;
      hashRef.current = detail.hash;
      dirtyRef.current = false;
      setCurrent(detail);
      setDraft({ title: detail.meta.title, body: detail.body });
      setConflict(null);
      setSaveError(null);
      setSaveStatus("saved");
      setSelectionLength(0);
      void loadBacklinks(detail.id);
      showToast(message, "ok");
    } catch (err) {
      showToast(`重新加载失败：${api.errorMessage(err)}`, "error");
    } finally {
      if (seq === navigateSeq.current) setLoadingNote(false);
    }
  }


  // —— 外部编辑同步（sync-001，见 docs/superpowers/specs/2026-11-13-external-edit-sync-design.md） ——

  /** 左栏、统计、标签页标题：300ms 防抖后整体刷新一次 */
  function scheduleLiveRefresh(): void {
    if (liveRefreshTimer.current !== null) window.clearTimeout(liveRefreshTimer.current);
    liveRefreshTimer.current = window.setTimeout(() => {
      liveRefreshTimer.current = null;
      void loadList(filterRef.current);
      void refreshSidebar().then((items) => {
        if (items) setNoteTabs((tabs) => syncNoteTabTitles(tabs, items));
      });
    }, 300);
  }

  /** 当前这篇在外面可能变了：排队执行，前一次检查没完不开始下一次 */
  function queueExternalCheck(): void {
    externalCheckRef.current = externalCheckRef.current.then(checkCurrentNoteExternally).catch(() => {});
  }

  async function fetchIfExists(id: string): Promise<NoteDetail | null> {
    try {
      return await api.getNote(id);
    } catch (err) {
      if (api.isNotFound(err)) return null;
      throw err;
    }
  }

  async function checkCurrentNoteExternally(): Promise<void> {
    const id = noteIdRef.current;
    if (!id || selfDeletedRef.current.has(id)) return;
    // 自己的保存还在路上：等它落地，hashRef 更新后再比，免得把回声当成外部修改
    if (savePromiseRef.current) await savePromiseRef.current.catch(() => false);
    if (noteIdRef.current !== id) return;

    let detail: NoteDetail | null;
    try {
      detail = await fetchIfExists(id);
      if (!detail) {
        await new Promise((resolve) => window.setTimeout(resolve, DELETE_CONFIRM_MS));
        if (noteIdRef.current !== id) return;
        detail = await fetchIfExists(id);
      }
    } catch {
      return; // 读不到（网络等）就不动编辑器，下一次变化或重连会再查
    }
    if (noteIdRef.current !== id) return;

    const decision = decideExternalChange({
      found: detail !== null,
      diskHash: detail?.hash ?? "",
      localHash: hashRef.current,
      dirty: dirtyRef.current,
      inConflict: conflictRef.current,
    });
    if (decision === "ignore") {
      // 内容没变但可能被移动了：只更新路径
      if (detail && currentRef.current && detail.relPath !== currentRef.current.relPath) {
        setCurrent((prev) => (prev && prev.id === detail!.id ? { ...prev, relPath: detail!.relPath } : prev));
      }
      return;
    }
    if (decision === "reload" && detail) {
      applyExternalReload(detail);
      return;
    }
    if ((decision === "conflict" || decision === "refresh-conflict") && detail) {
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      conflictRef.current = true;
      setConflict({
        error: "这篇笔记在别处被改了，你的修改还没保存",
        currentHash: detail.hash,
        diskUpdated: detail.meta.updated,
      });
      setSaveStatus("conflict");
      return;
    }
    if (decision === "deleted") await salvageDeletedNote(id);
  }

  // 换了一篇：恢复这篇上次离开时的光标和滚动位置；没记过就从头开始
  const currentId = current?.id ?? null;
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!currentId || !ta) return;
    const saved = viewStateRef.current.get(currentId);
    const length = ta.value.length;
    if (saved) {
      ta.setSelectionRange(Math.min(saved.start, length), Math.min(saved.end, length));
      ta.scrollTop = saved.top;
    } else {
      ta.setSelectionRange(0, 0);
      ta.scrollTop = 0;
    }
  }, [currentId]);

  /** 没有未保存修改：载入磁盘版本，尽量保持光标和滚动位置 */
  function applyExternalReload(detail: NoteDetail): void {
    const ta = textareaRef.current;
    const keep = ta ? { start: ta.selectionStart, end: ta.selectionEnd, top: ta.scrollTop } : null;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    hashRef.current = detail.hash;
    dirtyRef.current = false;
    setCurrent(detail);
    setDraft({ title: detail.meta.title, body: detail.body });
    setNoteTabs((tabs) => renameNoteTab(tabs, detail.id, detail.meta.title));
    setSaveError(null);
    setSaveStatus("saved");
    void loadBacklinks(detail.id);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el || !keep) return;
      const max = el.value.length;
      el.setSelectionRange(Math.min(keep.start, max), Math.min(keep.end, max));
      el.scrollTop = keep.top;
    });
    showToast("已载入外部修改", "ok");
  }

  /** 外部删除了正打开的这篇：编辑器里的内容存进回收站，再关闭它 */
  async function salvageDeletedNote(id: string): Promise<void> {
    const note = currentRef.current;
    if (!note || note.id !== id) return;
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const title = draftRef.current.title || note.meta.title;
    try {
      await api.salvageToTrash({
        relPath: note.relPath,
        meta: { ...note.meta, title },
        body: draftRef.current.body,
      });
    } catch (err) {
      // 存不进回收站就不关：内容还在编辑器里，让用户自己复制
      dirtyRef.current = false;
      setSaveStatus("error");
      setSaveError(`这篇笔记已在外部删除，存进回收站失败：${api.errorMessage(err)}。请先复制内容。`);
      showToast("这篇笔记已在外部删除，存进回收站失败", "error");
      return;
    }
    if (noteIdRef.current !== id) return;
    dirtyRef.current = false;
    const result = closeNoteTab(noteTabsRef.current, id, id);
    setNoteTabs(result.tabs);
    clearEditor();
    if (result.nextActiveId) await openNote(result.nextActiveId);
    showToast(`「${title}」已在外部删除，编辑器里的内容已存进回收站`, "ok");
  }

  doSaveRef.current = doSave;

  function rememberOwnSave(id: string, hash: string): void {
    ownSavesRef.current = [...ownSavesRef.current, echoKey(id, hash)].slice(-20);
  }

  liveHandlersRef.current = {
    onChanges: (incoming) => {
      for (const listener of liveListenersRef.current) listener(incoming);
      // 保存还在路上：等它落地（记下自己存的 hash）再判断，免得机器慢时把自己的回声当成外部修改
      const pending = savePromiseRef.current;
      if (pending) {
        void pending.catch(() => false).then(() => liveHandlersRef.current?.onChanges(incoming));
        return;
      }
      // 回声：自己保存过的版本，或编辑器里正显示的这一版（恢复历史版本等自己的写入）
      const own = new Set(ownSavesRef.current);
      if (noteIdRef.current && hashRef.current) own.add(echoKey(noteIdRef.current, hashRef.current));
      const changes = dropOwnEchoes(incoming, own);
      if (changes.length === 0) return;
      scheduleLiveRefresh();
      setBookTick((n) => n + 1);
      if (touchesNote(changes, noteIdRef.current, currentRef.current?.relPath ?? null)) queueExternalCheck();
    },
    onResync: () => {
      for (const listener of liveListenersRef.current) listener(null);
      scheduleLiveRefresh();
      setBookTick((n) => n + 1);
      if (noteIdRef.current) queueExternalCheck();
    },
  };

  // —— 导出 PDF（export-001） ——
  async function exportCurrent(prefs: ExportPrefs): Promise<string | null> {
    const id = exportTarget?.id ?? noteIdRef.current;
    if (!id) return "没有打开的笔记";
    // 服务端从磁盘读：导出正在编辑的这篇时先把没保存的存掉，导出的才是最新内容
    if (id === noteIdRef.current && !(await doSave())) return "当前笔记还没保存成功，先处理冲突或错误再导出";
    const request = { id, ...prefs };
    try {
      const { blob, fileName } = await api.exportPdf(request);
      downloadBlob(blob, fileName);
      showToast(`已导出：${fileName}`, "ok");
      return null;
    } catch (err) {
      if (!api.isNoBrowser(err)) return api.errorMessage(err);
    }
    // 电脑上没找到 Edge / Chrome：同样的版式交给浏览器的打印对话框
    try {
      printHtml(await api.exportHtml(request));
      showToast("没找到 Edge 或 Chrome，已打开打印对话框：目标选「另存为 PDF」", "ok");
      return null;
    } catch (err) {
      return api.errorMessage(err);
    }
  }

  // —— 历史版本 ——
  function openHistory(): void {
    if (screen !== "notes" || !noteIdRef.current) return;
    // 打开前先把手上的改动落盘，列表才包含这次保存拍下的那一份
    void doSave().finally(() => setHistoryOpen(true));
  }

  async function restoreFromHistory(versionId: string, label: string): Promise<boolean> {
    const id = noteIdRef.current;
    if (!id) return false;
    if (!(await doSave())) {
      showToast("当前笔记还没保存成功，先处理冲突再恢复", "error");
      return false;
    }
    try {
      await api.restoreHistoryVersion(id, versionId, hashRef.current);
    } catch (err) {
      const info = api.conflictInfo(err);
      showToast(
        info ? "文件刚被外部改过，先关掉面板确认最新内容再恢复" : `恢复失败：${api.errorMessage(err)}`,
        "error",
      );
      return false;
    }
    aiUndoRef.current = null;
    setAiUndoAvailable(false);
    await resolveReload(`已恢复到 ${label} 的版本；恢复前的内容在历史版本里`);
    void Promise.all([loadList(filter), refreshSidebar()]);
    return true;
  }

  // —— 捕获 / 回收站 / 重建索引 ——
  async function handleCaptured(result: CaptureResult): Promise<void> {
    await Promise.all([loadList(filter), refreshSidebar()]);
    showToast(`已收进 inbox：${result.title || "新想法"}`, "ok");
  }

  async function handleRestored(relPath: string): Promise<void> {
    await Promise.all([loadList(filter), refreshSidebar()]);
    showToast(`已恢复：${relPath}`, "ok");
  }

  /**
   * 备份面板恢复单篇之后：刷新列表；如果恢复的正是编辑器里这篇，重载它，
   * 否则编辑器里还握着恢复前的 hash，下一次自动保存会撞出一个莫名其妙的 409。
   */
  async function handleBackupRestored(relPath: string): Promise<void> {
    await Promise.all([loadList(filter), refreshSidebar()]);
    void refreshBackupStatus();
    if (current && current.relPath === relPath) {
      void resolveReload();
      return;
    }
    showToast(`已从备份恢复：${relPath}`, "ok");
  }

  async function reindexNow(): Promise<void> {
    setReindexing(true);
    try {
      const res = await api.reindex();
      await Promise.all([loadList(filter), refreshSidebar()]);
      const failed = res.failed ?? 0;
      showToast(
        failed > 0
          ? `索引重建完成：${res.indexed} 条，但有 ${failed} 篇读不了（文件被占用或编码异常）`
          : `索引重建完成：${res.indexed} 条`,
        failed > 0 ? "error" : "ok",
      );
    } catch (err) {
      showToast(`重建索引失败：${api.errorMessage(err)}`, "error");
    } finally {
      setReindexing(false);
    }
  }

  // —— 编辑器选区 / AI 插入 ——
  function getSelection(): string {
    const textarea = textareaRef.current;
    if (!textarea) return "";
    const body = draftRef.current.body;
    return body.slice(textarea.selectionStart ?? 0, textarea.selectionEnd ?? 0);
  }

  function insertAiText(text: string, where: "cursor" | "end" | "replace"): void {
    const body = draftRef.current.body;
    const textarea = textareaRef.current;
    const start = textarea ? (textarea.selectionStart ?? body.length) : body.length;
    const end = textarea ? (textarea.selectionEnd ?? body.length) : body.length;

    let insertAt = start;
    let removeTo = end;
    let payload = text;
    if (where === "end") {
      insertAt = body.length;
      removeTo = body.length;
      payload = `${body && !body.endsWith("\n") ? "\n\n" : ""}${text}\n`;
    } else if (where === "cursor") {
      removeTo = start;
    }

    checkpointRef.current = "ai";
    const caret = insertAt + payload.length;
    setBodyFromAi({ from: insertAt, to: removeTo, insert: payload, selStart: caret, selEnd: caret }, false);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
    setSelectionLength(0);
    showToast("已插入 AI 建议，Ctrl+Z 可撤回", "ok");
  }

  // —— 快捷键 ——
  const keyContext = useRef({
    modalOpen: false,
    openPalette: () => undefined as void,
    openCapture: () => undefined as void,
    createNote: () => undefined as void,
    saveNow: () => undefined as void,
    focusAi: () => undefined as void,
    togglePreview: () => undefined as void,
    openHistory: () => undefined as void,
    toggleSidebar: () => undefined as void,
    dialogOpen: false,
    openReview: () => undefined as void,
  });
  keyContext.current = {
    modalOpen:
      paletteOpen || captureOpen || previewFull || exportOpen || backupOpen || historyOpen || !!templatesPanel || !!arrange || !!helpOpen || screen === "ai",
    // 收左栏只在真的有弹窗时不响应（AI 对话页也能收）
    dialogOpen: paletteOpen || captureOpen || previewFull || exportOpen || backupOpen || historyOpen || !!templatesPanel || !!arrange || !!helpOpen,
    toggleSidebar,
    openReview: () => openCards(true),
    openPalette: () => setPaletteOpen(true),
    openCapture: () => setCaptureOpen(true),
    createNote: () => void openCompose(),
    saveNow: () => void doSave(),
    focusAi: () => {
      setRailOpen(true);
      setAiFocusSignal((value) => value + 1);
    },
    togglePreview: () => {
      if (screen !== "notes" || !current) return;
      setPreviewFull((value) => !value);
    },
    openHistory: () => {
      if (!current) return;
      openHistory();
    },
  };

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const action = resolveKey(event);
      if (!action) return;
      const context = keyContext.current;
      if (action === "sidebar") {
        if (context.dialogOpen || document.querySelector('[aria-modal="true"]')) return;
        event.preventDefault();
        context.toggleSidebar();
        return;
      }
      if (context.modalOpen) return;
      event.preventDefault();
      switch (action) {
        case "search":
          context.openPalette();
          break;
        case "new":
          context.createNote();
          break;
        case "save":
          context.saveNow();
          break;
        case "ai":
          context.focusAi();
          break;
        case "capture":
          context.openCapture();
          break;
        case "preview":
          context.togglePreview();
          break;
        case "history":
          context.openHistory();
          break;
        case "review":
          context.openReview();
          break;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!navOpen) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") setNavOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  // 自动保存间隔变长后（perf-001），切走窗口或标签页时立刻把没存的存掉
  useEffect(() => {
    function flush(): void {
      if (dirtyRef.current && !conflictRef.current) void doSaveRef.current();
    }
    function onVisibility(): void {
      if (document.visibilityState === "hidden") flush();
    }
    window.addEventListener("blur", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // —— 按 ? 打开速查表（help-001）：不在输入框里、没开着别的弹窗时 ——
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)));
      if (!isHelpKey(event, typing) || keyContext.current.dialogOpen) return;
      event.preventDefault();
      setHelpOpen("cheat");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // —— 拖 .md 进窗口导入（import-001）：窗口任意处都能松手；指针下是项目就预选它 ——
  const dropCtxRef = useRef({ filter, bookGroup: screen === "book" ? bookGroup : null });
  dropCtxRef.current = { filter, bookGroup: screen === "book" ? bookGroup : null };
  const notifyRef = useRef(showToast);
  notifyRef.current = showToast;
  useEffect(() => {
    const groupUnder = (target: EventTarget | null): string | null =>
      (target instanceof Element ? target.closest<HTMLElement>("[data-drop-group]")?.dataset.dropGroup : undefined) ?? null;
    /** 拖着图片停在正文框上：交给正文框插图 */
    const imageOnTextarea = (event: DragEvent): boolean =>
      event.target instanceof Element &&
      event.target.closest("textarea") !== null &&
      hasImageItem(Array.from(event.dataTransfer?.items ?? []));
    function onDragOver(event: DragEvent): void {
      if (!event.dataTransfer || !isFileDrag(Array.from(event.dataTransfer.types))) return;
      if (imageOnTextarea(event)) {
        setDropHint(null);
        return;
      }
      // 不拦下的话浏览器会直接打开这个文件，把应用页面换掉
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      const group = groupUnder(event.target);
      setDropHint((current) => (current && current.group === group ? current : { group }));
    }
    function onDragLeave(event: DragEvent): void {
      // 离开整个窗口时 relatedTarget 是 null
      if (event.relatedTarget === null) setDropHint(null);
    }
    async function onDrop(event: DragEvent): Promise<void> {
      setDropHint(null);
      if (event.defaultPrevented || !event.dataTransfer || !isFileDrag(Array.from(event.dataTransfer.types))) return;
      event.preventDefault();
      const pick = pickMarkdown(Array.from(event.dataTransfer.files));
      if (pick.rejected) {
        notifyRef.current(pick.rejected, "error");
        return;
      }
      if (!pick.md) return;
      if (pick.md.size > 2 * 1024 * 1024) {
        notifyRef.current(`《${pick.md.name}》超过 2MB，不能导入`, "error");
        return;
      }
      const dropGroup = groupUnder(event.target);
      let content: string;
      try {
        content = await pick.md.text();
      } catch {
        notifyRef.current(`读不了《${pick.md.name}》`, "error");
        return;
      }
      if (content.includes("\uFFFD")) {
        notifyRef.current(`《${pick.md.name}》不是 UTF-8 编码（读出来有乱码），先另存为 UTF-8 再导入`, "error");
        return;
      }
      setImporting({
        fileName: pick.md.name,
        content,
        skipped: pick.skipped,
        initialGroup: defaultImportGroup({ dropGroup, ...dropCtxRef.current }),
      });
    }
    const drop = (event: DragEvent) => void onDrop(event);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", drop);
    };
  }, []);

  useEffect(() => {
    function onBeforeUnload(event: BeforeUnloadEvent): void {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // —— 阅览模式的上一篇 / 下一篇：按中间列表当前的顺序 ——
  const readingIds = neighbors(
    notes.map((note) => note.id),
    current?.id ?? null,
  );
  const titleOf = (id: string | null) => {
    const found = id ? notes.find((note) => note.id === id) : undefined;
    return found ? { id: found.id, title: found.title || "无标题" } : null;
  };
  const readingNeighbors = { prev: titleOf(readingIds.prev), next: titleOf(readingIds.next) };
  /** 分屏右栏那篇的上一篇 / 下一篇（同样按中间列表的顺序） */
  const readingNeighborsOf = (id: string) => {
    const around = neighbors(
      notes.map((note) => note.id),
      id,
    );
    return { prev: titleOf(around.prev), next: titleOf(around.next) };
  };
  /**
   * 双链标题 → 笔记 id，找不到不新建：先查已经载入的列表（和 openTitle 一样），
   * 没有（中间列表正筛着别的）再按标题搜一次服务端，只认标题完全一样的。
   */
  const resolveTitle = async (wanted: string): Promise<string | null> => {
    const local = (
      timeline.find((item) => item.title === wanted) ??
      notes.find((item) => item.title === wanted) ??
      timeline.find((item) => item.aliases?.includes(wanted))
    )?.id;
    if (local) return local;
    try {
      const found = await api.searchNotes(wanted, { limit: 20 });
      return found.items.find((item) => item.title === wanted)?.id ?? null;
    } catch {
      return null;
    }
  };

  // —— 渲染 ——
  const railVisible = railOpen && screen === "notes" && current !== null;
  const aiVisible = isScreenVisible(screen, "ai");
  // 时间流按创建时间排序；「最近更新」要按 updated 重新排一次
  const recent = [...timeline].sort((x, y) => (x.updated < y.updated ? 1 : x.updated > y.updated ? -1 : 0)).slice(0, 6);
  const ideaCount = timeline.filter((item) => item.type === "idea").length;
  const hour = new Date().getHours();
  const greeting = hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
  const todayLabel = new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const mobileTitle =
    screen === "ai"
      ? "AI 对话"
      : screen === "trash"
        ? "回收站"
        : screen === "cards"
          ? "知识简卡"
        : screen === "book"
          ? `连读 · ${bookGroup ?? ""}`
        : screen === "compose"
          ? "新建笔记"
          : current
            ? draft.title || current.meta.title || "未命名"
            : "Study Notes";

  return (
    <div className={`app${railVisible ? " app--rail" : ""}${sidebarCollapsed ? " app--collapsed" : ""}`}>
      {sidebarCollapsed ? (
        <nav className="sidebar-strip" aria-label="左栏（已收起）">
          <button type="button" className="icon-btn" onClick={toggleSidebar} title="展开左栏（Ctrl+\）" aria-label="展开左栏">
            <Icon name="panelLeft" size={17} />
          </button>
          <button type="button" className="icon-btn" onClick={() => setPaletteOpen(true)} title="搜索（Ctrl+K）" aria-label="搜索">
            <Icon name="search" size={17} />
          </button>
          <button type="button" className="icon-btn" onClick={() => void openCompose()} title="新建笔记（Ctrl+N）" aria-label="新建笔记">
            <Icon name="plus" size={17} />
          </button>
          <button type="button" className="icon-btn" onClick={() => setCaptureOpen(true)} title="快速捕获（Ctrl+Shift+Space）" aria-label="快速捕获">
            <Icon name="zap" size={17} />
          </button>
        </nav>
      ) : null}
      <Sidebar
        filter={filter}
        notes={notes}
        notesTotal={notesTotal}
        loadingMore={loadingMore}
        onLoadMore={() => void loadMoreNotes()}
        tags={tags}
        timeline={timeline}
        loading={listsLoading}
        error={listsError}
        activeNoteId={current?.id ?? null}
        trashActive={screen === "trash"}
        cardsActive={screen === "cards"}
        bookGroup={screen === "book" ? bookGroup : null}
        dropTarget={dropHint?.group ?? null}
        onOpenBook={(group) => openBook(group)}
        reviewTodo={reviewTodo}
        onOpenCards={() => openCards(false)}
        reindexing={reindexing}
        groups={groups}
        ungroupedCount={ungroupedCount}
        backupStatus={backupStatus}
        onFilter={fromNav((next: Filter) => {
          setScreen("notes");
          setFilter(next);
        })}
        onOpenNote={fromNav((id: string) => void openNote(id))}
        onOpenTrash={fromNav(() => {
          void doSave();
          setScreen("trash");
          setBacklinks(null);
        })}
        onOpenSearch={fromNav(() => setPaletteOpen(true))}
        onOpenCapture={fromNav(() => setCaptureOpen(true))}
        onNewNote={fromNav(() => void openCompose())}
        onReindex={() => void reindexNow()}
        onReload={() => {
          void loadList(filter);
          void refreshSidebar();
        }}
        onOpenBackup={fromNav(() => setBackupOpen(true))}
        onOpenTemplates={fromNav(() => setTemplatesPanel({ focusGroup: null }))}
        onOpenHelp={fromNav(() => setHelpOpen("cheat"))}
        onGroupTemplate={(group) => setTemplatesPanel({ focusGroup: group })}
        groupDefaults={templates?.groupDefaults ?? {}}
        onOpenAi={fromNav(() => {
          setAiMounted(true);
          setScreen("ai");
          setRailOpen(false);
        })}
        aiActive={screen === "ai"}
        onCreateGroup={(name) => void handleCreateGroup(name)}
        onRenameGroup={(from, to) => void handleRenameGroup(from, to)}
        onDeleteGroup={(name) => void handleDeleteGroup(name)}
        open={navOpen}
        onClose={() => setNavOpen(false)}
        themePref={themePref}
        onCycleTheme={cycleTheme}
        onCollapse={toggleSidebar}
      />

      {navOpen ? (
        <button type="button" className="nav-backdrop" aria-label="关闭导航" onClick={() => setNavOpen(false)} />
      ) : null}

      <main className="main" aria-label="编辑区">
        <div className="mobilebar">
          <button type="button" className="icon-btn" onClick={() => setNavOpen(true)} aria-label="打开导航">
            <Icon name="menu" size={18} />
          </button>
          <span className="mobilebar__title">{mobileTitle}</span>
          <button type="button" className="icon-btn" onClick={() => setPaletteOpen(true)} aria-label="搜索">
            <Icon name="search" size={17} />
          </button>
          <button type="button" className="icon-btn" onClick={() => void openCompose()} aria-label="新建笔记">
            <Icon name="plus" size={18} />
          </button>
        </div>
        <NoteTabs
          tabs={noteTabs}
          activeId={screen === "notes" ? current?.id ?? null : null}
          onActivate={(id) => void openNote(id)}
          onClose={(id) => void closeTab(id)}
        />
        {aiMounted ? (
          <div className="screen-host" hidden={!aiVisible} aria-hidden={!aiVisible || undefined}>
            <AiChatPage
              request={aiRequest}
              onNotesChanged={() => {
                void loadList(filter);
                void refreshSidebar();
              }}
            />
          </div>
        ) : null}
        <div className="screen-host" hidden={aiVisible} aria-hidden={aiVisible || undefined}>
          {screen === "compose" ? (
            <ComposeView
              busy={composeBusy}
              error={composeError}
              groups={groups.map((group) => group.name)}
              initialGroup={composeGroupRef.current}
              templates={templates}
              onManageTemplates={() => setTemplatesPanel({ focusGroup: null })}
              onNotify={showToast}
              onCancel={cancelCompose}
              onCreate={(input) => void createFromCompose(input)}
            />
          ) : screen === "cards" ? (
            <CardsView
              groups={groups.map((g) => g.name)}
              tags={tags}
              intent={cardsIntent}
              onOpenNote={(id) => {
                setScreen("notes");
                void openNote(id);
              }}
              onOpenWikilink={(title) => {
                setScreen("notes");
                void openTitle(title);
              }}
              onChanged={() => setReviewTick((n) => n + 1)}
            />
          ) : screen === "book" && bookGroup ? (
            <BookView
              group={bookGroup}
              tick={bookTick}
              knownTitles={knownTitles}
              onOpenNote={(id) => {
                setScreen("notes");
                void openNote(id);
              }}
              onOpenTitle={(title) => {
                setScreen("notes");
                void openTitle(title);
              }}
              onFilterTag={(tag) => {
                setScreen("notes");
                setFilter({ kind: "tag", tag });
              }}
              onChanged={() => {
                void refreshSidebar();
                void loadList(filter);
              }}
              onToast={showToast}
              templates={templates}
            />
          ) : screen === "trash" ? (
            <TrashView onBack={() => setScreen("notes")} onRestored={(relPath) => void handleRestored(relPath)} />
          ) : loadingNote && !current ? (
            <div className="pane-state">
              <p>正在读取笔记…</p>
            </div>
          ) : noteError ? (
            <div className="pane-state pane-state--error" role="alert">
              <p>打开笔记失败：{noteError}</p>
              <button
                type="button"
                className="btn btn--small"
                onClick={() => {
                  setNoteError(null);
                  setScreen("notes");
                }}
              >
                返回列表
              </button>
            </div>
          ) : current ? (
            <EditorPane
              note={current}
              onNotify={showToast}
              knownTitles={knownTitles}
              title={draft.title}
              body={draft.body}
              tags={current.tags}
              groups={groups.map((group) => group.name)}
              templateNames={templates ? templates.templates.map((item) => item.name) : null}
              onMoveToGroup={(group) => handleMoveToGroup(group)}
              status={saveStatus}
              saveError={saveError}
              conflict={conflict}
              textareaRef={textareaRef}
              railOpen={railOpen}
              onChangeTitle={(value) => applyDraftPatch({ title: value })}
              onChangeBody={(value) => applyDraftPatch({ body: value })}
              onSaveNow={() => void doSave()}
              onRetrySave={() => void doSave()}
              onDelete={() => void deleteCurrent()}
              onToggleRail={() => setRailOpen((value) => !value)}
              onResolveOverwrite={() => void resolveOverwrite()}
              onResolveReload={() => void resolveReload()}
              onOpenWikilink={(target) => void openTitle(target)}
              onFilterTag={(tag) => {
                setScreen("notes");
                setFilter({ kind: "tag", tag });
              }}
              onSelectionChange={setSelectionLength}
              onLargePaste={handleLargePaste}
              onGoHome={() => void goHome()}
              onOpenPreviewFull={() => setPreviewFull(true)}
              onExport={() => setExportOpen(true)}
              aiUndoAvailable={aiUndoAvailable}
              onUndoAiReplace={undoReplace}
              viewMode={viewMode}
              onViewMode={changeViewMode}
              onOpenHistory={openHistory}
            />
          ) : (
            <section className="welcome">
              <div className="welcome__inner">
                <p className="welcome__kicker">
                  <span className="welcome__kicker-dot">
                    <Icon name="check" size={11} strokeWidth={2.6} />
                  </span>
                  Markdown 是唯一真源 · 数据只在本机
                </p>
                <p className="welcome__greet">
                  {greeting}，今天是{todayLabel}
                </p>
                <h1>
                  记下来，<em>再说整理。</em>
                </h1>
                <p className="welcome__lede">
                  左栏是笔记、分组与标签，中间写，右边是双链和 AI。所有内容都保存在 <code>data/notes</code> 里的
                  .md 文件中，随时能用别的编辑器打开。
                </p>

                <div className="welcome__stats" aria-busy={!statsReady}>
                  <button type="button" className="stat-card" onClick={() => setFilter({ kind: "all" })}>
                    <span className="stat-card__label">
                      <Icon name="notes" size={14} />
                      全部笔记
                    </span>
                    <span className="stat-card__value">{statsReady ? timeline.length : "—"}</span>
                  </button>
                  <button
                    type="button"
                    className="stat-card"
                    style={{ ["--stat-tone" as string]: "var(--warn)" }}
                    onClick={() => setFilter({ kind: "inbox" })}
                  >
                    <span className="stat-card__label">
                      <Icon name="lightbulb" size={14} />
                      收件箱想法
                    </span>
                    <span className="stat-card__value">{statsReady ? ideaCount : "—"}</span>
                  </button>
                  <button
                    type="button"
                    className="stat-card"
                    style={{ ["--stat-tone" as string]: "var(--ok)" }}
                    onClick={() => openCards(Boolean(reviewTodo))}
                    title="知识简卡：今天要复习和新学的张数（Ctrl+Shift+R 开始复习）"
                  >
                    <span className="stat-card__label">
                      <Icon name="zap" size={14} />
                      今日复习
                    </span>
                    <span className="stat-card__value">{statsReady && reviewTodo !== null ? reviewTodo : "—"}</span>
                  </button>
                  <div
                    className="stat-card"
                    style={{ ["--stat-tone" as string]: "var(--accent)" }}
                  >
                    <span className="stat-card__label">
                      <Icon name="folder" size={14} />
                      分组
                    </span>
                    <span className="stat-card__value">{statsReady ? groups.length : "—"}</span>
                  </div>
                </div>

                <div className="welcome__actions">
                  <button type="button" className="action-card action-card--primary" onClick={() => void openCompose()}>
                    <span className="action-card__icon">
                      <Icon name="plus" size={18} strokeWidth={2.2} />
                    </span>
                    <span className="action-card__title">新建笔记</span>
                    <span className="action-card__desc">从一个标题开始，Markdown 实时预览</span>
                    <kbd>Ctrl N</kbd>
                  </button>
                  <button
                    type="button"
                    className="action-card action-card--capture"
                    onClick={() => setCaptureOpen(true)}
                  >
                    <span className="action-card__icon">
                      <Icon name="zap" size={18} />
                    </span>
                    <span className="action-card__title">快速捕获</span>
                    <span className="action-card__desc">一闪而过的想法先丢进收件箱</span>
                    <kbd>Ctrl ⇧ Space</kbd>
                  </button>
                  <button type="button" className="action-card" onClick={() => setPaletteOpen(true)}>
                    <span className="action-card__icon">
                      <Icon name="search" size={18} />
                    </span>
                    <span className="action-card__title">全文搜索</span>
                    <span className="action-card__desc">标题、正文、标签一起搜</span>
                    <kbd>Ctrl K</kbd>
                  </button>
                </div>

                {!statsReady ? null : recent.length > 0 ? (
                  <div className="welcome__recent">
                    <h2>
                      最近更新
                      <span>{filterLabel(filter)}</span>
                    </h2>
                    <ul>
                      {recent.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="welcome__recentitem"
                            onClick={() => void openNote(item.id)}
                          >
                            <span className="welcome__recenthead">
                              <Icon name={item.type === "idea" ? "lightbulb" : "notes"} size={15} />
                              <span className="welcome__recenttitle">{item.title || "未命名"}</span>
                            </span>
                            <span className="welcome__recentmeta">
                              {item.type === "idea" ? <span className="badge badge--idea">idea</span> : null}
                              <Icon name="clock" size={11} />
                              {relativeTime(item.updated)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="welcome__empty">
                    <Icon name="lightbulb" size={18} />
                    还没有笔记。新建一条，或者按 Ctrl+Shift+Space 先把想法收进收件箱。
                  </p>
                )}

                {listsError ? (
                  <p className="welcome__error" role="alert">
                    加载失败：{listsError}
                  </p>
                ) : null}
              </div>
            </section>
          )}
        </div>
      </main>

      {railVisible ? (
        <>
          <button
            type="button"
            className="rail-backdrop"
            aria-label="关闭关联面板"
            onClick={() => setRailOpen(false)}
          />
          <RightRail
            backlinks={backlinks}
            loading={backlinksLoading}
            error={backlinksError}
            onReload={() => {
              if (current) void loadBacklinks(current.id);
            }}
            onOpenNote={(id) => void openNote(id)}
            onOpenTitle={(title) => void openTitle(title)}
            onClose={() => setRailOpen(false)}
            cards={{
              noteId: current?.id ?? null,
              version: currentCardSig,
              onReview: () => current && openCards(true, { id: current.id, title: draft.title || current.meta.title }),
              onOpenWall: () => current && openCards(false, { id: current.id, title: draft.title || current.meta.title }),
            }}
            ai={{
              noteId: current?.id ?? null,
              noteTitle: draft.title,
              noteBody: draft.body,
              selectionLength,
              getSelection,
              onInsert: insertAiText,
              onReplaceAll: replaceWholeBody,
              onArrange: () => void openArrange(),
              onRecipe: (id) => void runRecipe(id),
              focusSignal: aiFocusSignal,
              beforeRun: async () => {
                await doSave();
              },
            }}
          />
        </>
      ) : null}

      <SearchPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onOpenNote={(id) => void openNote(id)}
        commands={[
          {
            id: "templates",
            label: "笔记模板：管理模板、设子项目默认模板",
            keywords: ["模板", "笔记模板", "template", "templates"],
            run: () => setTemplatesPanel({ focusGroup: null }),
          },
          {
            id: "help",
            label: "帮助：快捷键速查和使用手册",
            keywords: ["帮助", "快捷键", "速查", "手册", "使用手册", "help", "?"],
            run: () => setHelpOpen("cheat"),
          },
        ]}
      />

      {previewFull && current ? (
        <ReadingMode
          noteId={current.id}
          notePath={current.relPath}
          knownTitles={knownTitles}
          title={draft.title || current.meta.title}
          body={draft.body}
          meta={{ updated: current.meta.updated, group: current.meta.group ?? null, tags: current.meta.tags }}
          prev={readingNeighbors.prev}
          next={readingNeighbors.next}
          onNavigate={(id) => void openNote(id)}
          onExport={(id, exportTitle) => {
            setExportTarget(id === current.id ? null : { id, title: exportTitle });
            setExportOpen(true);
          }}
          paused={exportOpen}
          onExit={() => setPreviewFull(false)}
          listIds={notes.map((note) => note.id)}
          neighborsOf={readingNeighborsOf}
          resolveTitle={resolveTitle}
          loadNote={api.getNote}
          subscribeChanges={subscribeChanges}
          onOpenInEditor={(id) => {
            setPreviewFull(false);
            void openNote(id);
          }}
          onNotify={showToast}
          onOpenWikilink={(target) => void openTitle(target)}
          onFilterTag={(tag) => {
            setPreviewFull(false);
            setFilter({ kind: "tag", tag });
          }}
        />
      ) : null}

      {current ? (
        <ExportDialog
          open={exportOpen}
          title={exportTarget?.title ?? (draft.title || current.meta.title)}
          onClose={() => {
            setExportOpen(false);
            setExportTarget(null);
          }}
          onExport={exportCurrent}
        />
      ) : null}

      {current ? (
        <HistoryPanel
          open={historyOpen && screen === "notes"}
          noteId={current.id}
          noteTitle={draft.title || current.meta.title}
          currentBody={draft.body}
          onClose={() => setHistoryOpen(false)}
          onRestore={restoreFromHistory}
        />
      ) : null}

      <CaptureModal
        open={captureOpen}
        onClose={() => setCaptureOpen(false)}
        onCaptured={(result) => void handleCaptured(result)}
      />

      {dropHint ? (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay__card">
            <Icon name="download" size={18} />
            {dropHint.group ? `松开导入到「${dropHint.group}」` : "松开导入为新笔记"}
            <span className="drop-overlay__sub">只认 .md 文件，一次一个</span>
          </div>
        </div>
      ) : null}

      {helpOpen ? (
        <HelpPanel
          initialTab={helpOpen}
          onClose={() => setHelpOpen(null)}
          onNotify={showToast}
          beforeChange={() => doSave()}
          onInstalled={(group, trashedIds) => {
            setHelpOpen(null);
            forgetTrashed(trashedIds);
            void Promise.all([refreshSidebar(), loadList(filter)]).then(() => openBook(group));
          }}
          onRemoved={(trashedIds) => {
            forgetTrashed(trashedIds);
            if (screen === "book" && bookGroup?.toLowerCase() === MANUAL_GROUP.toLowerCase()) setScreen("notes");
            void Promise.all([refreshSidebar(), loadList(filter)]);
          }}
        />
      ) : null}

      {importing ? (
        <ImportDialog
          fileName={importing.fileName}
          content={importing.content}
          skipped={importing.skipped}
          groups={groups.map((group) => group.name)}
          initialGroup={importing.initialGroup}
          onImport={importDropped}
          onClose={() => setImporting(null)}
        />
      ) : null}

      {arrange && current ? (
        <ArrangeDialog
          noteTitle={draft.title || current.meta.title}
          templates={templates?.templates ?? []}
          initialTemplate={arrange.initialTemplate}
          currentBody={arrange.body}
          run={(template, signal, mode) => api.arrangeNote(current.id, template, hashRef.current || null, signal, mode)}
          onApply={applyArrange}
          onClose={() => setArrange(null)}
        />
      ) : null}

      {arrangeHint && current && screen === "notes" && !arrange ? (
        <ArrangeHint
          template={arrangeHint.template}
          templateNames={templates?.templates.map((item) => item.name) ?? []}
          onArrange={(template) => void openArrange(template)}
          onDismiss={dismissArrangeHint}
        />
      ) : null}

      {/* 只在打开时挂载：每次打开都从磁盘重读，不会先闪一下上次的内容 */}
      {templatesPanel ? (
        <TemplatesPanel
          open
          focusGroup={templatesPanel.focusGroup}
          groups={groups.map((group) => group.name)}
          onClose={() => setTemplatesPanel(null)}
          onChanged={setTemplates}
          onNotify={showToast}
        />
      ) : null}

      <BackupPanel
        open={backupOpen}
        onClose={() => {
          setBackupOpen(false);
          // 面板里可能刚备份过或改过设置，关掉时把侧栏那行字对齐一次
          void refreshBackupStatus();
        }}
        localPaths={timeline.map((item) => item.relPath)}
        openNote={
          current
            ? {
                relPath: current.relPath,
                hash: current.hash,
                dirty: saveStatus !== "saved" && saveStatus !== "idle",
              }
            : null
        }
        onRestored={(relPath) => void handleBackupRestored(relPath)}
      />

      {appUpdated ? (
        <div className="update-bar" role="status">
          <span>笔记应用已更新到新版本，刷新页面就能用上。</span>
          <button
            type="button"
            className="btn btn--small btn--primary"
            onClick={() => {
              // 先把手上的改动存好再刷新
              void doSave().finally(() => window.location.reload());
            }}
          >
            刷新页面
          </button>
          <button type="button" className="icon-btn" onClick={() => setAppUpdated(false)} aria-label="稍后再说">
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}

      {toast ? (
        <div className={`toast toast--${toast.kind}`} role="status" key={toast.id}>
          <span className="toast__icon" aria-hidden="true">
            <Icon name={toast.kind === "error" ? "x" : toast.kind === "ok" ? "check" : "sparkles"} size={12} strokeWidth={2.4} />
          </span>
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
