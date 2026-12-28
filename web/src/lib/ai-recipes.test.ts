import { test } from "node:test";
import assert from "node:assert/strict";
import { GROUP_PLACEHOLDER, NOTE_PLACEHOLDER, RECIPES, recipePrompt } from "./ai-recipes.ts";

test("三个配方都有按钮文字和说明", () => {
  assert.deepEqual(RECIPES.map((recipe) => recipe.label), ["理顺这一篇", "整理这个分组", "补标签和双链"]);
  for (const recipe of RECIPES) assert.ok(recipe.hint.length > 0);
});

test("有当前笔记：带上标题和路径；点名该用的工具和动作", () => {
  const target = { path: "go/ctx.md", title: "context", group: "Go 学习" };
  const tidy = recipePrompt("tidy-note", target);
  assert.match(tidy, /《context》（go\/ctx\.md）/);
  assert.match(tidy, /read_note/);
  assert.match(tidy, /edit/);
  assert.match(tidy, /不丢任何信息/);

  const group = recipePrompt("organize-group", target);
  assert.match(group, /整理分组「Go 学习」/);
  for (const word of ["list_notes", "read_notes", "find_similar", "list_groups", "list_tags", "merge", "move", "set_meta"]) {
    assert.ok(group.includes(word), word);
  }

  const links = recipePrompt("tags-links", target);
  for (const word of ["get_links", "list_tags", "search_notes", "edit", "tags"]) assert.ok(links.includes(word), word);
  // fix-210：同一篇写成一条 edit（顺带 tags），不再让模型对同一篇写 set_meta + edit 两条
  assert.match(links, /这一篇写成一条 edit/);
  assert.equal(links.includes("set_meta"), false);
  assert.match(links, /不要改写正文/);
});

test("整理有分组的：顺带看未分组里属于这个分组的（ai-006）；要求 summary 写清改了哪几篇、留到下一批的（ai-007）", () => {
  const prompt = recipePrompt("organize-group", { path: "go/ctx.md", title: "context", group: "Go 学习" });
  assert.match(prompt, /再用 list_notes（group 传 "none"）看一眼未分组的笔记/);
  assert.match(prompt, /未分组里属于这个分组的也 move 进来/);
  assert.match(prompt, /可以合并进其中一篇/);
  assert.match(prompt, /写明哪几篇留到下一批/);
});

test("当前笔记没分组：整理的是未分组的笔记（list_notes 传 none）", () => {
  const prompt = recipePrompt("organize-group", { path: "a.md", title: "a", group: null });
  assert.match(prompt, /^整理未分组的笔记/);
  assert.match(prompt, /group 传 "none"/);
});

test("对话页里没有当前笔记：用占位，让人自己换", () => {
  assert.ok(recipePrompt("tidy-note").includes(NOTE_PLACEHOLDER));
  assert.ok(recipePrompt("tags-links").includes(NOTE_PLACEHOLDER));
  assert.ok(recipePrompt("organize-group").includes(GROUP_PLACEHOLDER));
});
