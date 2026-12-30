/**
 * 推理委托：把 pi 的请求转给 MaaS 网关（T2 鉴权 + 会话头），失败换成能行动的中文提示。
 *
 * 不自己写 SSE 解析：改掉 baseUrl（补协议路径前缀）、apiKey（换 T2）、headers（x-session-id 与 x-mm-*）
 * 三件事后，交给宿主 pi-ai 内置的协议实现（compat 桥在本文件末尾，原 pi-ai.ts 并入；它是本插件唯一依赖的 pi 内部模块面，compat 入口被删那天只需换顶部 import 为 api/*.lazy 直接路径）。
 *
 * 429 限流（账号+模型的 60s 滑窗）在尚未吐字时按 body 里的 retry_after 退避重试；
 * pi 自己的两层重试都读不到这个值（只读 Retry-After 响应头），所以这一层必须自己写。
 */

import {
  anthropicMessagesApi,
  createAssistantMessageEventStream,
  googleGenerativeAIApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";

import { CONFIG, log } from "./config.ts";
import { apiForModel } from "./catalog.ts";
import { friendlyError, isAuthFailure, parseRateLimit, redact } from "./http.ts";
import {
  acquireQuotaSlot,
  acquireT2,
  invalidateT2,
  maasHeaders,
  noteAccountRateLimit,
  rateLimitKey,
  turnTransportContext,
} from "./maas.ts";
import type {
  AssistantEventStream,
  PiModel,
  StreamOptions,
  TranscriptContext,
} from "./types.ts";

/**
 * MaaS 各协议的实际路径：openai 系在 `/v1/...`，anthropic 的 SDK 自己补 `/v1/messages`。
 * shortcut: 前缀按协议写死；实测若 404，用 QWENWORK_BASE_SUFFIX 纠正，不必改码。
 */
function delegateBaseUrl(maasBase: string, api: string): string {
  if (CONFIG.baseSuffix !== "") return maasBase;
  return api === "openai-completions" || api === "openai-responses" ? `${maasBase}/v1` : maasBase;
}

function errorTextOf(event: Record<string, unknown>): string {
  const error = event.error as { errorMessage?: unknown } | undefined;
  return typeof error?.errorMessage === "string"
    ? error.errorMessage
    : redact(JSON.stringify(event), 300);
}

export async function streamQwenwork(
  model: PiModel,
  context: TranscriptContext,
  options: StreamOptions = {},
): Promise<AssistantEventStream> {
  const api = apiForModel(model.id) ?? (supportsApi(model.api) ? model.api : "openai-completions");
  if (!supportsApi(api)) {
    return errorStream(model, `千问办公暂不支持该模型的协议「${api}」，请换模型或在目录里排除它。`);
  }
  const t1 = options.apiKey;
  if (typeof t1 !== "string" || t1 === "") {
    return errorStream(model, "未连接千问办公：先执行 /login qwenwork 完成授权。");
  }

  const delegate = streamFor(api);
  const run = (refresh: boolean) =>
    acquireT2({ t1, sessionId: options.sessionId, refresh, signal: options.signal, fetchImpl: options.fetch }).then(
      (t2) => {
        const url = delegateBaseUrl(t2.baseUrl, api);
        log("delegate", api, url, `session=${t2.sessionId.slice(0, 8)}`);
        return delegate(
          { ...model, provider: model.provider ?? "qwenwork", api, baseUrl: url },
          context,
          {
            // 必须整体透传：pi-ai 的档位读的是 options.reasoning（转成 reasoning_effort），
            // 改成白名单式重建 options 漏掉它就会静默失去思考档控制
            ...options,
            apiKey: t2.access,
            headers: {
              ...maasHeaders({ sessionId: t2.sessionId, ...turnTransportContext(t2.sessionId) }),
              ...(model.headers ?? {}),
              ...(options.headers ?? {}),
            },
          },
        );
      },
    );

  const outer = createAssistantMessageEventStream();
  // 限流限额按「账号 + 模型」计（实测 429 body 的 dimension:target），闸门也用这个键
  const account = rateLimitKey(t1, model.id);
  const pump = async (): Promise<void> => {
    let emittedContent = false;
    let rateLimitTries = 0;
    // 转发事件；返回被扣下的鉴权失败文本与可重试的限流文本
    const pipe = async (
      inner: AssistantEventStream,
    ): Promise<{ auth: string | null; limited: string | null }> => {
      let auth: string | null = null;
      let limited: string | null = null;
      for await (const event of inner) {
        if (event.type === "text_start" || event.type === "toolcall_start") emittedContent = true;
        if (event.type === "error") {
          const text = errorTextOf(event);
          if (isAuthFailure(text)) {
            auth = text;
            continue;
          }
          // 未吐字的限流扣下事件，等账户闸门放行后重发；已吐字则只报错，不重复回答
          if (
            !emittedContent &&
            rateLimitTries < CONFIG.rateLimitMaxRetries &&
            parseRateLimit(text) !== null
          ) {
            limited = text;
            break;
          }
          outer.push({ ...event, error: { ...(event.error as object), errorMessage: friendlyError(text, rateLimitTries) } });
          continue;
        }
        outer.push(event);
      }
      return { auth, limited };
    };
    // 同账号并发会话（含桌面端）共用限流闸门：别人刚撞墙时先对齐，别一起去撞
    const attempt = async (): Promise<{ auth: string | null; limited: string | null }> => {
      const waitedMs = await acquireQuotaSlot(account, options.signal);
      if (waitedMs > 0) log(`限流闸门等待 ${waitedMs}ms`);
      return pipe(await run(false));
    };
    try {
      for (;;) {
        const { auth, limited } = await attempt();
        if (limited !== null) {
          rateLimitTries += 1;
          const hint = parseRateLimit(limited);
          noteAccountRateLimit(account, hint?.retryAfterMs ?? 0);
          log(`限流重试 ${rateLimitTries}/${CONFIG.rateLimitMaxRetries}`, redact(limited, 120));
          continue;
        }
        // T2 被拒且尚未吐出内容：作废这条 T2 重开一次；已经吐出内容则只报错，不重复回答
        if (auth !== null) {
          if (emittedContent) {
            pushErrorEvent(outer, model, api, friendlyError(auth));
          } else {
            invalidateT2(options.sessionId);
            log("T2 被拒，重开会话重试一次", redact(auth, 120));
            const again = await pipe(await run(true));
            const finalText = again.auth ?? again.limited ?? auth;
            pushErrorEvent(outer, model, api, friendlyError(finalText));
          }
        }
        break;
      }
      outer.end();
    } catch (error) {
      pushErrorEvent(outer, model, api, friendlyError(error instanceof Error ? error.message : String(error)));
      outer.end();
    }
  };
  void pump();
  return outer;
}

/* ===== pi-ai compat 桥（原 pi-ai.ts 并入，唯一引用方就是本文件） ===== */

export type BuiltinStreamSimple = (
  model: PiModel,
  context: TranscriptContext,
  options?: StreamOptions,
) => AssistantEventStream;

/** pi-ai 的 api 标识 → 内置 streamSimple 实现 */
const IMPLEMENTATIONS: Record<string, () => { streamSimple: BuiltinStreamSimple }> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
};

