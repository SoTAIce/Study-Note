import { test } from "node:test";
import assert from "node:assert/strict";
import { bodyOfRaw, canExecute, diffLabel, opLabel, planParts, planSummary, toggleSkipped } from "./plan-view.ts";

const OPS = [
  { index: 0, kind: "create" as const, path: "新建.md", title: "新建" },
  { index: 1, kind: "rewrite" as const, path: "改写.md", title: "改写" },
  { index: 2, kind: "append" as const, path: "追加.md", title: "追加" },
  { index: 3, kind: "trash" as const, path: "清理.md", title: "清理" },
];

test("统计各动作数量", () => {
  assert.deepEqual(planSummary(OPS), { creates: 1, rewrites: 1, appends: 1, trashes: 1, total: 4 });
});

test("有 trash 且未确认时不能执行", () => {
  assert.equal(canExecute(OPS, new Set(), false), false);
});

test("确认后可以执行", () => {
  assert.equal(canExecute(OPS, new Set(), true), true);
});

test("全部跳过时不能执行", () => {
  assert.equal(canExecute(OPS, new Set([0, 1, 2, 3]), true), false);
});

test("没有 trash 时不需要额外确认", () => {
  const noTrash = OPS.filter((op) => op.kind !== "trash");
  assert.equal(canExecute(noTrash, new Set(), false), true);
});

test("跳过所有 trash 后也不再需要确认", () => {
  assert.equal(canExecute(OPS, new Set([3]), false), true);
});

test("动作标签带符号与文件名", () => {
  // fix-206：主标签显示笔记标题（路径在卡片上另行用小字显示）；没有标题时退回路径
  assert.equal(opLabel(OPS[0]), "＋ 新建");
  assert.equal(opLabel(OPS[1]), "✎ 改写");
  assert.equal(opLabel(OPS[2]), "✎ 追加");
  assert.equal(opLabel(OPS[3]), "✗ 清理");
  assert.equal(opLabel({ ...OPS[1], title: "" }), "✎ 改写.md");
});

test("ai-001 新动作：统计里分开列，不算进回收站、不需要删除确认；差异标签", () => {
  const ops = [
    { index: 0, kind: "edit" as const, path: "a.md", title: "a", add: 2, del: 1, detail: "改了 2 处" },
    { index: 1, kind: "set_meta" as const, path: "b.md", title: "b" },
    { index: 2, kind: "move" as const, path: "c.md", title: "c" },
    { index: 3, kind: "edit" as const, path: "d.md", title: "d", add: 1, del: 1 },
  ];
  assert.deepEqual(planParts(ops), ["局部修改 2", "改标题 / 标签 1", "移动分组 1"]);
  assert.equal(planSummary(ops).trashes, 0);
  assert.equal(canExecute(ops, new Set(), false), true);
  assert.deepEqual(ops.map(diffLabel), ["+2 −1", "标题 / 标签", "移动分组", "+1 −1"]);
  assert.deepEqual(planParts(OPS), ["新建 1", "改写 1", "追加 1", "移入回收站 1"]);
});

test("合并展开的一组只能一起勾选 / 取消（fix-202）；不在组里的照常单独切换", () => {
  const ops = [
    { index: 0, kind: "create" as const, path: "合并.md", title: "合并", bundle: "merge-1" },
    { index: 1, kind: "trash" as const, path: "甲.md", title: "甲", bundle: "merge-1" },
    { index: 2, kind: "trash" as const, path: "乙.md", title: "乙", bundle: "merge-1" },
    { index: 3, kind: "edit" as const, path: "引用.md", title: "引用", bundle: "merge-1" },
    { index: 4, kind: "set_meta" as const, path: "别的.md", title: "别的" },
  ];
  const skipped = toggleSkipped(ops, new Set(), 0);
  assert.deepEqual([...skipped].sort(), [0, 1, 2, 3], "取消「新建」就整组取消");
  assert.deepEqual([...toggleSkipped(ops, skipped, 2)].sort(), [], "勾回任意一行就整组勾回");
  assert.deepEqual([...toggleSkipped(ops, new Set(), 4)], [4]);
});

test("bodyOfRaw（fix-206）：去掉文件头只留正文；没有文件头、文件头没闭合时原样", () => {
  assert.equal(bodyOfRaw("---\ntitle: A\ntags: [x]\n---\n\n正文\n"), "正文\n");
  assert.equal(bodyOfRaw("---\r\ntitle: A\r\n---\r\n正文"), "正文");
  assert.equal(bodyOfRaw("没有文件头\n---\n"), "没有文件头\n---\n");
  assert.equal(bodyOfRaw("---\ntitle: 没闭合\n正文"), "---\ntitle: 没闭合\n正文");
});
