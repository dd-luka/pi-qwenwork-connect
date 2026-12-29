/**
 * 推理委托：把 pi 的请求转给 MaaS 网关（T2 鉴权 + 会话头），失败换成能行动的中文提示。
 *
 * 不自己写 SSE 解析：改掉 baseUrl（补协议路径前缀）、apiKey（换 T2）、headers（x-session-id 与 x-mm-*）
 * 三件事后，交给 pi-ai 内置的协议实现。
 */

import { CONFIG, log } from "./config.ts";
import { apiForModel } from "./catalog.ts";
import { redact } from "./http.ts";
import { acquireT2, invalidateT2, maasHeaders, turnTransportContext } from "./maas.ts";
import { createAssistantMessageEventStream, errorStream, streamFor, supportsApi } from "./pi-ai.ts";
import type {
  AssistantEventStream,
  PiModel,
  StreamOptions,
  TranscriptContext,
} from "./types.ts";

const isAuthFailure = (text: string): boolean =>
  /\b(401|403)\b|unauthorized|invalid[ _-]?(token|access)|authentication/i.test(text);
const isQuotaFailure = (text: string): boolean =>
  /quota|insufficient|balance|billing|credit|积分|余额|额度/i.test(text);
const isRateLimited = (text: string): boolean =>
  /\b429\b|rate[ _-]?limit|too many requests|限流/i.test(text);

/** 网关原始报错 → 用户看得懂、知道下一步做什么 */
export function friendlyError(raw: string): string {
  const text = redact(raw, 300);
  if (isQuotaFailure(text)) return `千问办公额度不足：${text}（到 qwenwork.cn 查看余量，或换模型）`;
  if (isRateLimited(text)) return `千问办公限流：${text}（稍后重试）`;
  if (isAuthFailure(text)) return `千问办公登录态失效：${text}（用 /login qwenwork 重新授权）`;
  return `千问办公请求失败：${text}`;
}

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

function pushError(stream: AssistantEventStream, model: PiModel, api: string, message: string): void {
  stream.push({
    type: "error",
    reason: "error",
    error: {
      role: "assistant",
      content: [],
      api,
      provider: model.provider ?? "qwenwork",
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    },
  });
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
  const pump = async (): Promise<void> => {
    try {
      let emittedContent = false;
      let authFailure: string | null = null;
      const inner = await run(false);
      for await (const event of inner) {
        if (event.type === "text_start" || event.type === "toolcall_start") emittedContent = true;
        if (event.type === "error") {
          const text = errorTextOf(event);
          if (isAuthFailure(text)) {
            authFailure = text;
            continue;
          }
          outer.push({ ...event, error: { ...(event.error as object), errorMessage: friendlyError(text) } });
          continue;
        }
        outer.push(event);
      }
      // T2 被拒且尚未吐出内容：作废这条 T2 重开一次；已经吐出内容则只报错，不重复回答
      if (authFailure !== null) {
        if (!emittedContent) {
          invalidateT2(options.sessionId);
          log("T2 被拒，重开会话重试一次", redact(authFailure, 120));
          const retried = await run(true);
          for await (const event of retried) outer.push(event);
        } else {
          pushError(outer, model, api, friendlyError(authFailure));
        }
      }
      outer.end();
    } catch (error) {
      pushError(outer, model, api, friendlyError(error instanceof Error ? error.message : String(error)));
      outer.end();
    }
  };
  void pump();
  return outer;
}
