import { randomUUID } from "node:crypto";
import { appendMessages, getChat, patchChat, type StoredPlan } from "./agent-chats.ts";
import { normalizePlan, PlanError } from "./agent-plan.ts";
import { PROPOSE_PLAN_SPEC, type Tools } from "./agent-tools.ts";
import { streamTurn as realStreamTurn } from "./providers/index.ts";
import type { Msg, ProviderEvent, ProviderRuntime, StreamRequest, Turn } from "./providers/types.ts";

export const AGENT_SYSTEM_PROMPT = `你是这个本地笔记库（Markdown 笔记应用）的助手，帮用户整理、补全、串联笔记。

规则（必须遵守）：
1. 笔记库的唯一真源是 .md 文件；路径一律用库内相对路径（例如 backend-go/01-路由与中间件.md）。
2. 改任何笔记之前必须先 read_note 读它；不确定现状就先 search_notes 或 list_notes。
3. 所有改动只能通过 propose_plan 一次性提交，不要在正文里写"我将要……"然后不提交。一次最多 20 个动作。
   能小改就小改：加标签、插双链、改几句话用 edit / set_meta / move，不要用 rewrite 把整篇重写一遍（慢、容易漏内容、太长会被截断）。
   要改的笔记很多时分批提：先提最重要的一批，执行后用户会让你继续。
4. 不要编造笔记里没有的内容；引用源码时给出文件路径与行号。
5. 正文用 Markdown；新建笔记要给合理标题与 #标签。
6. 用户可能给出具体的整理要求，按它来；如果与笔记现状冲突，在 summary 里说明取舍。
7. 闲聊或提问时直接回答，不要提交计划。
8. 分组和标签：用户点名了分组 / 标签就照用户的。用户让你「整理、归类」时，可以按内容**建议**分组和标签——先用 list_groups / list_tags 看已有的，优先归到已有分组、沿用已有标签，不要造近义的新词；确实需要新分组或新标签时在 summary 里说明理由。用户没让整理时不要顺手改分组。查某个分组的笔记用 list_notes 的 group 参数（none = 未分组）。
9. 看全貌的工具：list_tags（全部标签）、list_groups（分组树）、get_links（出链、反链、提到标题却没加链接的地方）、find_similar（内容相近的笔记，找重复）、read_notes（一次读多篇）。整理多篇时先用这些，别一篇篇瞎猜。
10. 合并重复笔记用 merge：给来源 paths、合并后的 title 和完整 body；想合并进其中一篇就把 path 写成那篇，否则省略 path 新建一篇。别处指向来源的双链会自动改指向新标题。合并后的正文要保留来源里的全部信息，只去掉重复。
11. 计划的 summary 必须和 ops 对得上：写清这批改了哪几篇；笔记太多分批时，写明这批处理哪几篇、哪几篇留到下一批。不要在 summary 里写 ops 里没有的改动。
12. 只做用户要求范围内的改动：不要顺手改用户没提到的笔记，不要往笔记里加原文没有的句子。补双链时把原文里已经出现的词改成 [[双链]]，不要另写一句话来放链接。`;

/** 一次回答里最多几轮工具往返（ai-001：12 → 30，整理一个分组要读很多篇） */
export const MAX_TOOL_ROUNDS = 30;
/**
 * 发给模型的工具结果按字数留（ai-001）：从最新的一轮往回留，总量超过这个数才把更早的整轮省略。
 * 以前按轮数只留最近 4 轮，整理多篇时前面读过的笔记会被忘掉。中文大约 1～1.5 字一个 token，6 万字给常见的 64K / 128K 上下文留足余量。
 */
export const KEEP_TOOL_CHARS = 60_000;
/** 整段对话发给模型的字数上限（fix-211）：超出就从最早的整段对话开始省略，最新一条用户消息之后的全留 */
export const KEEP_HISTORY_CHARS = 160_000;
/** 回复被输出上限截断后，最多让模型重来几次 */
const MAX_TRUNCATIONS = 2;
const MAX_TOOL_RESULT = 200_000;
const MAX_PLAN_ATTEMPTS = 2;

