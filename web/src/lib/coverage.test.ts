import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCoverage, extractFacts, restoreMissing } from "./coverage.ts";

const ORIGINAL = [
  "Go 的 context 用来传取消信号，见 [[并发模式]] 和 https://go.dev/blog/context 。",
  "",
  "超时设 30 秒，重试 3 次，成功率 99.5%，版本 1.21.3。#go #并发",
  "",
  "用 `WithTimeout` 包一层：",
  "",
  "```go",
  "ctx, cancel := context.WithTimeout(parent, 30*time.Second)",
  "defer cancel()",
  "```",
  "",
  "![[流程图.png|300]] 第 1 步先取消，#1 是编号。",
].join("\n");

test("extractFacts：代码块、行内代码、链接、双链、图片、标签、数字（两位以上 / 小数 / 百分比）、英文术语；单个数字和 #1 编号不算", () => {
  const facts = extractFacts(ORIGINAL);
  const by = (kind: string) => facts.filter((fact) => fact.kind === kind).map((fact) => fact.text);
  assert.deepEqual(by("code"), ["ctx, cancel := context.WithTimeout(parent, 30*time.Second)\ndefer cancel()"]);
  assert.deepEqual(by("inline-code"), ["WithTimeout"]);
  assert.deepEqual(by("url"), ["https://go.dev/blog/context"]);
  assert.deepEqual(by("wikilink"), ["并发模式"]);
  assert.deepEqual(by("image"), ["流程图.png"]);
  assert.deepEqual(by("tag"), ["#go", "#并发"]);
  assert.deepEqual(by("number"), ["30", "99.5%", "1.21.3"]);
  assert.deepEqual(by("term"), ["context"], "Go 只有两个字母，不算术语");
});

test("checkCoverage：改写了措辞但硬信息都在 → 没缺；不分大小写、不计空白；双链只看目标（加了别名也算在）", () => {
  const rewritten = [
    "## 背景",
    "",
    "GO 里 CONTEXT 负责传递取消。参考 [[并发模式|并发]]、https://go.dev/blog/context",
    "",
    "## 要点",
    "",
    "- 超时 30 秒、重试 3 次，成功率 99.5%，版本 1.21.3 #go #并发",
    "- `WithTimeout`：",
    "",
    "```go",
    "ctx, cancel := context.WithTimeout(parent,   30*time.Second)",
    "defer cancel()",
    "```",
    "",
    "![[流程图.png]]",
  ].join("\n");
  assert.deepEqual(checkCoverage(ORIGINAL, rewritten), []);
});

test("checkCoverage：丢了的列出来，并带上原文里含有它的那一段", () => {
  const rewritten = "## 背景\n\nGo 的 context 用来传取消信号，见 [[并发模式]] 和 https://go.dev/blog/context 。\n";
  const missing = checkCoverage(ORIGINAL, rewritten);
  const kinds = missing.map((item) => `${item.kind}:${item.text.split("\n")[0]}`);
  assert.ok(kinds.includes("number:99.5%"), kinds.join(" | "));
  assert.ok(kinds.includes("code:ctx, cancel := context.WithTimeout(parent, 30*time.Second)"));
  assert.ok(kinds.includes("image:流程图.png"));
  assert.ok(kinds.includes("tag:#并发"));
  assert.equal(missing.find((item) => item.text === "99.5%")!.source, "超时设 30 秒，重试 3 次，成功率 99.5%，版本 1.21.3。#go #并发");
  assert.match(missing.find((item) => item.kind === "code")!.source, /^```go\n[\s\S]*```$/);
});

test("restoreMissing：含缺失内容的原文段落（去重、按顺序）补到「其他」小节末尾；没有「其他」就在最后加；补完再核对不缺", () => {
  const rewritten = "## 背景\n\nGo 的 context 用来传取消信号，见 [[并发模式]] 和 https://go.dev/blog/context 。\n\n## 其他\n\n原来就在其他里的。\n\n## 附录\n\n附录内容\n";
  const missing = checkCoverage(ORIGINAL, rewritten);
  const restored = restoreMissing(rewritten, missing);
  assert.deepEqual(checkCoverage(ORIGINAL, restored), []);
  const other = restored.slice(restored.indexOf("## 其他"), restored.indexOf("## 附录"));
  assert.ok(other.startsWith("## 其他\n\n原来就在其他里的。\n\n超时设 30 秒"), other);
  assert.equal((restored.match(/超时设 30 秒/g) ?? []).length, 1, "同一段只补一次");
  assert.ok(restored.trimEnd().endsWith("附录内容"));

  const noOther = restoreMissing("## 背景\n\n短\n", [{ kind: "number", text: "42", source: "答案是 42" }]);
  assert.equal(noOther, "## 背景\n\n短\n\n## 其他\n\n答案是 42\n");
  assert.equal(restoreMissing("不变\n", []), "不变\n");
});

test("checkCoverage（fix-207）：数字和英文术语按词边界核对：12 不算在 1200 里、map 不算在 mapping 里", () => {
  const original = "超时 12 秒，用 map 存。";
  const missing = checkCoverage(original, "超时 1200 秒，用 mapping 存。").map((item) => item.text);
  assert.deepEqual(missing.sort(), ["12", "map"].sort());
  assert.deepEqual(checkCoverage(original, "超时 12 秒（map）。"), []);
});

test("restoreMissing（fix-207）：找「其他」小节的结尾时跳过代码块里的 # 注释", () => {
  const body = "## 其他\n\n```py\n# 这是注释不是标题\nx = 1\n```\n\n## 附录\n\n尾";
  const out = restoreMissing(body, [{ kind: "number", text: "42", source: "答案 42", at: 0 }]);
  assert.ok(out.indexOf("答案 42") < out.indexOf("## 附录") && out.indexOf("答案 42") > out.indexOf("x = 1"), out);
});
