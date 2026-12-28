/** 计划卡片的纯计算：统计、能否执行、每条的标签。抽出来是为了能直接单测。 */

export type PlanOpView = {
  index: number;
  kind: "create" | "append" | "rewrite" | "edit" | "set_meta" | "move" | "trash";
  path: string;
  title: string;
  add?: number;
  del?: number;
  /** 服务端给的一句话说明（ai-001：改了几处、标签 / 标题 / 分组怎么变） */
  detail?: string;
  /** 合并展开出来的一组动作共用一个 bundle：只能一起勾选 / 取消（fix-202） */
  bundle?: string;
};

/** 勾选 / 取消某一行：同一 bundle 的几行跟着一起变（fix-202：不能只跳过合并的「新建」而照样删掉来源） */
export function toggleSkipped(ops: PlanOpView[], skipped: Set<number>, index: number): Set<number> {
  const target = ops.find((op) => op.index === index);
  const group = target?.bundle ? ops.filter((op) => op.bundle === target.bundle).map((op) => op.index) : [index];
  const next = new Set(skipped);
  const skipping = !skipped.has(index);
  for (const item of group) {
    if (skipping) next.add(item);
    else next.delete(item);
  }
  return next;
}

export type PlanSummary = {
  creates: number;
  rewrites: number;
  appends: number;
  trashes: number;
  total: number;
};

export function planSummary(ops: PlanOpView[]): PlanSummary {
  const summary: PlanSummary = { creates: 0, rewrites: 0, appends: 0, trashes: 0, total: ops.length };
  for (const op of ops) {
    if (op.kind === "create") summary.creates += 1;
    else if (op.kind === "rewrite") summary.rewrites += 1;
    else if (op.kind === "append") summary.appends += 1;
    else if (op.kind === "trash") summary.trashes += 1;
  }
  return summary;
}

/** 卡片顶上的统计：「新建 1 · 局部修改 2 · 移动分组 1」 */
export function planParts(ops: PlanOpView[]): string[] {
  const labels: Array<[PlanOpView["kind"], string]> = [
    ["create", "新建"],
    ["edit", "局部修改"],
    ["rewrite", "改写"],
    ["append", "追加"],
    ["set_meta", "改标题 / 标签"],
    ["move", "移动分组"],
    ["trash", "移入回收站"],
  ];
  return labels
    .map(([kind, label]) => [label, ops.filter((op) => op.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${count}`);
}

/**
 * 能否执行：
 *  - 至少有一条没被跳过；
 *  - 只要还有没被跳过的"移入回收站"，就必须先单独确认（用户要求：删除类动作必须额外审批）。
 */
export function canExecute(ops: PlanOpView[], skipped: Set<number>, trashConfirmed: boolean): boolean {
  const active = ops.filter((op) => !skipped.has(op.index));
  if (active.length === 0) return false;
  if (active.some((op) => op.kind === "trash") && !trashConfirmed) return false;
  return true;
}

/** 卡片每行的主标签：符号 + 笔记标题（fix-206：以前显示的是文件路径；路径在卡片上用小字另行显示） */
export function opLabel(op: PlanOpView): string {
  const mark = op.kind === "create" ? "＋" : op.kind === "trash" ? "✗" : "✎";
  return `${mark} ${op.title || op.path}`;
}

/** 笔记原文去掉开头的文件头（fix-206：「改动前」以前把文件头当正文渲染，和「改动后」的正文对不齐） */
export function bodyOfRaw(raw: string): string {
  const text = raw.replace(/^\uFEFF/, "");
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  return m ? text.slice(m[0].length).replace(/^\r?\n/, "") : text;
}

export function diffLabel(op: PlanOpView): string {
  if (op.kind === "create") return "新建";
  if (op.kind === "trash") return "移入回收站";
  if (op.kind === "move") return "移动分组";
  if (op.kind === "set_meta") return "标题 / 标签";
  const add = op.add ?? 0;
  const del = op.del ?? 0;
  return `+${add} −${del}`;
}
