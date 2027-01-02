import { useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api.ts";
import type { BackupStatus, NoteSummary, TagCount, TimelineItem } from "../api.ts";
import * as groupsApi from "../groups-api.ts";
import type { GroupView } from "../groups-api.ts";
import type { Filter } from "../lib/nav.ts";
import { appendPage, hasMore, LIST_PAGE } from "../lib/paging.ts";
import type { ToastKind } from "./use-toast.ts";

/**
 * refactor-001：左栏数据（原来在 App.tsx 里）——中间列表（分页，perf-004）、时间线、标签、分组、未分组数、备份状态行。
 * 筛选变了就重新拉列表和左栏统计；onSidebarRefresh 在每次刷新左栏时调用（App 用它顺带刷新今日复习数）。
 */
export function useLists(deps: {
  filter: Filter;
  showToast: (text: string, kind?: ToastKind) => void;
  onSidebarRefresh: () => void;
}) {
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  /** 当前筛选下一共多少篇（perf-004 分页）；null = 还不知道 */
  const [notesTotal, setNotesTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const listOpts = useRef<NonNullable<Parameters<typeof api.listNotes>[0]>>({});
  const [tags, setTags] = useState<TagCount[]>([]);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [groups, setGroups] = useState<GroupView[]>([]);
  const [ungroupedCount, setUngroupedCount] = useState(0);
  const [listsLoading, setListsLoading] = useState(true);
  /** 侧栏统计（时间流 / 标签 / 分组）是否至少成功加载过一次；之前首页显示占位，而不是 0 或「还没有笔记」 */
  const [statsReady, setStatsReady] = useState(false);
  const [listsError, setListsError] = useState<string | null>(null);
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null);
  const listSeq = useRef(0);

  /**
   * 已有笔记的标题，预览用来淡化指向不存在笔记的双链（ui-006）。
   * 时间流还没加载时不判断，宁可不标也不误标。perf-004 起时间线不再封顶 2000，笔记再多也是全的。
   */
  const knownTitles = useMemo(
    // link-003：别名也算已有笔记，[[别名]] 不淡化
    () => (statsReady ? new Set(timeline.flatMap((item) => [item.title, ...(item.aliases ?? [])])) : undefined),
    [statsReady, timeline],
  );

  async function loadList(target: Filter): Promise<void> {
    if (target.kind === "timeline" || target.kind === "day") {
      setNotes([]);
      setNotesTotal(null);
      setListsLoading(false);
      return;
    }
    const seq = ++listSeq.current;
    setListsLoading(true);
    setListsError(null);
    try {
      const opts =
        target.kind === "tag"
          ? { tag: target.tag }
          : target.kind === "inbox"
            ? { type: "idea" as const }
            : target.kind === "group"
              ? { group: target.name }
              : target.kind === "none"
                ? { group: "none" }
                : {};
      listOpts.current = opts;
      const res = await api.listNotes({ ...opts, limit: LIST_PAGE });
      if (seq !== listSeq.current) return;
      setNotes(res.items);
      setNotesTotal(res.total);
    } catch (err) {
      if (seq !== listSeq.current) return;
      setListsError(api.errorMessage(err));
    } finally {
      if (seq === listSeq.current) setListsLoading(false);
    }
  }

  /** 左栏滚到底：再要一页（perf-004） */
  async function loadMoreNotes(): Promise<void> {
    if (loadingMore || listsLoading || !hasMore(notes.length, notesTotal)) return;
    const seq = listSeq.current;
    setLoadingMore(true);
    try {
      const res = await api.listNotes({ ...listOpts.current, limit: LIST_PAGE, offset: notes.length });
      if (seq !== listSeq.current) return;
      setNotes((prev) => appendPage(prev, res.items));
      setNotesTotal(res.total);
    } catch (err) {
      if (seq === listSeq.current) deps.showToast(`加载更多笔记失败：${api.errorMessage(err)}`, "error");
    } finally {
      setLoadingMore(false);
    }
  }

  async function refreshSidebar(): Promise<TimelineItem[] | null> {
    // 笔记变了，简卡也可能跟着变：顺带刷新今日复习数
    deps.onSidebarRefresh();
    try {
      const [tagRes, timelineRes, groupRes] = await Promise.all([
        api.getTags(),
        api.getTimeline(),
        groupsApi.listGroups(),
      ]);
      setTags(tagRes.items);
      setTimeline(timelineRes.items);
      setGroups(groupRes.items);
      setUngroupedCount(groupRes.ungrouped);
      setStatsReady(true);
      return timelineRes.items;
    } catch (err) {
      setListsError(api.errorMessage(err));
      return null;
    }
  }

  useEffect(() => {
    void loadList(deps.filter);
    void refreshSidebar();
  }, [deps.filter]);

  // 备份状态：只喂侧栏那一行字，读不到就当没有（不拿它打扰使用者）
  async function refreshBackupStatus(): Promise<void> {
    try {
      setBackupStatus(await api.getBackupStatus());
    } catch {
      setBackupStatus(null);
    }
  }

  useEffect(() => {
    void refreshBackupStatus();
  }, []);

  return {
    notes,
    setNotes,
    notesTotal,
    loadingMore,
    tags,
    timeline,
    setTimeline,
    groups,
    ungroupedCount,
    listsLoading,
    statsReady,
    listsError,
    knownTitles,
    backupStatus,
    loadList,
    loadMoreNotes,
    refreshSidebar,
    refreshBackupStatus,
  };
}