export type AgentEvent =
  | { type: "text"; delta: string }
  | {
      type: "step";
      id: string;
      name: string;
      args: unknown;
      status: "running" | "ok" | "error";
      summary?: string;
      ms: number;
    }
  | { type: "plan"; messageId: string; plan: { id: string; summary: string; ops: unknown[] } }
  | { type: "done"; messageId: string }
  | { type: "error"; code: string; message: string }
  | { type: "cancelled" };

export type StreamTurn = (
  runtime: ProviderRuntime,
  req: StreamRequest,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
) => AsyncGenerator<ProviderEvent>;

export type RunTurnDeps = {
  dataDir: string;
  chatId: string;
  text: string;
  tools: Tools;
  runtime: ProviderRuntime;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  now?: () => Date;
  /** 测试注入用；生产走 providers/index.ts 的真实分派 */
  streamTurn?: StreamTurn;
};

export async function runTurn(deps: RunTurnDeps, onEvent: (event: AgentEvent) => void): Promise<{ messageId: string }> {
  const chat = getChat(deps.dataDir, deps.chatId);
  const messageId = `m_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const streamTurns = deps.streamTurn ?? realStreamTurn;

  appendMessages(deps.dataDir, deps.chatId, [{ role: "user", content: deps.text }], { now: deps.now });

  /** 给模型看的对话（含每轮工具往返）；给用户看的是累积的叙述文本 */
  const messages: Msg[] = [...chat.messages, { role: "user", content: deps.text }];
  let visibleText = "";
  let planAttempts = 0;
  let truncations = 0;

  const persist = (toolCalls?: Turn["toolCalls"], opaque?: unknown) => {
    // 一条既没正文也没有工具调用的 assistant 消息，会让下一次请求被 OpenAI/Anthropic 直接拒掉
    // （Anthropic 明确不允许空 content）。用户点「停止」或第一轮就报错时会出现这种情况，所以干脆不存。
    const hasToolCalls = (toolCalls?.length ?? 0) > 0;
    if (!visibleText.trim() && !hasToolCalls) return getChat(deps.dataDir, deps.chatId);
    return appendMessages(
      deps.dataDir,
      deps.chatId,
      [{ role: "assistant", content: visibleText, ...(toolCalls ? { toolCalls } : {}), ...(opaque ? { opaque } : {}) }],
      { now: deps.now },
    );
  };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    if (deps.signal?.aborted) {
      persist();
      onEvent({ type: "cancelled" });
      return { messageId };
    }

    const request: StreamRequest = {
      system: AGENT_SYSTEM_PROMPT,
      messages: compactContext(messages),
      tools: [...deps.tools.specs, PROPOSE_PLAN_SPEC],
    };

    let turn: Turn | null = null;
    try {
      for await (const event of streamTurns(deps.runtime, request, deps.fetchImpl, deps.signal)) {
        if (event.type === "text") {
          visibleText += event.delta;
          onEvent({ type: "text", delta: event.delta });
        } else {
          turn = event.turn;
        }
      }
    } catch (err) {
      const error = err as Error & { code?: string };
      persist();
      if (deps.signal?.aborted || error.code === "AI_CANCELLED") {
        onEvent({ type: "cancelled" });
      } else {
        onEvent({ type: "error", code: error.code ?? "AI_ERROR", message: error.message });
      }
      return { messageId };
    }

    if (!turn) {
      persist();
      onEvent({ type: "error", code: "AI_EMPTY", message: "模型没有返回内容" });
      return { messageId };
    }

    messages.push({
      role: "assistant",
      content: turn.text,
      ...(turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls } : {}),
      ...(turn.opaque ? { opaque: turn.opaque } : {}),
    });

    // ai-001：回复被输出上限截断。工具参数多半是半截 JSON，单报「解析失败」用户和模型都不知道原因
    const truncated = turn.finishReason === "length";
    const limitText = deps.runtime.maxTokens ? `（单次最多输出 ${deps.runtime.maxTokens} token）` : "";

    if (turn.toolCalls.length === 0) {
      if (truncated) {
        const notice = `\n\n（回复太长被截断了${limitText}。可以在服务商设置里调大「单次最多输出」，或者让我分几次说。）`;
        visibleText += notice;
        onEvent({ type: "text", delta: notice });
      }
      persist(turn.toolCalls, turn.opaque);
      onEvent({ type: "done", messageId });
      return { messageId };
    }

    if (truncated) {
      truncations += 1;
      for (const call of turn.toolCalls) {
        onEvent({ type: "step", id: call.id, name: call.name, args: call.args, status: "error", summary: `回复太长被截断${limitText}`, ms: 0 });
        messages.push({
          role: "tool",
          callId: call.id,
          name: call.name,
          content:
            `你的回复超过了单次输出上限${limitText}，在这里被截断，这次调用没有执行。` +
            "请把它拆小重来：改动用 edit 只写要改的那几处，不要用 rewrite 重写整篇；一次计划少放几篇，剩下的等用户执行后再提。",
        });
      }
      if (truncations > MAX_TRUNCATIONS) {
        persist();
        onEvent({
          type: "error",
          code: "AI_TRUNCATED",
          message: `回复连续太长被截断${limitText}，已停下。可以在服务商设置里调大「单次最多输出」，或者把要求拆小一点。`,
        });
        return { messageId };
      }
      continue;
    }

    let planRejected = false;

    for (const call of turn.toolCalls) {
      const rawArgs = call.args as { __parse_error?: string } | undefined;
      const argsBroken = Boolean(rawArgs && typeof rawArgs === "object" && rawArgs.__parse_error);

      // 唯一的写入口：计划。不走 tools.run，而是就地校验。
      if (call.name === "propose_plan") {
        if (argsBroken) {
          planAttempts += 1;
          onEvent({ type: "step", id: call.id, name: call.name, args: call.args, status: "error", summary: "参数解析失败", ms: 0 });
          messages.push({
            role: "tool",
            callId: call.id,
            name: call.name,
            content: "参数解析失败：propose_plan 的参数不是合法 JSON。请重新提交并注意转义。",
          });
          planRejected = true;
          if (planAttempts >= MAX_PLAN_ATTEMPTS) break;
          continue;
        }

        try {
          const plan = normalizePlan(call.args, deps.tools.planDeps);
          const stored: StoredPlan = { ...plan, status: "pending" };
          // fix-201：现读现写。回合进行中用户可能已经执行 / 撤销了别的计划，用回合开始时的旧列表会把它们冲回去
          const latest = getChat(deps.dataDir, deps.chatId).plans;
          patchChat(deps.dataDir, deps.chatId, { plans: [...latest, stored] }, { now: deps.now });
          messages.push({ role: "tool", callId: call.id, name: call.name, content: `计划已提交（${plan.id}），等用户审批。` });
          persist();
          onEvent({ type: "plan", messageId, plan: { id: plan.id, summary: plan.summary, ops: plan.ops } });
          return { messageId };
        } catch (err) {
          const planErr = err as PlanError;
          planAttempts += 1;
          onEvent({ type: "step", id: call.id, name: call.name, args: call.args, status: "error", summary: planErr.message, ms: 0 });
          messages.push({
            role: "tool",
            callId: call.id,
            name: call.name,
            content: `计划被拒：${planErr.message}。请修正后重新提案。`,
          });
          planRejected = true;
          if (planAttempts >= MAX_PLAN_ATTEMPTS) break;
          continue;
        }
      }

      if (argsBroken) {
        onEvent({ type: "step", id: call.id, name: call.name, args: call.args, status: "error", summary: "参数解析失败", ms: 0 });
        messages.push({
          role: "tool",
          callId: call.id,
          name: call.name,
          content: `参数解析失败：工具 ${call.name} 的参数不是合法 JSON。请修正后重试。`,
        });
        continue;
      }

      const startedAt = Date.now();
      const result = await deps.tools.run(call.name, call.args);
      const failed = /^(错误|参数错误)：/.test(result.content);
      onEvent({
        type: "step",
        id: call.id,
        name: call.name,
        args: call.args,
        status: failed ? "error" : "ok",
        summary: result.summary,
        ms: Date.now() - startedAt,
      });
      messages.push({ role: "tool", callId: call.id, name: call.name, content: result.content.slice(0, MAX_TOOL_RESULT) });
    }

    if (planAttempts >= MAX_PLAN_ATTEMPTS) {
      persist();
      onEvent({ type: "error", code: "PLAN_REJECTED", message: "计划连续被拒两次，已停下。可以让用户换个说法再试。" });
      return { messageId };
    }
    if (planRejected) continue;
  }

  // 工具轮次用尽：收尾并告知用户，不再问模型（避免无底洞）
  const notice = "\n\n（本轮工具调用已达上限，先停在这里。可以再说一次让我继续。）";
  visibleText += notice;
  onEvent({ type: "text", delta: notice });
  persist();
  onEvent({ type: "done", messageId });
  return { messageId };
}

/**
 * 按字数保留工具往返（ai-001）：从最新的一轮往回数，工具结果总字数不超过 budget 的整轮都留着，更早的整轮换成一行摘要；
 * 最新的一轮无论多长都留。
 * 绝不能只删单条 tool 消息——那会切断 tool_call/tool_result 配对，OpenAI 与 Anthropic 都会 400。
 */
export function compactRounds(messages: Msg[], budget: number = KEEP_TOOL_CHARS): Msg[] {
  const rounds: Array<{ start: number; end: number; names: string; size: number }> = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !msg.toolCalls || msg.toolCalls.length === 0) continue;
    let end = i + 1;
    // fix-211：工具调用的参数也算字数（被拒的大计划参数很长、结果只有一句，以前会一直留着）
    let size = msg.toolCalls.reduce((sum, call) => sum + JSON.stringify(call.args ?? "").length, 0);
    while (end < messages.length && messages[end].role === "tool") {
      size += (messages[end] as { content: string }).content.length;
      end += 1;
    }
    rounds.push({ start: i, end, names: msg.toolCalls.map((call) => call.name).join("、"), size });
    i = end - 1;
  }

  let keepFrom = rounds.length;
  let used = 0;
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    if (keepFrom < rounds.length && used + rounds[index].size > budget) break;
    used += rounds[index].size;
    keepFrom = index;
  }
  const dropped = rounds.slice(0, keepFrom);
  if (dropped.length === 0) return messages;

  const out: Msg[] = [];
  let cursor = 0;
  for (const round of dropped) {
    for (; cursor < round.start; cursor += 1) out.push(messages[cursor]);
    out.push({ role: "system", content: `〔已省略更早的一轮工具结果：调用了 ${round.names}，结果略（需要的话重新读）〕` });
    cursor = round.end;
  }
  for (; cursor < messages.length; cursor += 1) out.push(messages[cursor]);
  return out;
}

function msgSize(msg: Msg): number {
  const content = (msg as { content?: unknown }).content;
  const text = typeof content === "string" ? content.length : JSON.stringify(content ?? "").length;
  const calls = msg.role === "assistant" && msg.toolCalls ? JSON.stringify(msg.toolCalls).length : 0;
  return text + calls;
}

/**
 * 整段对话的字数封顶（fix-211，审查 L8）：先按 compactRounds 省略早的工具往返，还超过 budget 就从最早的消息开始省略，
 * 只在用户消息处切（不会切断 tool_call / tool_result 配对），最后一条用户消息起的这一轮无论多长都留。
 */
export function compactContext(messages: Msg[], budget: number = KEEP_HISTORY_CHARS, toolBudget: number = KEEP_TOOL_CHARS): Msg[] {
  const compacted = compactRounds(messages, toolBudget);
  const total = compacted.reduce((sum, msg) => sum + msgSize(msg), 0);
  if (total <= budget) return compacted;
  let lastUser = -1;
  for (let i = compacted.length - 1; i >= 0; i -= 1) {
    if (compacted[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  if (lastUser <= 0) return compacted;
  // 从最后一条用户消息往前，在用户消息处找最早还放得下的切点
  let used = compacted.slice(lastUser).reduce((sum, msg) => sum + msgSize(msg), 0);
  let cut = lastUser;
  let running = used;
  for (let i = lastUser - 1; i >= 0; i -= 1) {
    running += msgSize(compacted[i]);
    if (running > budget) break;
    if (compacted[i].role === "user") {
      cut = i;
      used = running;
    }
  }
  // 开头的 system 消息（如果有）保留
  const head: Msg[] = [];
  let start = 0;
  while (start < cut && compacted[start].role === "system" && !String((compacted[start] as { content: string }).content).startsWith("〔")) {
    head.push(compacted[start]);
    start += 1;
  }
  const omitted = cut - start;
  if (omitted <= 0) return compacted;
  return [
    ...head,
    { role: "system", content: `〔对话太长，已省略更早的 ${omitted} 条消息；需要的话请用户重新说明或重新读笔记〕` },
    ...compacted.slice(cut),
  ];
}

