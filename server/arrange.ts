/**
 * 按模板规整（tpl-002）的服务端：POST /api/ai/arrange { id, template, baseHash }
 *
 * 切块 → 请应用内 AI 只回分配方案 → 校验 → 逐字拼好正文，**不写盘**：
 * 前端先给人看差异，点「应用」才走整篇替换保存（存历史版本，可撤销）。
 * 纯逻辑在 web/src/lib/arrange.ts（前后端共用、单测覆盖）。
 */
import { AiEmptyError } from "./ai.ts";
import { checkCoverage, type Missing } from "../web/src/lib/coverage.ts";
import { loadActiveAi, streamActiveAi, type ActiveAi } from "./ai-runtime.ts";
import { readTemplates } from "./templates.ts";
import {
  ArrangeError,
  arrangeMessages,
  assemble,
  cleanFreeReply,
  freeArrangeMessages,
  normalizeFreeHeadings,
  extractJsonObject,
  parsePlan,
  splitBlocks,
  type ArrangePlan,
  type Block,
} from "../web/src/lib/arrange.ts";
import { findTemplate } from "../web/src/lib/templates.ts";

export type ArrangeMode = "strict" | "free";

export type ArrangeResult = {
  /** strict：原文逐字搬、只分小节（tpl-002）；free：AI 按模板重写（ai-003） */
  mode: ArrangeMode;
  /** free 模式：原文里有、新稿里找不到的硬信息（数字、代码、链接、双链、标签、图片、英文术语） */
  missing: Missing[];
  template: string;
  /** 规整基于的那一版（前端应用前对一下，期间正文改过就不能直接套用） */
  baseHash: string;
  blocks: Block[];
  plan: ArrangePlan;
  body: string;
};

export class ArrangeHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "ArrangeHttpError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** 分配方案很短；给推理型模型留点余量，免得思考把预算吃光 */
const ARRANGE_MIN_TOKENS = 2048;

export type ArrangeInput = {
  dataDir: string;
  note: { title: string; body: string; hash: string };
  templateName: string;
  baseHash?: string;
  mode?: ArrangeMode;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** 记一笔 ai_calls，返回 callId（前端应用后会回报 accept） */
  record?: (model: string, output: string) => number;
};

export async function arrangeNote(input: ArrangeInput): Promise<ArrangeResult & { callId: number | null }> {
  const { note } = input;
  if (input.baseHash && input.baseHash !== note.hash) {
    throw new ArrangeHttpError(409, "CONFLICT", "笔记在别处改过了，请先刷新再规整", { currentHash: note.hash });
  }
  const template = findTemplate(readTemplates(input.dataDir).templates, input.templateName);
  if (!template) throw new ArrangeHttpError(400, "TEMPLATE_MISSING", `模板「${input.templateName}」不存在`);

  const blocks = splitBlocks(note.body, template);
  if (blocks.length === 0) throw new ArrangeHttpError(400, "EMPTY", "正文里除了模板骨架没有别的内容，没有可规整的");
  const free = input.mode === "free";

  const cfg = loadActiveAi(input.dataDir);
  if (!cfg) {
    throw new ArrangeHttpError(503, "AI_UNCONFIGURED", "AI 未配置：请在 AI 服务商设置里填地址、API Key 和模型");
  }
  // 自由整理要输出整篇正文，用服务商的「单次最多输出」；严格模式只回编号，给个下限就够
  const callCfg: ActiveAi = { ...cfg, temperature: Math.min(cfg.temperature, free ? 0.3 : 0.2), maxTokens: Math.max(cfg.maxTokens, ARRANGE_MIN_TOKENS) };
  const messages = free ? freeArrangeMessages(template, note.body, note.title) : arrangeMessages(template, blocks, note.title);

  let reply = "";
  // 在回调里被改写，类型要写宽，免得 TS 把它收窄成 "stop"
  let finish = "stop" as "stop" | "length";
  try {
    for await (const delta of streamActiveAi(callCfg, messages, input.fetchImpl, input.signal, (reason) => (finish = reason))) {
      reply += delta;
    }
  } catch (err) {
    if (err instanceof AiEmptyError) {
      throw new ArrangeHttpError(502, "AI_EMPTY", "模型没给出分配方案，换个模型或调大长度（maxTokens）再试");
    }
    const code = (err as { code?: string }).code ?? "AI_ERROR";
    throw new ArrangeHttpError(code === "AI_CANCELLED" ? 499 : 502, code, (err as Error).message);
  }
  const callId = input.record ? input.record(callCfg.model, reply) : null;

  if (free) {
    // fix-207：输出被截断时半截正文不能当整篇返回（核对只查硬信息，普通段落少了查不出来）
    if (finish === "length") {
      throw new ArrangeHttpError(
        422,
        "ARRANGE_TRUNCATED",
        `模型的输出超过了单次最多输出（${callCfg.maxTokens}）被截断，正文没有改动。可以在 AI 服务商设置里调大「单次最多输出」，或者改用严格模式`,
      );
    }
    let body: string;
    try {
      body = normalizeFreeHeadings(cleanFreeReply(reply), template);
    } catch (err) {
      if (err instanceof ArrangeError) throw new ArrangeHttpError(422, "ARRANGE_INVALID", `${err.message}；正文没有改动，可以重试或换个模型`);
      throw err;
    }
    return {
      mode: "free",
      template: template.name,
      baseHash: note.hash,
      blocks: [],
      plan: { sections: template.sections.map((section) => ({ title: section.title, blocks: [] })), drop: [], other: [] },
      body,
      missing: checkCoverage(note.body, body),
      callId,
    };
  }

  let plan: ArrangePlan;
  try {
    plan = parsePlan(extractJsonObject(reply), template, blocks);
  } catch (err) {
    if (err instanceof ArrangeError) {
      throw new ArrangeHttpError(422, "ARRANGE_INVALID", `${err.message}；正文没有改动，可以重试或换个模型`);
    }
    throw err;
  }
  return { mode: "strict", missing: [], template: template.name, baseHash: note.hash, blocks, plan, body: assemble(template, blocks, plan), callId };
}

export { ArrangeError };
