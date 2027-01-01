import Icon from "../components/Icon.tsx";
import type { Toast } from "./use-toast.ts";

/** refactor-001：App 最外层的几条浮层（原来在 App.tsx 里），JSX 原样搬过来 */

/** 拖文件进窗口时的遮罩（import-001）；group = 指针下的项目 */
export function DropOverlay({ group }: { group: string | null }) {
  return (
    <div className="drop-overlay" aria-hidden="true">
      <div className="drop-overlay__card">
        <Icon name="download" size={18} />
        {group ? `松开导入到「${group}」` : "松开导入为新笔记"}
        <span className="drop-overlay__sub">只认 .md 文件，一次一个</span>
      </div>
    </div>
  );
}

/** 服务已经是新版本、这一页还是旧界面（repo-003） */
export function UpdateBar({ onReload, onDismiss }: { onReload: () => void; onDismiss: () => void }) {
  return (
    <div className="update-bar" role="status">
      <span>笔记应用已更新到新版本，刷新页面就能用上。</span>
      <button type="button" className="btn btn--small btn--primary" onClick={onReload}>
        刷新页面
      </button>
      <button type="button" className="icon-btn" onClick={onDismiss} aria-label="稍后再说">
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/** 提示条（useToast 管显示多久） */
export function ToastView({ toast }: { toast: Toast }) {
  return (
    <div className={`toast toast--${toast.kind}`} role="status">
      <span className="toast__icon" aria-hidden="true">
        <Icon name={toast.kind === "error" ? "x" : toast.kind === "ok" ? "check" : "sparkles"} size={12} strokeWidth={2.4} />
      </span>
      {toast.text}
    </div>
  );
}
