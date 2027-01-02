import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as api from "../api.ts";
import type { BacklinksResult, ConflictInfo, NoteDetail, NoteSummary, TimelineItem } from "../api.ts";
import type { SaveStatus } from "../components/EditorPane.tsx";
import { closeNoteTab, renameNoteTab, upsertNoteTab, type NoteTab } from "../lib/note-tabs.ts";
import { autosaveDelay, echoKey, patchTimeline, refreshAfterSave } from "../lib/save-plan.ts";
import type { Screen } from "./types.ts";
import type { ToastKind } from "./use-toast.ts";

/**
 * refactor-001：编辑器（原来在 App.tsx 里）——当前笔记、草稿、自动保存、保存状态与冲突、标签页、反向链接，
 * 打开 / 关闭 / 回首页。代码原样搬过来，碰到编辑器以外的状态（切页面、左栏列表、AI 撤销、规整、历史面板……）
 * 都走 deps 里的回调；deps 每次渲染传最新的，闭包语义和搬之前一样。
 */
export type EditorDeps = {
  screen: Screen;
  setScreen: (screen: Screen) => void;
  showToast: (text: string, kind?: ToastKind) => void;
  setNotes: (update: (prev: NoteSummary[]) => NoteSummary[]) => void;
  setTimeline: (update: (prev: TimelineItem[]) => TimelineItem[]) => void;
  refreshSidebar: () => Promise<TimelineItem[] | null>;
  /** 换篇 / 清空编辑器时收起编辑器以外的东西；closePreview：清空时连全屏预览一起关 */
  resetNoteUi: (closePreview: boolean) => void;
};

export function useEditor(deps: EditorDeps) {
  // —— 当前笔记与草稿 ——
  const [current, setCurrent] = useState<NoteDetail | null>(null);
  const [noteTabs, setNoteTabs] = useState<NoteTab[]>([]);
  const [draft, setDraft] = useState<{ title: string; body: string }>({ title: "", body: "" });
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);


  const [backlinks, setBacklinks] = useState<BacklinksResult | null>(null);
  const [backlinksLoading, setBacklinksLoading] = useState(false);
  const [backlinksError, setBacklinksError] = useState<string | null>(null);
  const [selectionLength, setSelectionLength] = useState(0);

  /** 下次保存顺带写进文件头的模板名（规整后补 template:） */
  const pendingTemplateRef = useRef<string | null | undefined>(undefined);

  /** 每篇笔记离开时的光标、选区、滚动位置（editor-005，只在本次打开期间记） */
  const viewStateRef = useRef(new Map<string, { start: number; end: number; top: number }>());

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

  const currentRef = useRef<NoteDetail | null>(null);
  const noteTabsRef = useRef<NoteTab[]>([]);

  /** 上次保存之后第一次改动的时间，用来算「连续输入最多 30 秒存一次」 */
  const firstDirtyAtRef = useRef<number | null>(null);

  const navigateSeq = useRef(0);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    currentRef.current = current;
  }, [current]);
  useEffect(() => {
    noteTabsRef.current = noteTabs;
  }, [noteTabs]);

  useEffect(() => {
    conflictRef.current = conflict !== null;
  }, [conflict]);

  useEffect(() => {
    document.title = current ? `${draft.title || current.meta.title} · Study Notes` : "Study Notes";
  }, [current, draft.title]);

  useEffect(() => {
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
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
          deps.setNotes((prev) =>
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
          deps.setTimeline((items) =>
            patchTimeline(items, {
              id: saved.id,
              title: saved.meta.title,
              updated: saved.meta.updated,
              relPath: saved.relPath,
            }),
          );
          const refresh = refreshAfterSave(saved.changes);
          if (refresh.sidebar) void deps.refreshSidebar();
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
    pendingTemplateRef.current = undefined;
    // AI 撤销、规整预览、全屏预览、历史面板不归编辑器管：交给 App 收起
    deps.resetNoteUi(true);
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
      deps.setScreen("notes");
      return;
    }
    // 保存没成功（冲突/出错）就不切换：否则当前草稿会被覆盖，改动既没落盘也没提示
    if (!(await doSave())) {
      deps.showToast("当前笔记还没保存成功，先处理冲突再切换", "error");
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
      pendingTemplateRef.current = undefined;
      deps.resetNoteUi(false);
      setCurrent(detail);
      setDraft({ title: detail.meta.title, body: detail.body });
      setNoteTabs((tabs) => upsertNoteTab(tabs, { id: detail.id, title: detail.meta.title }));
      setSaveStatus("saved");
      setSaveError(null);
      setConflict(null);
      deps.setScreen("notes");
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
      deps.showToast("当前笔记还没保存成功，先处理冲突再离开", "error");
      return;
    }
    clearEditor();
    deps.setScreen("notes");
  }

  async function closeTab(id: string): Promise<void> {
    const currentId = noteIdRef.current;
    const visibleActiveId = deps.screen === "notes" ? currentId : null;
    if (currentId === id && !(await doSave())) {
      deps.showToast("当前笔记还没保存成功，先处理冲突再关闭", "error");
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
      deps.setScreen("notes");
    }
  }


  async function refreshCurrentNote(): Promise<void> {
    const id = noteIdRef.current;
    if (!id) return;
    try {
      const detail = await api.getNote(id);
      if (noteIdRef.current !== id) return;
      hashRef.current = detail.hash;
      setCurrent(detail);
      deps.setNotes((prev) =>
        prev.map((note) => (note.id === detail.id ? { ...note, group: detail.meta.group ?? detail.group ?? null } : note)),
      );
    } catch (err) {
      // 读不到就别装作同步好了：告诉用户，下一次保存可能撞冲突，好过他莫名其妙失败
      deps.showToast(`刷新笔记状态失败：${api.errorMessage(err)}`, "error");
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
      deps.showToast(message, "ok");
    } catch (err) {
      deps.showToast(`重新加载失败：${api.errorMessage(err)}`, "error");
    } finally {
      if (seq === navigateSeq.current) setLoadingNote(false);
    }
  }

  /** 自己保存过的版本（id:hash），推送通道里再看到就是回声，不刷新（perf-001）；外部编辑同步读它 */
  const ownSavesRef = useRef<string[]>([]);
  function rememberOwnSave(id: string, hash: string): void {
    ownSavesRef.current = [...ownSavesRef.current, echoKey(id, hash)].slice(-20);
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

  return {
    current,
    setCurrent,
    noteTabs,
    setNoteTabs,
    draft,
    setDraft,
    saveStatus,
    setSaveStatus,
    saveError,
    setSaveError,
    conflict,
    setConflict,
    loadingNote,
    setLoadingNote,
    noteError,
    setNoteError,
    backlinks,
    setBacklinks,
    backlinksLoading,
    backlinksError,
    selectionLength,
    setSelectionLength,
    pendingTemplateRef,
    viewStateRef,
    textareaRef,
    saveTimer,
    savingRef,
    savePromiseRef,
    dirtyRef,
    hashRef,
    noteIdRef,
    draftRef,
    conflictRef,
    checkpointRef,
    currentRef,
    noteTabsRef,
    firstDirtyAtRef,
    navigateSeq,
    scheduleSave,
    doSave,
    applyDraftPatch,
    loadBacklinks,
    rememberView,
    clearEditor,
    openNote,
    goHome,
    closeTab,
    ownSavesRef,
    refreshCurrentNote,
    resolveOverwrite,
    resolveReload,
  };
}
