import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api.ts";
import type { NoteDetail } from "../api.ts";
import { connectLive, decideExternalChange, DELETE_CONFIRM_MS, needsReload, touchesNote, type NoteChange } from "../lib/live.ts";
import { closeNoteTab, renameNoteTab, syncNoteTabTitles } from "../lib/note-tabs.ts";
import type { Filter } from "../lib/nav.ts";
import { dropOwnEchoes, echoKey } from "../lib/save-plan.ts";
import type { useEditor } from "./use-editor.ts";
import type { useLists } from "./use-lists.ts";
import type { ToastKind } from "./use-toast.ts";

type Editor = ReturnType<typeof useEditor>;
type Lists = ReturnType<typeof useLists>;

/**
 * refactor-001：外部编辑同步（原来在 App.tsx 里，sync-001，见 docs/superpowers/specs/2026-11-13-external-edit-sync-design.md）。
 * 推送通道只订阅一次，处理函数每次渲染更新（liveHandlersRef），避免闭包拿到旧状态；代码原样搬过来，依赖走 deps。
 * 另外管「服务换了新版本、这一页还是旧界面」的提示（repo-003）。
 */
export function useLiveSync(
  deps: {
    filter: Filter;
    showToast: (text: string, kind?: ToastKind) => void;
    setBookTick: (update: (n: number) => number) => void;
    /** 自己刚删掉的笔记：推送通道随后报「被删了」是回声 */
    selfDeletedRef: { current: Set<string> };
  } & Pick<Lists, "loadList" | "refreshSidebar"> &
    Pick<
      Editor,
      | "setNoteTabs"
      | "setCurrent"
      | "setConflict"
      | "setSaveStatus"
      | "setDraft"
      | "setSaveError"
      | "loadBacklinks"
      | "clearEditor"
      | "openNote"
      | "noteIdRef"
      | "savePromiseRef"
      | "hashRef"
      | "dirtyRef"
      | "conflictRef"
      | "currentRef"
      | "saveTimer"
      | "textareaRef"
      | "draftRef"
      | "noteTabsRef"
      | "ownSavesRef"
    >,
) {
  const filterRef = useRef(deps.filter);
  const liveRefreshTimer = useRef<number | null>(null);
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
  /** 服务已经是新版本、这一页还是旧界面（repo-003） */
  const [appUpdated, setAppUpdated] = useState(false);
  useEffect(() => {
    filterRef.current = deps.filter;
  }, [deps.filter]);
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
  // —— 外部编辑同步（sync-001，见 docs/superpowers/specs/2026-11-13-external-edit-sync-design.md） ——

  /** 左栏、统计、标签页标题：300ms 防抖后整体刷新一次 */
  function scheduleLiveRefresh(): void {
    if (liveRefreshTimer.current !== null) window.clearTimeout(liveRefreshTimer.current);
    liveRefreshTimer.current = window.setTimeout(() => {
      liveRefreshTimer.current = null;
      void deps.loadList(filterRef.current);
      void deps.refreshSidebar().then((items) => {
        if (items) deps.setNoteTabs((tabs) => syncNoteTabTitles(tabs, items));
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
    const id = deps.noteIdRef.current;
    if (!id || deps.selfDeletedRef.current.has(id)) return;
    // 自己的保存还在路上：等它落地，deps.hashRef 更新后再比，免得把回声当成外部修改
    if (deps.savePromiseRef.current) await deps.savePromiseRef.current.catch(() => false);
    if (deps.noteIdRef.current !== id) return;

    let detail: NoteDetail | null;
    try {
      detail = await fetchIfExists(id);
      if (!detail) {
        await new Promise((resolve) => window.setTimeout(resolve, DELETE_CONFIRM_MS));
        if (deps.noteIdRef.current !== id) return;
        detail = await fetchIfExists(id);
      }
    } catch {
      return; // 读不到（网络等）就不动编辑器，下一次变化或重连会再查
    }
    if (deps.noteIdRef.current !== id) return;

    const decision = decideExternalChange({
      found: detail !== null,
      diskHash: detail?.hash ?? "",
      localHash: deps.hashRef.current,
      dirty: deps.dirtyRef.current,
      inConflict: deps.conflictRef.current,
    });
    if (decision === "ignore") {
      // 内容没变但可能被移动了：只更新路径
      if (detail && deps.currentRef.current && detail.relPath !== deps.currentRef.current.relPath) {
        deps.setCurrent((prev) => (prev && prev.id === detail!.id ? { ...prev, relPath: detail!.relPath } : prev));
      }
      return;
    }
    if (decision === "reload" && detail) {
      applyExternalReload(detail);
      return;
    }
    if ((decision === "conflict" || decision === "refresh-conflict") && detail) {
      if (deps.saveTimer.current !== null) {
        window.clearTimeout(deps.saveTimer.current);
        deps.saveTimer.current = null;
      }
      deps.conflictRef.current = true;
      deps.setConflict({
        error: "这篇笔记在别处被改了，你的修改还没保存",
        currentHash: detail.hash,
        diskUpdated: detail.meta.updated,
      });
      deps.setSaveStatus("conflict");
      return;
    }
    if (decision === "deleted") await salvageDeletedNote(id);
  }

  /** 没有未保存修改：载入磁盘版本，尽量保持光标和滚动位置 */
  function applyExternalReload(detail: NoteDetail): void {
    const ta = deps.textareaRef.current;
    const keep = ta ? { start: ta.selectionStart, end: ta.selectionEnd, top: ta.scrollTop } : null;
    if (deps.saveTimer.current !== null) {
      window.clearTimeout(deps.saveTimer.current);
      deps.saveTimer.current = null;
    }
    deps.hashRef.current = detail.hash;
    deps.dirtyRef.current = false;
    deps.setCurrent(detail);
    deps.setDraft({ title: detail.meta.title, body: detail.body });
    deps.setNoteTabs((tabs) => renameNoteTab(tabs, detail.id, detail.meta.title));
    deps.setSaveError(null);
    deps.setSaveStatus("saved");
    void deps.loadBacklinks(detail.id);
    window.requestAnimationFrame(() => {
      const el = deps.textareaRef.current;
      if (!el || !keep) return;
      const max = el.value.length;
      el.setSelectionRange(Math.min(keep.start, max), Math.min(keep.end, max));
      el.scrollTop = keep.top;
    });
    deps.showToast("已载入外部修改", "ok");
  }

  /** 外部删除了正打开的这篇：编辑器里的内容存进回收站，再关闭它 */
  async function salvageDeletedNote(id: string): Promise<void> {
    const note = deps.currentRef.current;
    if (!note || note.id !== id) return;
    if (deps.saveTimer.current !== null) {
      window.clearTimeout(deps.saveTimer.current);
      deps.saveTimer.current = null;
    }
    const title = deps.draftRef.current.title || note.meta.title;
    try {
      await api.salvageToTrash({
        relPath: note.relPath,
        meta: { ...note.meta, title },
        body: deps.draftRef.current.body,
      });
    } catch (err) {
      // 存不进回收站就不关：内容还在编辑器里，让用户自己复制
      deps.dirtyRef.current = false;
      deps.setSaveStatus("error");
      deps.setSaveError(`这篇笔记已在外部删除，存进回收站失败：${api.errorMessage(err)}。请先复制内容。`);
      deps.showToast("这篇笔记已在外部删除，存进回收站失败", "error");
      return;
    }
    if (deps.noteIdRef.current !== id) return;
    deps.dirtyRef.current = false;
    const result = closeNoteTab(deps.noteTabsRef.current, id, id);
    deps.setNoteTabs(result.tabs);
    deps.clearEditor();
    if (result.nextActiveId) await deps.openNote(result.nextActiveId);
    deps.showToast(`「${title}」已在外部删除，编辑器里的内容已存进回收站`, "ok");
  }



  liveHandlersRef.current = {
    onChanges: (incoming) => {
      for (const listener of liveListenersRef.current) listener(incoming);
      // 保存还在路上：等它落地（记下自己存的 hash）再判断，免得机器慢时把自己的回声当成外部修改
      const pending = deps.savePromiseRef.current;
      if (pending) {
        void pending.catch(() => false).then(() => liveHandlersRef.current?.onChanges(incoming));
        return;
      }
      // 回声：自己保存过的版本，或编辑器里正显示的这一版（恢复历史版本等自己的写入）
      const own = new Set(deps.ownSavesRef.current);
      if (deps.noteIdRef.current && deps.hashRef.current) own.add(echoKey(deps.noteIdRef.current, deps.hashRef.current));
      const changes = dropOwnEchoes(incoming, own);
      if (changes.length === 0) return;
      scheduleLiveRefresh();
      deps.setBookTick((n) => n + 1);
      if (touchesNote(changes, deps.noteIdRef.current, deps.currentRef.current?.relPath ?? null)) queueExternalCheck();
    },
    onResync: () => {
      for (const listener of liveListenersRef.current) listener(null);
      scheduleLiveRefresh();
      deps.setBookTick((n) => n + 1);
      if (deps.noteIdRef.current) queueExternalCheck();
    },
  };

  return { appUpdated, setAppUpdated, subscribeChanges };
}
