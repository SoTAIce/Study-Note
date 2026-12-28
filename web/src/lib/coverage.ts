/**
 * 自由整理的「丢没丢内容」核对（ai-003），前后端共用、纯函数。
 *
 * 自由整理允许 AI 拆段、理顺语句、补小标题，字面会变，所以不能逐字比。
 * 这里只核对「改写也不该丢」的硬信息：代码块、行内代码、网址、[[双链]]、图片、#标签、数字、英文术语。
 * 原文里有、新稿里找不到的，列出来给人看，并能一键把含有它们的原文段落补到「其他」小节。
 */
import { OTHER_SECTION } from "./templates.ts";

export type FactKind = "code" | "inline-code" | "url" | "wikilink" | "image" | "tag" | "number" | "term";

export type Fact = { kind: FactKind; text: string };

export type Missing = Fact & {
  /** 原文里含有它的那一段（补回时用） */
  source: string;
  /** 那一段是原文的第几段（补回时按原文顺序排）；找不到时没有 */
  at?: number;
};

export const FACT_LABELS: Record<FactKind, string> = {
  code: "代码块",
  "inline-code": "行内代码",
  url: "链接",
  wikilink: "双链",
  image: "图片",
  tag: "标签",
  number: "数字",
  term: "英文术语",
};

/** 比较用：去掉首尾空白，连续空白合成一个，小写 */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** 去掉代码块、行内代码、网址、链接语法后剩下的正文（数字、标签、术语在这里面找，免得重复计） */
function plainOf(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/!\[\[[^\]]*\]\]/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s)>\]）」]+/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

/** 原文里所有「不该丢」的硬信息（去重，保持出现顺序） */
export function extractFacts(markdown: string): Fact[] {
  const out: Fact[] = [];
  const seen = new Set<string>();
  const add = (kind: FactKind, text: string) => {
    const value = text.trim();
    if (!value) return;
    const key = `${kind}\u0000${squash(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, text: value });
  };

  for (const m of markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) add("code", m[1]);
  const noFences = markdown.replace(/```[\s\S]*?```/g, " ");
  for (const m of noFences.matchAll(/`([^`\n]+)`/g)) add("inline-code", m[1]);
  for (const m of noFences.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) add("image", m[1]);
  for (const m of noFences.matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g)) add("image", m[1]);
  for (const m of noFences.replace(/!\[\[[^\]]*\]\]/g, " ").matchAll(/\[\[([^\]|#]+)/g)) add("wikilink", m[1]);
  for (const m of noFences.matchAll(/https?:\/\/[^\s)>\]）」]+/g)) {
    // 图片地址已经按图片算了
    if (!out.some((fact) => fact.kind === "image" && fact.text === m[0])) add("url", m[0].replace(/[.,;:，。；：]+$/, ""));
  }

  const plain = plainOf(markdown);
  for (const m of plain.matchAll(/(^|[\s(（[【，。、；:：>])#([\p{Script=Han}\p{L}\p{N}_/-]+)/gu)) {
    const tag = m[2].replace(/[-/]+$/, "");
    // 「#1」这种是编号不是标签
    if (tag && !/^\d+$/.test(tag)) add("tag", `#${tag}`);
  }
  // 数字：两位以上、带小数点或百分号的才算（列表编号、「第 1 步」这种单个数字不算）
  for (const m of plain.matchAll(/(?<![\p{L}\p{N}.])(\d+(?:\.\d+)?%|\d+(?:\.\d+)+|\d{2,})(?![\p{L}\p{N}])/gu)) add("number", m[1]);
  // 英文术语：三个字母以上的词（含驼峰、下划线、连字符），常见虚词不算
  for (const m of plain.matchAll(/(?<![\p{L}\p{N}_])([A-Za-z][A-Za-z0-9_-]{2,})(?![\p{L}\p{N}_])/gu)) {
    if (!STOP_WORDS.has(m[1].toLowerCase())) add("term", m[1]);
  }
  return out;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "was", "one", "our", "out", "has", "have", "with",
  "this", "that", "from", "they", "will", "would", "there", "their", "what", "about", "which", "when", "your", "into",
  "than", "then", "them", "these", "some", "only", "also", "just", "more", "most", "such", "very", "its", "use", "used",
]);

/** 新稿里有没有这条（只看字面，不分大小写、不计空白差异；双链和图片只看目标） */
function present(fact: Fact, rewritten: string, squashed: string): boolean {
  if (fact.kind === "wikilink") {
    const target = squash(fact.text);
    return [...rewritten.matchAll(/\[\[([^\]|#]+)/g)].some((m) => squash(m[1]) === target);
  }
  const needle = squash(fact.text);
  if (fact.kind === "number" || fact.kind === "term") {
    // 按词边界找（fix-207）：原文的 12 被删了，新稿里有 1200 不算「还在」；map 也不能算在 mapping 里
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const edge = fact.kind === "number" ? "[\\d.]" : "[\\p{L}\\p{N}_]";
    return new RegExp(`(?<!${edge})${escaped}(?!${fact.kind === "number" ? "\\d" : edge})`, "u").test(squashed);
  }
  return squashed.includes(needle);
}

/** 原文按空行切段（代码块整块算一段），用来找「含有它的那一段」 */
function paragraphs(markdown: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && !line.trim()) {
      if (current.length) out.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length) out.push(current.join("\n"));
  return out;
}

/** 原文里有、新稿里找不到的硬信息 */
export function checkCoverage(original: string, rewritten: string): Missing[] {
  const squashed = squash(rewritten);
  const paras = paragraphs(original);
  const out: Missing[] = [];
  for (const fact of extractFacts(original)) {
    if (present(fact, rewritten, squashed)) continue;
    const needle = squash(fact.text);
    const at = paras.findIndex((para) => squash(para).includes(needle));
    out.push(at >= 0 ? { ...fact, source: paras[at], at } : { ...fact, source: fact.text });
  }
  return out;
}

/**
 * 一键补回：把含有缺失内容的原文段落（去重、按原文顺序）补到「其他」小节末尾；
 * 新稿里没有「其他」小节就在最后加一个。
 */
export function restoreMissing(body: string, missing: Missing[]): string {
  const sources: string[] = [];
  const ordered = [...missing].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER));
  for (const item of ordered) if (!sources.includes(item.source)) sources.push(item.source);
  if (sources.length === 0) return body;
  const addition = sources.join("\n\n");
  const lines = body.replace(/\s+$/, "").split("\n");
  const head = lines.findIndex((line) => line.trim() === `## ${OTHER_SECTION}`);
  if (head < 0) return `${lines.join("\n")}\n\n## ${OTHER_SECTION}\n\n${addition}\n`;
  let end = lines.length;
  let fence: string | null = null;
  for (let i = head + 1; i < lines.length; i += 1) {
    // 代码块里的「# 注释」不是标题（fix-207）
    const marker = lines[i].match(/^\s*(```|~~~)/)?.[1];
    if (marker && (fence === null || fence === marker)) {
      fence = fence === null ? marker : null;
      continue;
    }
    if (fence) continue;
    if (/^#{1,2}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, end).join("\n").replace(/\s+$/, "");
  const after = lines.slice(end).join("\n");
  return `${before}\n\n${addition}\n${after ? `\n${after}\n` : ""}`;
}
