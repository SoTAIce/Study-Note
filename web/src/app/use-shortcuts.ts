import { useEffect, useRef } from "react";
import type { HelpTab } from "../components/HelpPanel.tsx";
import { isHelpKey } from "../lib/help.ts";
import { resolveKey } from "../lib/keyboard.ts";

/** 全局快捷键要做的事；App 每次渲染传最新的，监听只挂一次 */
export type KeyActions = {
  /** 开着会挡住大多数快捷键的东西（弹窗、AI 对话页） */
  modalOpen: boolean;
  /** 真的开着弹窗（收左栏只在这时不响应） */
  dialogOpen: boolean;
  openPalette: () => void;
  openCapture: () => void;
  createNote: () => void;
  saveNow: () => void;
  focusAi: () => void;
  togglePreview: () => void;
  openHistory: () => void;
  toggleSidebar: () => void;
  openReview: () => void;
};

/**
 * refactor-001：快捷键与窗口级监听（原来在 App.tsx 里）——全局快捷键、窄屏抽屉 Esc、? 打开速查表（help-001）、
 * 切走窗口时立刻保存（perf-001）、有没存的改动时关页面前提醒。代码原样搬过来。
 */
export function useShortcuts(deps: {
  keys: KeyActions;
  navOpen: boolean;
  setNavOpen: (open: boolean) => void;
  setHelpOpen: (tab: HelpTab | null) => void;
  doSave: () => Promise<boolean>;
  dirtyRef: { current: boolean };
  conflictRef: { current: boolean };
}): void {
  /** 只挂一次的事件监听里调用最新的 doSave */
  const doSaveRef = useRef<() => Promise<boolean>>(async () => true);
  doSaveRef.current = deps.doSave;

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
  keyContext.current = deps.keys;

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
    if (!deps.navOpen) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key === "Escape") deps.setNavOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deps.navOpen]);

  // 自动保存间隔变长后（perf-001），切走窗口或标签页时立刻把没存的存掉
  useEffect(() => {
    function flush(): void {
      if (deps.dirtyRef.current && !deps.conflictRef.current) void doSaveRef.current();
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

  // 按 ? 打开速查表（help-001）：不在输入框里、没开着别的弹窗时
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)));
      if (!isHelpKey(event, typing) || keyContext.current.dialogOpen) return;
      event.preventDefault();
      deps.setHelpOpen("cheat");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    function onBeforeUnload(event: BeforeUnloadEvent): void {
      if (!deps.dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
}
