import { useEffect, useMemo, useRef, useState } from "react";
import type { BackupStatus, NoteSummary, TagCount, TimelineItem } from "../api.ts";
import type { GroupView } from "../groups-api.ts";
import { dayKey, groupByDay, relativeTime } from "../lib/time.ts";
import { filterLabel, sameFilter, type Filter } from "../lib/nav.ts";
import { buildGroupTree, leafName, readCollapsedGroups, sameGroupName, writeCollapsedGroups } from "../lib/group-tree.ts";
import { THEME_LABEL, type ThemePref } from "../lib/theme.ts";
import { pageStatus, TIMELINE_RENDER_STEP } from "../lib/paging.ts";
import { useConfirm } from "./ConfirmDialog.tsx";
import Icon, { type IconName } from "./Icon.tsx";

const TAG_LIMIT = 18;

type Props = {
  filter: Filter;
  notes: NoteSummary[];
  /** 当前筛选下一共多少篇（perf-004）；null = 不知道 / 时间流 */
  notesTotal?: number | null;
  loadingMore?: boolean;
  /** 滚到底或点「加载更多」时要下一页 */
  onLoadMore?: () => void;
  tags: TagCount[];
  timeline: TimelineItem[];
  loading: boolean;
  error: string | null;
  activeNoteId: string | null;
  trashActive: boolean;
  reindexing: boolean;
  /** 分组列表（含空组与未分组计数） */
  groups: GroupView[];
  ungroupedCount: number;
  /** WebDAV 备份的一行状态；null 表示还没读到（或读失败）。 */
  backupStatus: BackupStatus | null;
  onFilter: (filter: Filter) => void;
  onOpenNote: (id: string) => void;
  onOpenTrash: () => void;
  onOpenSearch: () => void;
  onOpenCapture: () => void;
  onNewNote: () => void;
  onReindex: () => void;
  onReload: () => void;
  onOpenBackup: () => void;
  /** 笔记模板管理（tpl-001） */
  onOpenTemplates: () => void;
  /** 帮助：速查表 + 使用手册（help-001） */
  onOpenHelp?: () => void;
  /** 给某个分组 / 子项目设默认模板：打开模板面板并定位到它 */
  onGroupTemplate: (group: string) => void;
  /** 分组 → 默认模板名（行上的按钮提示用） */
  groupDefaults: Record<string, string>;
  onOpenAi: () => void;
  aiActive: boolean;
  onCreateGroup: (name: string) => void;
  onRenameGroup: (from: string, to: string) => void;
  onDeleteGroup: (name: string) => void;
  /** 窄屏抽屉是否打开（宽屏忽略） */
  open: boolean;
  onClose: () => void;
  themePref: ThemePref;
  onCycleTheme: () => void;
  /** 知识简卡（srs-001）：在卡片墙上、今天待复习张数（null = 还没读到） */
  cardsActive: boolean;
  reviewTodo: number | null;
  onOpenCards: () => void;
  /** 正在连读的分组（book-001）；没在连读时为 null */
  bookGroup: string | null;
  /** 拖 .md 进来时指针下的那个项目（import-001），高亮这一行 */
  dropTarget?: string | null;
  /** 打开某个分组的连读：点子项目、或父分组列表顶部的「连读」 */
  onOpenBook: (group: string) => void;
  /** 宽屏收起左栏（ui-009，Ctrl+\） */
  onCollapse: () => void;
};

function TypeBadge({ type }: { type: NoteSummary["type"] }) {
  if (type === "note") return null;
  const label = type === "idea" ? "idea" : type === "index" ? "目录" : "source";
  return <span className={`badge badge--${type}`}>{label}</span>;
}

/** 摘要通常以标题开头（索引里把正文第一行 # 标题也算进去了），去掉重复部分。 */
function cleanExcerpt(excerpt: string | undefined, title: string): string {
  if (!excerpt) return "";
  let text = excerpt.trim();
  if (title && text.startsWith(title)) text = text.slice(title.length).trim();
  return text;
}

