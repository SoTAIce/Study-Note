import { useEffect, useMemo, useState } from "react";
import * as review from "../review-api.ts";

/**
 * 知识简卡里卡片墙之外也要用的东西（perf-005）：放在这里，App 首屏不用加载整个 CardsView。
 */
export type CardsIntent = { review: boolean; note?: { id: string; title: string }; seq: number };

/** 卡片墙之外用到的到期数（左栏、首页） */
export function useReviewSummary(refreshKey: unknown): review.ReviewCounts | null {
  const [summary, setSummary] = useState<review.ReviewCounts | null>(null);
  useEffect(() => {
    let alive = true;
    review
      .reviewSummary()
      .then((res) => {
        if (alive) setSummary(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [refreshKey]);
  return useMemo(() => summary, [summary]);
}
