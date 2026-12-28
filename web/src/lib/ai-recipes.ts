/**
 * 三个「整理配方」（ai-002）：点一下就带着写好的要求去 AI 对话页开始整理。
 * 右栏 AI 里点：带上当前笔记的路径 / 分组，开一个新对话直接发送；
 * AI 对话页输入框上方点：把要求填进输入框，【】里的占位让人自己换成笔记标题或分组名。
 * 要求里点名了该用哪些工具和动作（list_tags、find_similar、edit、merge……），模型不用自己摸索。
 */
export type RecipeId = "tidy-note" | "organize-group" | "tags-links";

export type Recipe = { id: RecipeId; label: string; hint: string };

export const RECIPES: readonly Recipe[] = [
  { id: "tidy-note", label: "理顺这一篇", hint: "把乱记的理成小标题 + 要点，不丢内容" },
  { id: "organize-group", label: "整理这个分组", hint: "读完整个分组，提出归类、合并重复、补标签的计划" },
  { id: "tags-links", label: "补标签和双链", hint: "沿用已有标签，加上漏掉的 [[双链]]，不改写正文" },
];

export type RecipeTarget = {
  /** 笔记库内相对路径；对话页里没有当前笔记时为空 */
  path?: string;
  title?: string;
  /** 当前笔记的分组；null 表示未分组 */
  group?: string | null;
};

/** 对话页里填进输入框时用的占位 */
export const NOTE_PLACEHOLDER = "【笔记标题】";
export const GROUP_PLACEHOLDER = "【分组名】";

function noteRef(target: RecipeTarget): string {
  if (target.path) return `《${target.title || target.path}》（${target.path}）`;
  return `《${NOTE_PLACEHOLDER}》（先用 search_notes 按标题找到它）`;
}

export function recipePrompt(id: RecipeId, target: RecipeTarget = {}): string {
  if (id === "tidy-note") {
    return [
      `理顺这一篇：${noteRef(target)}。`,
      "先 read_note 读全文，再把它理成结构清楚的笔记：有小标题、要点，必要时加一个例子。",
      "要求：不丢任何信息、数字、代码、链接、[[双链]] 和 #标签，不编造原文没有的内容。",
      "只需要局部调整就用 edit；结构要大动才用 rewrite。",
      "顺便用 list_tags 看看要不要补标签（沿用已有的，用同一条 edit 带上 tags）。",
    ].join("\n");
  }
  if (id === "organize-group") {
    const ungrouped = target.path !== undefined && !target.group;
    const where = ungrouped ? "未分组的笔记" : `分组「${target.group || GROUP_PLACEHOLDER}」`;
    const listing = ungrouped ? 'list_notes（group 传 "none"）' : `list_notes（group 传「${target.group || GROUP_PLACEHOLDER}」）`;
    return [
      `整理${where}：`,
      `1. 先用 ${listing} 列出来，再用 read_notes 分批读完；${ungrouped ? "" : "再用 list_notes（group 传 \"none\"）看一眼未分组的笔记，有明显属于这个分组的也一并考虑；"}`,
      `2. 用 find_similar${ungrouped ? "（逐篇给 path）" : "（给 group）"} 找内容重复的，用 list_groups、list_tags 看已有的分组和标签；`,
      `3. 提一个计划：重复的用 merge 合成一篇（保留全部信息，可以合并进其中一篇）；放错地方的用 move 归到合适的已有分组${ungrouped ? "" : "，未分组里属于这个分组的也 move 进来"}；缺标签的用 set_meta 补（沿用已有标签）。`,
      "同一篇的改动写在同一条里；被合并的笔记不用再单独改。",
      "summary 里写清这批改了哪几篇、为什么；笔记太多就先处理最重要的一批，并写明哪几篇留到下一批，执行后我再让你继续。",
    ].join("\n");
  }
  return [
    `给 ${noteRef(target)} 补标签和双链：`,
    "1. read_note 读全文；list_tags 看已有标签；",
    "2. get_links 看它的反链，以及别的笔记里提到它的标题却没加链接的地方；",
    "3. 它正文里提到的概念，用 search_notes 查有没有对应的笔记。",
    "然后提计划：这一篇写成一条 edit——edits 把提到的概念改成 [[双链]]，tags 给补好的完整标签列表（沿用已有的）；别的笔记里没加链接的提及，也各用一条 edit 改成指向它的 [[双链]]。",
    "只做这两件事，不要改写正文的其他内容。",
  ].join("\n");
}
