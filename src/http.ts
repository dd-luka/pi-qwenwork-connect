/**
 * 网关 HTTP 基础层：统一超时、错误分类、密钥脱敏、客户端标识头。
 */

import { CONFIG, SITE } from "./config.ts";
import type { FetchLike } from "./types.ts";

export type QwenErrorCode =
  | "not_authenticated"
  | "login_timeout"
  | "login_denied"
  | "pat_invalid"
  | "refresh_rejected"
  | "mint_failed"
  | "quota"
  | "rate_limited"
  | "upstream"
  | "network"
  | "schema_invalid"
  | "aborted";

export class QwenError extends Error {
  readonly code: QwenErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  /** 是否应当作废 T1（401 出现在网关侧） */
  readonly t1Invalid: boolean;
  /** 是否应当作废被拒的那条 T2 */
  readonly t2Invalid: boolean;

  constructor(
    code: QwenErrorCode,
    message: string,
    extra: {
      status?: number;
      retryable?: boolean;
      t1Invalid?: boolean;
      t2Invalid?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "QwenError";
    this.code = code;
    this.status = extra.status;
    this.retryable = extra.retryable ?? false;
    this.t1Invalid = extra.t1Invalid ?? false;
    this.t2Invalid = extra.t2Invalid ?? false;
    if (extra.cause !== undefined) (this as { cause?: unknown }).cause = extra.cause;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** 顶层或 data 里取第一个非空字符串 */
export function pickString(record: Record<string, unknown>, ...keys: string[]): string | null {
  const inner = isRecord(record.data) ? record.data : null;
  for (const key of keys) {
    const direct = asNonEmptyString(record[key]);
    if (direct !== null) return direct;
    if (inner !== null) {
      const nested = asNonEmptyString(inner[key]);
      if (nested !== null) return nested;
    }
  }
  return null;
}

const SECRET_RE =
  /(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)|\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*|\b(dt|pat|tok|access_token|refresh_token)[_-][A-Za-z0-9_-]{8,}/gi;

/** 日志/错误文本里绝不出现完整令牌 */
export function redact(value: unknown, maxBytes = 400): string {
  const text =
    typeof value === "string" ? value : value instanceof Error ? value.message : String(value);
  return text.replace(SECRET_RE, "[redacted]").slice(0, maxBytes).replace(/\s+/g, " ").trim();
}

/** 解 JWT 的 exp（秒），失败返回 null */
export function jwtExpirySeconds(token: string): number | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    if (!isRecord(claims)) return null;
    const exp = claims.exp;
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp : null;
  } catch {
    return null;
  }
}

/** 取 epoch 毫秒：绝对时间优先，其次相对秒数，最后 JWT exp */
export function resolveExpiryMs(sources: unknown[], jwtExpSeconds?: number | null): number | null {
  const now = Date.now();
  for (const source of sources) {
    if (!isRecord(source)) continue;
    for (const key of ["expires_at_ms", "expiresAtMs"]) {
      const ms = source[key];
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 1e11) return Math.floor(ms);
    }
    for (const key of ["expires_at", "expiresAt"]) {
      const value = source[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 1e9) {
        return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
      }
      const iso = asNonEmptyString(value);
      if (iso !== null) {
        const parsed = Date.parse(iso);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    for (const key of ["expires_in", "expiresIn", "ttl_ms", "ttlMs"]) {
      const value = source[key];
      const seconds =
        typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
      if (seconds !== undefined) {
        return now + (key.startsWith("ttl") ? seconds : seconds * 1000);
      }
    }
  }
  if (jwtExpSeconds !== undefined && jwtExpSeconds !== null) return jwtExpSeconds * 1000;
  return null;
}

const RATE_LIMIT_HINT_RE =
  /\b429\b|rate[ _-]?limit|too many requests|requests_per_(?:minute|second)|throttl|retry_after|rate_limit_error|限流/i;

export interface RateLimitHint {
  /** 服务端建议的等待时长；读不到为 null */
  retryAfterMs: number | null;
  limit: number | null;
  used: number | null;
}

function firstNumber(text: string, pattern: RegExp): number | null {
  const match = text.match(pattern);
  const value = match?.[1] === undefined ? NaN : Number.parseFloat(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** 秒还是毫秒分不清：滑窗最长 60s，所以 >120 的取值只能是毫秒 */
function toRetryAfterMs(value: number): number {
  return value > 120 ? Math.round(value) : Math.round(value * 1000);
}

/**
 * 从 429 的响应文本里抠出等待时长与用量。
 * 千问把 `retry_after` 放在 JSON body（不是 Retry-After 响应头），pi 的重试读不到。
 * 实测（2026-12-30）：`retry_after` 单位是秒（值 3 → 等 3s 后放行，等 0.6s 仍拒）；
 * 分隔符写成 `[^0-9]{0,6}`：这段 JSON 常常被包在另一层报错里（引号被转义成 `\"`）。
 */
export function parseRateLimit(text: string): RateLimitHint | null {
  if (!RATE_LIMIT_HINT_RE.test(text)) return null;
  const after =
    firstNumber(text, /retry_after[^0-9]{0,6}([\d.]+)/i) ??
    firstNumber(text, /retry-after[^0-9]{0,6}([\d.]+)/i);
  return {
    retryAfterMs: after === null ? null : toRetryAfterMs(after),
    limit: firstNumber(text, /[^a-z]limit[^0-9]{0,6}(\d+)/i),
    used: firstNumber(text, /[^a-z]used[^0-9]{0,6}(\d+)/i),
  };
}

export const isAuthFailure = (text: string): boolean =>
  /\b(401|403)\b|unauthorized|invalid[ _-]?(token|access)|authentication/i.test(text);
const isQuotaFailure = (text: string): boolean =>
  /insufficient|balance|billing|credit|余额|积分|额度/i.test(text);

/**
 * 网关原始报错 → 用户看得懂、知道下一步做什么（推理委托与搜索工具共用）。
 *
 * 文案同时影响 pi 的行为：pi 的自动重试按错误文本分类，`quota exceeded` / `billing`
 * 等字样会被判为终局错误（pi-ai/utils/retry.js 的 NON_RETRYABLE 表），而 `rate limit`
 * 会被重试。所以限流分支不能拄网关原话，只写自己的话。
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

/** 网关侧客户端标识（缺版本头会被网关拒绝） */
export function gatewayHeaders(options: { token?: string; json?: boolean } = {}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": `qoderwork/${SITE.appVersion}`,
    "X-QwenWork-Version": SITE.appVersion,
    "X-QwenWork-Release-Version": SITE.appReleaseVersion,
    "X-QwenWork-Build": SITE.appBuild,
    // 协议取自 Windows 官方客户端，固定 Windows 取值，不随宿主系统变化
    "X-QwenWork-Platform": SITE.platform,
    "X-QwenWork-Arch": SITE.arch,
    "X-QwenWork-Channel": "stable",
    "X-QwenWork-App-Mode": SITE.appMode,
  };
  if (options.json) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  return headers;
}

export interface JsonResult<T = unknown> {
  status: number;
  data: T;
  raw: string;
}

/** JSON 请求：超时 / 中止 / 非 2xx 都归一为 QwenError（不泄露响应里的令牌） */
export async function requestJson<T = unknown>(
  label: string,
  url: string,
  init: RequestInit,
  options: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** 这些状态码归到指定错误码（用于 PAT/refresh 的语义化提示） */
    clientErrorCodes?: Record<number, QwenErrorCode>;
  } = {},
): Promise<JsonResult<T>> {
  if (options.signal?.aborted) {
    throw new QwenError("aborted", `${label} 已取消`);
  }
  const timeoutMs = options.timeoutMs ?? CONFIG.requestTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`${label} 超时（${timeoutMs}ms）`, "TimeoutError")),
    timeoutMs,
  );
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  let text = "";
  try {
    const activeFetch: FetchLike = options.fetchImpl ?? globalThis.fetch;
    response = await activeFetch(url, { ...init, signal: controller.signal });
    text = await response.text();
  } catch (error) {
    if (options.signal?.aborted) {
      throw new QwenError("aborted", `${label} 已取消`, { cause: error });
    }
    throw new QwenError("network", `${label} 网络失败：${redact(error, 200)}`, {
      retryable: true,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }

  if (!response.ok) {
    const mapped = options.clientErrorCodes?.[response.status];
    const code: QwenErrorCode =
      mapped ??
      (response.status === 401 || response.status === 403
        ? "refresh_rejected"
        : response.status === 429
          ? "rate_limited"
          : response.status >= 500
            ? "upstream"
            : "schema_invalid");
    throw new QwenError(code, `${label} HTTP ${response.status}：${redact(text) || response.statusText}`, {
      status: response.status,
      retryable: response.status === 429 || response.status >= 500,
      t1Invalid: response.status === 401,
    });
  }

  try {
    return { status: response.status, data: JSON.parse(text) as T, raw: text };
  } catch (error) {
    throw new QwenError("schema_invalid", `${label} 响应不是合法 JSON：${redact(text, 160)}`, {
      cause: error,
    });
  }
}
