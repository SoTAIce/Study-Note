import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";

/**
 * 按需加载（perf-005）：只在打开时才用到的页面和面板拆成单独的 JS 文件，首屏不加载。
 *
 * - 带 `open` 的面板（备份、历史版本、导出、服务商设置……）：第一次 open 才挂上，之后一直挂着
 *   （关掉再打开不丢面板里的状态，和拆包前一样）。
 * - 没有 `open` 的（AI 对话页、连读、卡片墙……）：本来就是条件渲染，渲染到它时加载。
 * - 加载那一下：面板不显示占位，页面显示一行「加载中…」。应用只在本机跑，通常一闪而过。
 */
function deferred<P extends object>(load: () => Promise<{ default: ComponentType<P> }>, fallback: ReactNode = null) {
  const Inner = lazy(load);
  function Deferred(props: P) {
    const open = (props as { open?: boolean }).open;
    const [ever, setEver] = useState(open !== false);
    useEffect(() => {
      if (open) setEver(true);
    }, [open]);
    if (!ever && open !== true) return null;
    return (
      <Suspense fallback={fallback}>
        <Inner {...props} />
      </Suspense>
    );
  }
  return Deferred;
}

const screenFallback = (
  <div className="lazy-loading" role="status">
    加载中…
  </div>
);

export const AiChatPage = deferred(() => import("./AiChatPage.tsx"), screenFallback);
export const CardsView = deferred(() => import("./CardsView.tsx"), screenFallback);
export const BookView = deferred(() => import("./BookView.tsx"), screenFallback);
export const TrashView = deferred(() => import("./TrashView.tsx"), screenFallback);
export const ReadingMode = deferred(() => import("./ReadingMode.tsx"));
export const ExportDialog = deferred(() => import("./ExportDialog.tsx"));
export const HistoryPanel = deferred(() => import("./HistoryPanel.tsx"));
export const HelpPanel = deferred(() => import("./HelpPanel.tsx"));
export const ArrangeDialog = deferred(() => import("./ArrangeDialog.tsx"));
export const TemplatesPanel = deferred(() => import("./TemplatesPanel.tsx"));
export const BackupPanel = deferred(() => import("./BackupPanel.tsx"));
export const ProviderSettings = deferred(() => import("./ProviderSettings.tsx"));
