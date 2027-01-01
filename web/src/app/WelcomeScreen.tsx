import type { TimelineItem } from "../api.ts";
import Icon from "../components/Icon.tsx";
import { filterLabel, type Filter } from "../lib/nav.ts";
import { relativeTime } from "../lib/time.ts";

/**
 * refactor-001：首页（欢迎界面，原来在 App.tsx 里）——问候、四张统计卡片、三个入口、最近更新。
 * 统计在左栏数据第一次加载完之前显示占位（statsReady）。JSX 原样搬过来。
 */
export default function WelcomeScreen({
  timeline,
  statsReady,
  reviewTodo,
  groupCount,
  filter,
  listsError,
  onFilter,
  onOpenCards,
  onCompose,
  onCapture,
  onSearch,
  onOpenNote,
}: {
  timeline: TimelineItem[];
  statsReady: boolean;
  reviewTodo: number | null;
  groupCount: number;
  filter: Filter;
  listsError: string | null;
  onFilter: (filter: Filter) => void;
  onOpenCards: (review: boolean) => void;
  onCompose: () => void;
  onCapture: () => void;
  onSearch: () => void;
  onOpenNote: (id: string) => void;
}) {
  // 时间流按创建时间排序；「最近更新」要按 updated 重新排一次
  const recent = [...timeline].sort((x, y) => (x.updated < y.updated ? 1 : x.updated > y.updated ? -1 : 0)).slice(0, 6);
  const ideaCount = timeline.filter((item) => item.type === "idea").length;
  const hour = new Date().getHours();
  const greeting = hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
  const todayLabel = new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });

  return (
    <section className="welcome">
      <div className="welcome__inner">
        <p className="welcome__kicker">
          <span className="welcome__kicker-dot">
            <Icon name="check" size={11} strokeWidth={2.6} />
          </span>
          Markdown 是唯一真源 · 数据只在本机
        </p>
        <p className="welcome__greet">
          {greeting}，今天是{todayLabel}
        </p>
        <h1>
          记下来，<em>再说整理。</em>
        </h1>
        <p className="welcome__lede">
          左栏是笔记、分组与标签，中间写，右边是双链和 AI。所有内容都保存在 <code>data/notes</code> 里的
          .md 文件中，随时能用别的编辑器打开。
        </p>

        <div className="welcome__stats" aria-busy={!statsReady}>
          <button type="button" className="stat-card" onClick={() => onFilter({ kind: "all" })}>
            <span className="stat-card__label">
              <Icon name="notes" size={14} />
              全部笔记
            </span>
            <span className="stat-card__value">{statsReady ? timeline.length : "—"}</span>
          </button>
          <button
            type="button"
            className="stat-card"
            style={{ ["--stat-tone" as string]: "var(--warn)" }}
            onClick={() => onFilter({ kind: "inbox" })}
          >
            <span className="stat-card__label">
              <Icon name="lightbulb" size={14} />
              收件箱想法
            </span>
            <span className="stat-card__value">{statsReady ? ideaCount : "—"}</span>
          </button>
          <button
            type="button"
            className="stat-card"
            style={{ ["--stat-tone" as string]: "var(--ok)" }}
            onClick={() => onOpenCards(Boolean(reviewTodo))}
            title="知识简卡：今天要复习和新学的张数（Ctrl+Shift+R 开始复习）"
          >
            <span className="stat-card__label">
              <Icon name="zap" size={14} />
              今日复习
            </span>
            <span className="stat-card__value">{statsReady && reviewTodo !== null ? reviewTodo : "—"}</span>
          </button>
          <div
            className="stat-card"
            style={{ ["--stat-tone" as string]: "var(--accent)" }}
          >
            <span className="stat-card__label">
              <Icon name="folder" size={14} />
              分组
            </span>
            <span className="stat-card__value">{statsReady ? groupCount : "—"}</span>
          </div>
        </div>

        <div className="welcome__actions">
          <button type="button" className="action-card action-card--primary" onClick={onCompose}>
            <span className="action-card__icon">
              <Icon name="plus" size={18} strokeWidth={2.2} />
            </span>
            <span className="action-card__title">新建笔记</span>
            <span className="action-card__desc">从一个标题开始，Markdown 实时预览</span>
            <kbd>Ctrl N</kbd>
          </button>
          <button
            type="button"
            className="action-card action-card--capture"
            onClick={onCapture}
          >
            <span className="action-card__icon">
              <Icon name="zap" size={18} />
            </span>
            <span className="action-card__title">快速捕获</span>
            <span className="action-card__desc">一闪而过的想法先丢进收件箱</span>
            <kbd>Ctrl ⇧ Space</kbd>
          </button>
          <button type="button" className="action-card" onClick={onSearch}>
            <span className="action-card__icon">
              <Icon name="search" size={18} />
            </span>
            <span className="action-card__title">全文搜索</span>
            <span className="action-card__desc">标题、正文、标签一起搜</span>
            <kbd>Ctrl K</kbd>
          </button>
        </div>

        {!statsReady ? null : recent.length > 0 ? (
          <div className="welcome__recent">
            <h2>
              最近更新
              <span>{filterLabel(filter)}</span>
            </h2>
            <ul>
              {recent.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="welcome__recentitem"
                    onClick={() => onOpenNote(item.id)}
                  >
                    <span className="welcome__recenthead">
                      <Icon name={item.type === "idea" ? "lightbulb" : "notes"} size={15} />
                      <span className="welcome__recenttitle">{item.title || "未命名"}</span>
                    </span>
                    <span className="welcome__recentmeta">
                      {item.type === "idea" ? <span className="badge badge--idea">idea</span> : null}
                      <Icon name="clock" size={11} />
                      {relativeTime(item.updated)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="welcome__empty">
            <Icon name="lightbulb" size={18} />
            还没有笔记。新建一条，或者按 Ctrl+Shift+Space 先把想法收进收件箱。
          </p>
        )}

        {listsError ? (
          <p className="welcome__error" role="alert">
            加载失败：{listsError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
