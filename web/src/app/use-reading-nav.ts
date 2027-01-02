import * as api from "../api.ts";
import type { NoteSummary, TimelineItem } from "../api.ts";
import { neighbors } from "../lib/reading.ts";

/**
 * refactor-001：阅览模式的上一篇 / 下一篇（按中间列表当前的顺序），和「双链标题 → 笔记 id」（原来在 App.tsx 里）。
 * 只是从列表算出来的东西，没有自己的状态。代码原样搬过来。
 */
export function useReadingNav(notes: NoteSummary[], timeline: TimelineItem[], currentId: string | null) {
  const readingIds = neighbors(
    notes.map((note) => note.id),
    currentId,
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

  return { readingNeighbors, readingNeighborsOf, resolveTitle };
}
