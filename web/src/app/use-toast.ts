import { useEffect, useRef, useState } from "react";

/** refactor-001：提示条（原来在 App.tsx 里），2.4 秒后自动消失，新的顶掉旧的 */
export type ToastKind = "info" | "ok" | "error";
export type Toast = { id: number; text: string; kind: ToastKind };

export function useToast(): { toast: Toast | null; showToast: (text: string, kind?: ToastKind) => void } {
  const [toast, setToast] = useState<Toast | null>(null);
  const toastTimer = useRef<number | null>(null);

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
    };
  }, []);

  return { toast, showToast };
}
