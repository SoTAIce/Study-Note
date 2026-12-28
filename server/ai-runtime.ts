/**
 * 应用内 AI（右栏 AI、按模板规整、生成模板）用哪个模型（ai-001）：统一用「服务商」配置里当前选中的那个。
 *
 * 以前这几个功能读旧的「AI 网关」配置（config.json 顶层 baseUrl / apiKey / model），AI 对话页读服务商配置，
 * 两边要分别配，规整还用不上服务商里配的好模型。现在都走 loadProviders + runtimeOf：
 * - 没保存过服务商时，loadProviders 会把旧的 AI 网关配置当成一个服务商（「沿用原有 AI 配置」），老用户不用重配；
 * - OpenAI 兼容的服务商继续走 streamAi（带网络重试、中途断开保留已生成的部分）；Anthropic / Gemini 走各自的适配器。
 */
import { AiEmptyError, DEFAULT_AI, streamAi, type AiConfig, type ChatMessage, type FinishReason } from "./ai.ts";
import { loadProviders, runtimeOf, streamTurn } from "./providers/index.ts";
import type { Msg, ProviderKind } from "./providers/types.ts";

export type ActiveAi = AiConfig & { kind: ProviderKind; label: string };

/** 当前选中的服务商；没配好（没地址、没 Key、没模型）返回 null */
export function loadActiveAi(dataDir: string): ActiveAi | null {
  const providers = loadProviders(dataDir);
  try {
    const runtime = runtimeOf(providers);
    const item = providers.items.find((entry) => entry.id === providers.activeId);
    return {
      kind: runtime.kind,
      label: item?.label ?? runtime.model,
      baseUrl: runtime.baseUrl,
      apiKey: runtime.apiKey,
      model: runtime.model,
      temperature: DEFAULT_AI.temperature,
      maxTokens: runtime.maxTokens ?? DEFAULT_AI.maxTokens,
    };
  } catch {
    return null;
  }
}

/** 只要文字、不要工具的一次生成：逐块产出正文增量 */
export async function* streamActiveAi(
  cfg: ActiveAi,
  messages: ChatMessage[],
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  /** 生成结束时告诉调用方是正常写完还是被输出上限截断（fix-207） */
  onFinish?: (reason: FinishReason) => void,
): AsyncGenerator<string> {
  if (cfg.kind === "openai") {
    yield* streamAi(cfg, messages, fetchImpl, signal, onFinish);
    return;
  }
  const system = messages.filter((msg) => msg.role === "system").map((msg) => msg.content).join("\n\n");
  const rest: Msg[] = messages.filter((msg) => msg.role !== "system").map((msg) => ({ role: "user", content: msg.content }));
  let produced = false;
  for await (const event of streamTurn(
    { kind: cfg.kind, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model, maxTokens: cfg.maxTokens },
    { system, messages: rest, tools: [] },
    fetchImpl,
    signal,
  )) {
    if (event.type === "text" && event.delta) {
      produced = true;
      yield event.delta;
    } else if (event.type === "done") {
      onFinish?.(event.turn.finishReason === "length" ? "length" : "stop");
    }
  }
  if (!produced) throw new AiEmptyError();
}