export default function Sidebar({
  filter,
  notes,
  notesTotal = null,
  loadingMore = false,
  onLoadMore,
  tags,
  timeline,
  loading,
  error,
  activeNoteId,
  trashActive,
  reindexing,
  groups,
  ungroupedCount,
  backupStatus,
  onFilter,
  onOpenNote,
  onOpenTrash,
  onOpenSearch,
  onOpenCapture,
  onNewNote,
  onReindex,
  onReload,
  onOpenBackup,
  onOpenTemplates,
  onOpenHelp,
  onGroupTemplate,
  groupDefaults,
  onOpenAi,
  aiActive,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  open,
  onClose,
  themePref,
  onCycleTheme,
  onCollapse,
  cardsActive,
  reviewTodo,
  onOpenCards,
  bookGroup,
  dropTarget = null,
  onOpenBook,
}: Props) {
  /** 时间流先渲染多少条（perf-004）；换筛选时回到一屏 */
  const [timelineShown, setTimelineShown] = useState(TIMELINE_RENDER_STEP);
  useEffect(() => {
    setTimelineShown(TIMELINE_RENDER_STEP);
  }, [filter.kind]);
  const confirm = useConfirm();
  const [groupsOpen, setGroupsOpen] = useState(true);
  const [showAllTags, setShowAllTags] = useState(false);
  // create 带 parent = 在该父分组下新建子项目（group-002）
  const [editing, setEditing] = useState<
    { mode: "create"; parent?: string } | { mode: "rename"; from: string } | null
  >(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() =>
    readCollapsedGroups(typeof window === "undefined" ? null : window.localStorage),
  );
  const groupTree = useMemo(() => buildGroupTree(groups), [groups]);
  const hasSubprojects = groupTree.some((node) => node.children.length > 0);

  function defaultTemplateOf(name: string): string | undefined {
    const key = Object.keys(groupDefaults).find((group) => sameGroupName(group, name));
    return key ? groupDefaults[key] : undefined;
  }

  function toggleGroupCollapsed(name: string): void {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      const key = name.toLowerCase();
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroups(typeof window === "undefined" ? null : window.localStorage, next);
      return next;
    });
  }
  const [nameDraft, setNameDraft] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  // 内联输入框出现就聚焦（不用 window.prompt：Electron 壳里 prompt 是禁用的）
  useEffect(() => {
    if (editing) nameInputRef.current?.focus();
  }, [editing]);

  function commitEdit(): void {
    const value = nameDraft.trim();
    const current = editing;
    setEditing(null);
    if (!current || !value) return;
    if (current.mode === "create") onCreateGroup(current.parent ? `${current.parent}/${value}` : value);
    else if (value !== current.from) onRenameGroup(current.from, value);
  }
  const dayGroups = useMemo(() => groupByDay(timeline), [timeline]);
  const ideaCount = useMemo(() => timeline.filter((item) => item.type === "idea").length, [timeline]);
  const activeTag = filter.kind === "tag" ? filter.tag : null;

  // 备份入口要压成一行，所以只留最关键的信息：未设置 / 上次失败 / 上次成功多久以前
  const backupLabel = !backupStatus
    ? "状态未知"
    : !backupStatus.configured
      ? "未设置"
      : backupStatus.lastError
        ? "上次失败"
        : backupStatus.lastSuccessAt
          ? relativeTime(backupStatus.lastSuccessAt)
          : "还没备份过";
  const backupModifier = !backupStatus || !backupStatus.configured
    ? " is-unset"
    : backupStatus.lastError
      ? " is-error"
      : " is-ok";
  const backupTitle = !backupStatus
    ? "WebDAV 备份：读不到状态，点开看看"
    : !backupStatus.configured
      ? "WebDAV 备份：还没设置服务"
      : `WebDAV 备份 · 待备份 ${backupStatus.pending} 篇 · 点开看详情`;

  function renderGroupRow(
    group: GroupView,
    options: { child?: boolean; childCount?: number; collapsed?: boolean },
  ) {
    // 子项目点名字是连读（book-001），父分组点名字是筛选列表
    const reading = bookGroup !== null && bookGroup.toLowerCase() === group.name.toLowerCase();
    const active = reading || (bookGroup === null && filter.kind === "group" && sameFilter(filter, { kind: "group", name: group.name }));
    const childCount = options.childCount ?? 0;
    const total = group.total ?? group.count;
    const label = options.child ? leafName(group.name) : group.name;
    return (
      <li
        key={group.name}
        className={`group-row${options.child ? " group-row--child" : ""}${active ? " is-active" : ""}${dropTarget !== null && dropTarget.toLowerCase() === group.name.toLowerCase() ? " is-drop-target" : ""}`}
        data-drop-group={group.name}
      >
        {!options.child && hasSubprojects ? (
          childCount > 0 ? (
            <button
              type="button"
              className="group-row__toggle"
              aria-expanded={!options.collapsed}
              aria-label={`${options.collapsed ? "展开" : "收起"}「${group.name}」的子项目`}
              title={options.collapsed ? "展开子项目" : "收起子项目"}
              onClick={() => toggleGroupCollapsed(group.name)}
            >
              <Icon name={options.collapsed ? "chevronRight" : "chevronDown"} size={11} strokeWidth={2.2} />
            </button>
          ) : (
            <span className="group-row__toggle" aria-hidden="true" />
          )
        ) : null}
        <button
          type="button"
          className="group-row__main"
          onClick={() => (options.child ? onOpenBook(group.name) : onFilter({ kind: "group", name: group.name }))}
          title={`${options.child ? "连读 " : ""}${group.name}：${total} 篇${childCount > 0 ? `（含 ${childCount} 个子项目）` : ""}${group.empty ? "（空组）" : ""}`}
          aria-current={active ? "page" : undefined}
        >
          <Icon name={active ? "folderOpen" : "folder"} size={15} />
          <span className="group-row__name">{label}</span>
          <span className="group-row__count">{total}</span>
        </button>
        <span className="group-row__actions">
          {!options.child ? (
            <button
              type="button"
              className="icon-btn"
              title="新建子项目"
              aria-label={`在「${group.name}」下新建子项目`}
              onClick={() => {
                setNameDraft("");
                setEditing({ mode: "create", parent: group.name });
                setCollapsedGroups((prev) => {
                  if (!prev.has(group.name.toLowerCase())) return prev;
                  const next = new Set(prev);
                  next.delete(group.name.toLowerCase());
                  writeCollapsedGroups(typeof window === "undefined" ? null : window.localStorage, next);
                  return next;
                });
              }}
            >
              <Icon name="plus" size={12} />
            </button>
          ) : null}
          <button
            type="button"
            className={`icon-btn${defaultTemplateOf(group.name) ? " is-on" : ""}`}
            title={
              defaultTemplateOf(group.name)
                ? `默认模板：${defaultTemplateOf(group.name)}（点了改）`
                : "设默认模板：在这里新建笔记时自动套用"
            }
            aria-label={`「${group.name}」的默认模板`}
            onClick={() => onGroupTemplate(group.name)}
          >
            <Icon name="template" size={12} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="改分组名"
            aria-label={`改分组名：${group.name}`}
            onClick={() => {
              setNameDraft(group.name);
              setEditing({ mode: "rename", from: group.name });
            }}
          >
            <Icon name="pen" size={12} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--danger"
            title="删除分组（笔记退回未分组，不会被删）"
            aria-label={`删除分组：${group.name}`}
            onClick={async () => {
              const ok = await confirm({
                title: `删除分组「${group.name}」？`,
                message:
                  childCount > 0
                    ? `连同 ${childCount} 个子项目一起删除，共 ${total} 篇笔记会退回「未分组」，笔记本身不会被删除。`
                    : `组里的 ${total} 篇笔记会退回「未分组」，笔记本身不会被删除。`,
                confirmLabel: "删除分组",
                danger: true,
              });
              if (ok) onDeleteGroup(group.name);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </span>
      </li>
    );
  }

  function renderRow(note: {
    id: string;
    title: string;
    type: NoteSummary["type"];
    updated: string;
    excerpt?: string;
    group?: string | null;
  }) {
    const excerpt = cleanExcerpt(note.excerpt, note.title);
    return (
      <button
        key={note.id}
        type="button"
        className={`note-row${activeNoteId === note.id ? " is-active" : ""}`}
        onClick={() => onOpenNote(note.id)}
        aria-current={activeNoteId === note.id ? "page" : undefined}
      >
        <span className="note-row__title">
          <span className="note-row__text">{note.title || "未命名"}</span>
          <TypeBadge type={note.type} />
        </span>
        {excerpt ? <span className="note-row__excerpt">{excerpt}</span> : null}
        <span className="note-row__meta">
          <span>{relativeTime(note.updated)}</span>
          {note.group && filter.kind !== "group" ? (
            <span className="note-row__group">
              <Icon name="folder" size={11} />
              {note.group}
            </span>
          ) : note.group && filter.kind === "group" && note.group.toLowerCase() !== filter.name.toLowerCase() ? (
            // 看父分组时，子项目里的笔记标出子项目名
            <span className="note-row__group">
              <Icon name="folder" size={11} />
              {leafName(note.group)}
            </span>
          ) : null}
        </span>
      </button>
    );
  }

  function renderList() {
    if (loading && notes.length === 0) {
      return (
        <div className="skeleton-list" aria-label="正在加载笔记">
          <span className="skeleton" />
          <span className="skeleton" />
          <span className="skeleton skeleton--short" />
        </div>
      );
    }

    if (error) {
      return (
        <div className="sidebar-error" role="alert">
          <p>{error}</p>
          <button type="button" className="btn btn--small" onClick={onReload}>
            重试
          </button>
        </div>
      );
    }

    if (filter.kind === "timeline") {
      if (dayGroups.length === 0) return <p className="empty-hint">时间流还是空的。</p>;
      // perf-004：数据全在本地，但一次渲染上万行会卡；先渲染前 timelineShown 条，滚到底再多渲染
      let budget = timelineShown;
      const visible: typeof dayGroups = [];
      for (const group of dayGroups) {
        if (budget <= 0) break;
        visible.push(budget >= group.items.length ? group : { ...group, items: group.items.slice(0, budget) });
        budget -= group.items.length;
      }
      const totalItems = dayGroups.reduce((sum, group) => sum + group.items.length, 0);
      const shown = Math.min(timelineShown, totalItems);
      return [
        ...visible.map((group) => (
        <section key={group.key} className="daygroup">
          <button
            type="button"
            className="daygroup__head"
            onClick={() => onFilter({ kind: "day", day: group.key })}
            title="只看这一天"
          >
            {group.label}
            <span className="daygroup__count">{group.items.length}</span>
          </button>
          {group.items.map((item) => renderRow(item))}
        </section>
        )),
        shown < totalItems ? (
          <ListMore
            key="more"
            status={`已显示 ${shown} / 共 ${totalItems} 篇`}
            busy={false}
            onMore={() => setTimelineShown((n) => n + TIMELINE_RENDER_STEP)}
          />
        ) : null,
      ];
    }

    if (filter.kind === "day") {
      const items = timeline.filter((item) => dayKey(item.created) === filter.day);
      return (
        <>
          <button type="button" className="back-link" onClick={() => onFilter({ kind: "timeline" })}>
            <Icon name="arrowLeft" size={13} />
            返回时间流
          </button>
          {items.length === 0 ? <p className="empty-hint">这一天没有笔记。</p> : items.map((item) => renderRow(item))}
        </>
      );
    }

    if (notes.length === 0) {
      if (filter.kind === "inbox") return <p className="empty-hint">收件箱是空的，按 Ctrl+Shift+Space 随手记一条。</p>;
      if (filter.kind === "tag") return <p className="empty-hint">#{filter.tag} 下还没有笔记。</p>;
      if (filter.kind === "group") return <p className="empty-hint">「{filter.name}」里还没有笔记。</p>;
      if (filter.kind === "none") return <p className="empty-hint">所有笔记都归好组了。</p>;
      return <p className="empty-hint">还没有笔记，按 Ctrl+N 新建第一条。</p>;
    }

    const status = pageStatus(notes.length, notesTotal);
    return (
      <>
        {notes.map((note) => renderRow(note))}
        {status && onLoadMore ? <ListMore status={status} busy={loadingMore} onMore={onLoadMore} /> : null}
      </>
    );
  }

  const navItems: Array<{
    key: string;
    label: string;
    icon: IconName;
    active: boolean;
    count?: number;
    onClick: () => void;
    className?: string;
  }> = [
    {
      key: "all",
      label: "全部笔记",
      icon: "notes",
      active: filter.kind === "all" && !trashActive && !aiActive && !cardsActive,
      count: timeline.length,
      onClick: () => onFilter({ kind: "all" }),
    },
    {
      key: "inbox",
      label: "收件箱",
      icon: "inbox",
      active: filter.kind === "inbox" && !trashActive && !aiActive && !cardsActive,
      count: ideaCount,
      onClick: () => onFilter({ kind: "inbox" }),
    },
    {
      key: "timeline",
      label: "时间流",
      icon: "clock",
      active: (filter.kind === "timeline" || filter.kind === "day") && !trashActive && !aiActive && !cardsActive,
      onClick: () => onFilter({ kind: "timeline" }),
    },
    {
      key: "cards",
      label: "知识简卡",
      icon: "zap",
      active: cardsActive,
      count: reviewTodo ?? undefined,
      onClick: onOpenCards,
    },
    {
      key: "ai",
      label: "AI 对话",
      icon: "sparkles",
      active: aiActive,
      onClick: onOpenAi,
      className: "nav-item--ai",
    },
    {
      key: "trash",
      label: "回收站",
      icon: "trash",
      active: trashActive,
      onClick: onOpenTrash,
    },
  ];

  const visibleTags = showAllTags ? tags : tags.slice(0, TAG_LIMIT);

  return (
    <aside className={`sidebar${open ? " is-open" : ""}`} aria-label="笔记导航">
      <div className="sidebar__brand">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="book" size={17} strokeWidth={2} />
        </span>
        <div className="sidebar__brandtext">
          <span className="sidebar__name">Study Notes</span>
          <span className="sidebar__sub">本地 Markdown 笔记</span>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onCycleTheme}
          title={`主题：${THEME_LABEL[themePref]}（点击切换）`}
          aria-label={`切换主题，当前${THEME_LABEL[themePref]}`}
        >
          <Icon name={themePref === "light" ? "sun" : themePref === "dark" ? "moon" : "monitor"} size={16} />
        </button>
        <button
          type="button"
          className="icon-btn sidebar__collapse"
          onClick={onCollapse}
          title="收起左栏（Ctrl+\）"
          aria-label="收起左栏"
        >
          <Icon name="panelLeft" size={16} />
        </button>
        <button type="button" className="icon-btn sidebar__close" onClick={onClose} aria-label="关闭导航">
          <Icon name="x" size={17} />
        </button>
      </div>

      <div className="sidebar__actions">
        <button type="button" className="search-entry" onClick={onOpenSearch}>
          <Icon name="search" size={15} />
          <span className="search-entry__label">搜索笔记</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="sidebar__quick">
          <button type="button" className="new-note-entry" onClick={onNewNote} title="新建笔记（Ctrl+N）">
            <Icon name="plus" size={16} strokeWidth={2.2} />
            <span>新建笔记</span>
            <kbd>Ctrl N</kbd>
          </button>
          <button
            type="button"
            className="icon-btn capture-entry"
            onClick={onOpenCapture}
            title="快速捕获想法（Ctrl+Shift+Space）"
            aria-label="快速捕获"
          >
            <Icon name="zap" size={16} />
          </button>
        </div>
      </div>

      <div className="sidebar__body">
        <nav className="sidebar__nav" aria-label="导航">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`nav-item${item.className ? ` ${item.className}` : ""}${item.active ? " is-active" : ""}`}
              onClick={item.onClick}
              aria-current={item.active ? "page" : undefined}
            >
              <Icon name={item.icon} size={16} />
              <span>{item.label}</span>
              {item.count !== undefined ? <span className="nav-item__count">{item.count}</span> : null}
            </button>
          ))}
        </nav>

        <section className="sidebar__groups" aria-label="分组">
          <div className="section-head">
            <button
              type="button"
              className="link-btn section-head__toggle"
              aria-expanded={groupsOpen}
              onClick={() => setGroupsOpen((value) => !value)}
              title={groupsOpen ? "收起分组" : "展开分组"}
            >
              <Icon name={groupsOpen ? "chevronDown" : "chevronRight"} size={12} strokeWidth={2.2} />
              分组
            </button>
            <button
              type="button"
              className="link-btn"
              title="新建一个分组"
              onClick={() => {
                setNameDraft("");
                setEditing({ mode: "create" });
                setGroupsOpen(true);
              }}
            >
              <Icon name="plus" size={12} strokeWidth={2.2} />
              新建
            </button>
          </div>
          {editing ? (
            <form
              className="group-edit"
              onSubmit={(event) => {
                event.preventDefault();
                commitEdit();
              }}
            >
              <input
                ref={nameInputRef}
                className="group-edit__input"
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setEditing(null);
                  }
                }}
                placeholder={
                  editing.mode === "rename"
                    ? "新的分组名（父分组/子项目）"
                    : editing.parent
                      ? `「${editing.parent}」下的子项目名`
                      : "新分组名，例如 Go 学习"
                }
                aria-label={
                  editing.mode === "rename" ? "新的分组名" : editing.parent ? `${editing.parent} 的子项目名` : "新分组名"
                }
                spellCheck={false}
              />
              <button type="submit" className="icon-btn" title="确定" aria-label="确定">
                <Icon name="check" size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="取消"
                aria-label="取消"
                onClick={() => setEditing(null)}
              >
                <Icon name="x" size={14} />
              </button>
            </form>
          ) : null}
          {groupsOpen ? (
            <ul className="group-list">
              {groups.length === 0 ? (
                <li className="empty-hint empty-hint--tiny">还没有分组。建一个，比如「Go 学习」。</li>
              ) : (
                groupTree.flatMap((node) => {
                  const collapsed = collapsedGroups.has(node.group.name.toLowerCase());
                  const rows = [
                    renderGroupRow(node.group, {
                      childCount: node.children.length,
                      collapsed,
                    }),
                  ];
                  if (!collapsed) {
                    for (const child of node.children) rows.push(renderGroupRow(child, { child: true }));
                  }
                  return rows;
                })
              )}
              <li className={`group-row group-row--none${filter.kind === "none" ? " is-active" : ""}`}>
                {hasSubprojects ? <span className="group-row__toggle" aria-hidden="true" /> : null}
                <button type="button" className="group-row__main" onClick={() => onFilter({ kind: "none" })}>
                  <Icon name="folder" size={15} />
                  <span className="group-row__name">未分组</span>
                  <span className="group-row__count">{ungroupedCount}</span>
                </button>
              </li>
            </ul>
          ) : null}
        </section>

        <section className="sidebar__tags" aria-label="标签云">
          <div className="section-head">
            <span>标签</span>
            {activeTag ? (
              <button type="button" className="link-btn" onClick={() => onFilter({ kind: "all" })}>
                清除筛选
              </button>
            ) : null}
          </div>
          {tags.length === 0 ? (
            <p className="empty-hint empty-hint--tiny">正文里写 #标签 就会出现在这里。</p>
          ) : (
            <div className="tag-cloud">
              {visibleTags.map((tag) => (
                <button
                  key={tag.tag}
                  type="button"
                  className={`tag-chip${activeTag === tag.tag ? " is-active" : ""}`}
                  onClick={() => onFilter(activeTag === tag.tag ? { kind: "all" } : { kind: "tag", tag: tag.tag })}
                  title={`${tag.count} 条笔记`}
                  aria-pressed={activeTag === tag.tag}
                >
                  #{tag.tag}
                  <span className="tag-chip__count">{tag.count}</span>
                </button>
              ))}
              {tags.length > TAG_LIMIT ? (
                <button
                  type="button"
                  className="link-btn tag-cloud__more"
                  onClick={() => setShowAllTags((value) => !value)}
                >
                  {showAllTags ? "收起" : `全部 ${tags.length} 个`}
                </button>
              ) : null}
            </div>
          )}
        </section>

        <section className="sidebar__list" aria-label={filterLabel(filter)}>
          <div className="section-head section-head--sticky">
            <span>{trashActive ? "回收站" : filterLabel(filter)}</span>
            {!trashActive && filter.kind === "group" ? (
              <button
                type="button"
                className="link-btn"
                title="把这个分组的笔记按目录顺序连成一篇来读"
                onClick={() => onOpenBook(filter.name)}
              >
                <Icon name="book" size={12} strokeWidth={2.2} />
                连读
              </button>
            ) : null}
            {loading && notes.length > 0 ? <span className="section-head__hint">刷新中…</span> : null}
          </div>
          <div className="sidebar__scroller">{trashActive ? null : renderList()}</div>
        </section>
      </div>

      <footer className="sidebar__foot">
        <button
          type="button"
          className={`backup-entry${backupModifier}`}
          onClick={onOpenBackup}
          title={backupTitle}
          aria-label={`WebDAV 备份：${backupLabel}`}
        >
          <Icon name="cloud" size={15} />
          <span className="backup-entry__text">备份 · {backupLabel}</span>
          <span className="backup-entry__dot" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenTemplates}
          title="笔记模板：新建笔记时预填的小节"
          aria-label="笔记模板"
        >
          <Icon name="template" size={15} />
        </button>
        {onOpenHelp ? (
          <button type="button" className="icon-btn" onClick={onOpenHelp} title="帮助：快捷键速查和使用手册（?）" aria-label="帮助">
            <Icon name="help" size={15} />
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn"
          onClick={onReindex}
          disabled={reindexing}
          title={reindexing ? "正在重建索引…" : `重建索引（共 ${timeline.length} 条笔记）`}
          aria-label="重建索引"
        >
          <Icon name="refresh" size={15} className={reindexing ? "spin" : undefined} />
        </button>
      </footer>
    </aside>
  );
}

/**
 * 列表底部（perf-004）：「已显示 X / 共 Y 篇」+「加载更多」。滚到看得见它就自动加载，
 * 按钮留着给键盘和读屏用户，也给不支持 IntersectionObserver 的环境兜底。
 */
function ListMore({ status, busy, onMore }: { status: string; busy: boolean; onMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onMoreRef = useRef(onMore);
  onMoreRef.current = onMore;
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onMoreRef.current();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="list-more" ref={ref}>
      <span className="list-more__status">{status}</span>
      <button type="button" className="btn btn--small" onClick={onMore} disabled={busy}>
        {busy ? "加载中…" : "加载更多"}
      </button>
    </div>
  );
}

