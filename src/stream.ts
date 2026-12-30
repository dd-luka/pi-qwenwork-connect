/**
 * 推理委托：把 pi 的请求转给 MaaS 网关（T2 鉴权 + 会话头），失败换成能行动的中文提示。
 *
 * 不自己写 SSE 解析：改掉 baseUrl（补协议路径前缀）、apiKey（换 T2）、headers（x-session-id 与 x-mm-*）
 * 三件事后，交给 pi-ai 内置的协议实现。
 *
 * 429 限流（账号+模型的 60s 滑窗）在尚未吐字时按 body 里的 retry_after 退避重试；
 * pi 自己的两层重试都读不到这个值（只读 Retry-After 响应头），所以这一层必须自己写。
 */

import { CONFIG, log } from "./config.ts";
import { apiForModel } from "./catalog.ts";
import { parseRateLimit, redact } from "./http.ts";
import {
  acquireQuotaSlot,
  acquireT2,
  invalidateT2,
  maasHeaders,
  noteAccountRateLimit,
  rateLimitKey,
  turnTransportContext,
} from "./maas.ts";
import { createAssistantMessageEventStream, errorStream, pushErrorEvent, streamFor, supportsApi } from "./pi-ai.ts";
import type {
  AssistantEventStream,
  PiModel,
  StreamOptions,
  TranscriptContext,
} from "./types.ts";

const isAuthFailure = (text: string): boolean =>
  /\b(401|403)\b|unauthorized|invalid[ _-]?(token|access)|authentication/i.test(text);
const isQuotaFailure = (text: string): boolean =>
  /insufficient|balance|billing|credit|余额|积分|额度/i.test(text);

/**
 * 网关原始报错 → 用户看得懂、知道下一步做什么。
 *
 * 文案同时影响 pi 的行为：pi 的自动重试按错误文本分类，`quota exceeded` / `billing`
 * 等字样会被判为终局错误（pi-ai/utils/retry.js 的 NON_RETRYABLE 表），而 `rate limit`
 * 会被重试。所以限流分支不能抄网关原话，只写自己的话。
 */
export function friendlyError(raw: string, retried = 0): string {
  const limited = parseRateLimit(raw);
  if (limited !== null) {
    const window =
      limited.limit === null ? "" : `，${limited.used ?? "?"}/${limited.limit} 次每分钟（按模型计）`;
    const wait = limited.retryAfterMs === null ? "" : `，约 ${Math.round(limited.retryAfterMs / 1000)}s 后放行`;
    return `千问办公限流（rate limit${window}${wait}）：${retried > 0 ? `已自动重试 ${retried} 次仍被限流，请稍后再发。` : "请稍后重试。"}`;
  }
  const text = redact(raw, 300);
  if (isQuotaFailure(text)) return `千问办公额度不足：${text}（到 qwenwork.cn 查看余量，或换模型）`;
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
