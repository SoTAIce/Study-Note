import { useEffect, useRef, useState } from "react";
import type { Filter } from "../lib/nav.ts";
import { defaultImportGroup, hasImageItem, isFileDrag, pickMarkdown } from "../lib/md-import.ts";
import type { ToastKind } from "./use-toast.ts";

export type PendingImport = { fileName: string; content: string; skipped: number; initialGroup: string | null };

/**
 * refactor-001：拖 .md 进窗口导入（原来在 App.tsx 里，import-001）——窗口任意处都能松手，指针下是项目就预选它。
 * bookGroup：正在连读的项目（不在连读页时传 null）。代码原样搬过来。
 */
export function useMdImport(deps: {
  filter: Filter;
  bookGroup: string | null;
  showToast: (text: string, kind?: ToastKind) => void;
}) {
  /** 拖文件进窗口时的遮罩（import-001）：group = 指针下的项目（左栏分组行、连读页），null = 任意处 */
  const [dropHint, setDropHint] = useState<{ group: string | null } | null>(null);
  /** 拖进来的 .md，等人在框里确认 */
  const [importing, setImporting] = useState<PendingImport | null>(null);
  const dropCtxRef = useRef({ filter: deps.filter, bookGroup: deps.bookGroup });
  dropCtxRef.current = { filter: deps.filter, bookGroup: deps.bookGroup };
  const notifyRef = useRef(deps.showToast);
  notifyRef.current = deps.showToast;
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

  return { dropHint, importing, setImporting };
}