export function supportsApi(api: string | undefined): boolean {
  return api !== undefined && Object.hasOwn(IMPLEMENTATIONS, api);
}

export function streamFor(api: string): BuiltinStreamSimple {
  const factory = IMPLEMENTATIONS[api];
  if (factory === undefined) {
    throw new Error(`qwenwork-connect: 不支持的 pi-ai api "${api}"`);
  }
  return factory().streamSimple;
}

const emptyUsage = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** 统一构造 pi 的 error 事件，避免两处字段格式分叉 */
export function pushErrorEvent(
  stream: AssistantEventStream,
  model: PiModel,
  api: string,
  message: string,
): void {
  stream.push({
    type: "error",
    reason: "error",
    error: {
      role: "assistant",
      content: [],
      api,
      provider: model.provider ?? "qwenwork",
      model: model.id,
      usage: emptyUsage(),
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    },
  });
}

/**
 * pi 期望 streamSimple 返回事件流；失败也要以 error 事件收尾，
 * 否则 TUI / pi-web 会停在「正在生成」而没有提示。
 */
export function errorStream(model: PiModel, message: string): AssistantEventStream {
  const stream = createAssistantMessageEventStream() as unknown as AssistantEventStream;
  pushErrorEvent(stream, model, model.api, message);
  stream.end();
  return stream;
}

