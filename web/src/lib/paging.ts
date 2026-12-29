/**
 * 笔记列表分页（perf-004）：服务端每页 200 篇，左栏滚到底再要下一页。
 * 两页之间如果有笔记被保存（updated 变了、排到最前），下一页可能和已有的重复：按 id 去重，保留先到的。
 */
export const LIST_PAGE = 200;

/** 时间流的数据已经全在本地，只是不一次渲染上万行：先渲染这么多，滚到底再多渲染这么多 */
export const TIMELINE_RENDER_STEP = 300;

export function appendPage<T extends { id: string }>(prev: T[], page: T[]): T[] {
  const seen = new Set(prev.map((item) => item.id));
  const out = [...prev];
  for (const item of page) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** 还有没有下一页：已经拿到的条数 < 服务端说的总数 */
export function hasMore(loaded: number, total: number | null): boolean {
  return total !== null && loaded < total;
}

/** 列表底部的一句话：「已显示 200 / 共 2500 篇」；都显示了就不说 */
export function pageStatus(loaded: number, total: number | null): string | null {
  if (total === null || loaded >= total) return null;
  return `已显示 ${loaded} / 共 ${total} 篇`;
}
