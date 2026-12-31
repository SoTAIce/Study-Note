/**
 * 备份请求额度的界面文案（backup-001）：坚果云免费版每 30 分钟 600 次、付费版 1500 次，默认 550 留余量。
 */
/** 和服务端 server/backup.ts 的 DEFAULT_REQUEST_BUDGET 一致（有单测核对） */
export const DEFAULT_BUDGET = 550;

export const BUDGET_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 550, label: "550 次（免费版，推荐）" },
  { value: 1400, label: "1400 次（付费版）" },
];

export function budgetOptions(value: number): Array<{ value: number; label: string }> {
  if (BUDGET_OPTIONS.some((option) => option.value === value)) return BUDGET_OPTIONS;
  return [...BUDGET_OPTIONS, { value, label: `${value} 次` }];
}

export type RunResultLike = {
  skipped: boolean;
  uploaded: number;
  tookMs: number;
  partial?: boolean;
  remaining?: number;
  stopReason?: "BUDGET" | "RATE_LIMIT";
};

/** 立即备份之后那一行字；resumeText 是格式化好的「今天 11:30」 */
export function runMessage(res: RunResultLike, resumeText: string): string {
  if (res.partial) {
    const why = res.stopReason === "RATE_LIMIT" ? "云盘说请求太频繁，先暂停了" : "这 30 分钟的请求额度用完了";
    const left = res.remaining ? `，还剩 ${res.remaining} 个文件` : "";
    return `${why}：这次传了 ${res.uploaded} 篇${left}，进度已保存，${resumeText}自动接着传`;
  }
  if (res.skipped) return "没有变化，跳过上传（0 请求）";
  return `已上传 ${res.uploaded} 篇，用时 ${Math.max(1, Math.round(res.tookMs / 1000))} 秒`;
}

/** 状态里「请求额度」那一行 */
export function budgetLine(used: number | undefined, budget: number | undefined): string {
  if (used === undefined || budget === undefined) return "—";
  return `最近 30 分钟用了 ${used} / ${budget} 次`;
}
