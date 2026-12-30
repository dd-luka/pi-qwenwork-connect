/**
 * T2（MaaS 短期访问令牌）代理：每个 pi 会话对应一个千问「桌面会话」。
 *
 * 协议（取自千问办公桌面端）：
 *   POST {gateway}/api/desktop-sessions      Authorization: Bearer T1  body { session_id }
 *        → { access_token, session_id, base_url, expires_at_ms, ttl_ms }
 *   POST {maasBase}/v1/access-tokens/exchange Authorization: Bearer T2  body { ttl_ms }
 *        → { access_token, expires_at }
 *
 * 状态放在进程内的有界 Map 里，按 desktop 会话 UUID 分键：pi-web 是单进程多会话，
 * 任何全局可变量都会串会话。
 */

import crypto from "node:crypto";

import { CONFIG, PATHS } from "./config.ts";
import {
  QwenError,
  asNonEmptyString,
  gatewayHeaders,
  isRecord,
  pickString,
  redact,
  requestJson,
  resolveExpiryMs,
} from "./http.ts";
import type { FetchLike } from "./types.ts";

export interface T2Credential {
  access: string;
  /** 已剥掉尾部 /v1 的 MaaS 根地址 */
  baseUrl: string;
  sessionId: string;
  expiresAtMs: number | null;
  ttlMs: number | null;
  credentialId: string;
}

interface CacheEntry {
  credential: T2Credential;
  /** 轮换失败后的静默期，期间沿用旧令牌 */
  retryAfterMs?: number;
}

const cache = new Map<string, CacheEntry>();
const flights = new Map<string, Promise<T2Credential>>();
let lastIdentity: string | null = null;

export function credentialIdOf(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * pi 的会话 id 不是 UUID（形状随版本变），且可能带 Windows 路径式的反斜杠；
 * 稳定派生成 v5 形状的 UUID，服务端才能把它当会话标识去重（重连不重复开会话）。
 */
export function normalizeDesktopSessionUuid(raw: string | undefined | null): string {
  const id = asNonEmptyString(raw) ?? "__default__";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return id.toLowerCase();
  }
  const hex = sha256Hex(`qwenwork-connect:session:${id}`).slice(0, 32).split("");
  hex[12] = "5";
  const variant = Number.parseInt(hex[16]!, 16);
  hex[16] = ((variant & 0b0011) | 0b1000).toString(16).padStart(1, "0");
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** MaaS 根地址：剥掉尾部 /v1，由具体协议实现再拼自己的路径 */
export function normalizeMaasBaseUrl(value: unknown): string {
  let url = asNonEmptyString(value) ?? "";
  url = url.replace(/\/+$/, "");
  if (/\/v1$/i.test(url)) url = url.slice(0, -3).replace(/\/+$/, "");
  return url + CONFIG.baseSuffix;
}

/** 提前 ttl/2 轮换（无 ttl 时 10 分钟），避开令牌边界 */
export function computeRefreshLeadMs(ttlMs: number | null | undefined): number {
  return ttlMs !== null && ttlMs !== undefined && ttlMs > 0
    ? Math.floor(ttlMs / 2)
    : 600_000;
}

function isUsable(entry: CacheEntry, now = Date.now()): boolean {
  const { credential, retryAfterMs } = entry;
  if (retryAfterMs !== undefined && retryAfterMs > now) return true; // 静默期内沿用旧令牌
  const lead = computeRefreshLeadMs(credential.ttlMs);
  if (credential.expiresAtMs === null) return true;
  return credential.expiresAtMs - lead > now;
}

function prune(): void {
  while (cache.size > CONFIG.maxCachedSessions) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function mintT2(params: {
  t1: string;
  sessionId: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<T2Credential> {
  const { data } = await requestJson<unknown>(
    "开桌面会话",
    `${CONFIG.gateway}${PATHS.desktopSessions}`,
    {
      method: "POST",
      headers: gatewayHeaders({ token: params.t1, json: true }),
      body: JSON.stringify({ session_id: params.sessionId }),
    },
    { fetchImpl: params.fetchImpl, signal: params.signal },
  );
  const root = isRecord(data) ? data : {};
  const access = pickString(root, "access_token", "token");
  if (access === null) {
    throw new QwenError("mint_failed", `开桌面会话失败：响应缺少 access_token。${redact(root.error ?? root, 200)}`);
  }
  const returnedSession = pickString(root, "session_id", "sessionId");
  if (returnedSession !== null && returnedSession !== params.sessionId) {
    throw new QwenError(
      "mint_failed",
      `开桌面会话失败：服务端返回的 session_id 与请求不一致（${redact(returnedSession, 64)}）。`,
    );
  }
  const baseUrl = normalizeMaasBaseUrl(root.base_url ?? root.baseUrl);
  if (baseUrl === "") {
    throw new QwenError("mint_failed", "开桌面会话失败：响应缺少 base_url。");
  }
  const ttlRaw = root.ttl_ms ?? root.ttlMs;
  const ttlMs = typeof ttlRaw === "number" && Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : null;
  return {
    access,
    baseUrl,
    sessionId: params.sessionId,
    expiresAtMs: resolveExpiryMs([root]),
    ttlMs,
    credentialId: credentialIdOf(access),
  };
}

/** 用旧 T2 换短期新 T2；401 视为被拒（要重新 mint），其它失败进入静默期并沿用旧令牌 */
async function rotateT2(params: {
  previous: T2Credential;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<T2Credential> {
  const { data } = await requestJson<unknown>(
    "MaaS 令牌轮换",
    `${params.previous.baseUrl}${PATHS.accessTokenExchange}`,
    {
      method: "POST",
      headers: {
        ...gatewayHeaders({ token: params.previous.access }),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl_ms: params.previous.ttlMs ?? undefined }),
    },
    { fetchImpl: params.fetchImpl, signal: params.signal },
  ).catch((error: unknown) => {
    if (error instanceof QwenError && error.status === 401) {
      throw new QwenError("mint_failed", "MaaS 令牌轮换被拒（401），将重新开会话。", { cause: error });
    }
    throw error;
  });

  const root = isRecord(data) ? data : {};
  const access = pickString(root, "access_token", "token");
  if (access === null) throw new QwenError("mint_failed", "MaaS 轮换响应缺少 access_token。");
  return {
    ...params.previous,
    access,
    expiresAtMs: resolveExpiryMs([root]) ?? params.previous.expiresAtMs,
    credentialId: credentialIdOf(access),
  };
}

/**
 * 取该会话可用的 T2：命中缓存直接用；到轮换窗口先试轮换；没有则 mint。
 * 并发同会话只发一次 mint（singleflight）。
 */
export async function acquireT2(params: {
  t1: string;
  /** pi 的会话 id，形状不定，内部派生成桌面会话 UUID */
  sessionId?: string;
  /** true = 跳过缓存强制重开会话（推理 401 重试时用） */
  refresh?: boolean;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  now?: number;
}): Promise<T2Credential> {
  const desktopUuid = normalizeDesktopSessionUuid(params.sessionId);
  const identity = credentialIdOf(params.t1);
  if (lastIdentity !== null && lastIdentity !== identity) {
    // 换账号 / T1 重登录：旧 T2 不再可信
    cache.clear();
    flights.clear();
  }
  lastIdentity = identity;

  const force = params.refresh === true;
  const existing = force ? undefined : cache.get(desktopUuid);
  if (existing !== undefined && isUsable(existing, params.now)) {
    // 命中时挪到队尾，保持 LRU 顺序，别让活跃会话被新会话挤掉
    cache.delete(desktopUuid);
    cache.set(desktopUuid, existing);
    return existing.credential;
  }

  const inFlight = force ? undefined : flights.get(desktopUuid);
  if (inFlight !== undefined) return inFlight;

  // 切账号后 lastIdentity 已变：旧 flight 回来时不得再读写新账号的缓存
  const ownAccount = (): boolean => lastIdentity === identity;
  const dropOwn = (): void => {
    if (ownAccount()) cache.delete(desktopUuid);
  };
  const storeOwn = (entry: CacheEntry): void => {
    if (!ownAccount()) return;
    cache.delete(desktopUuid);
    cache.set(desktopUuid, entry);
    prune();
  };

  const flight = (async (): Promise<T2Credential> => {
    if (existing !== undefined && asNonEmptyString(existing.credential.access) !== null) {
      try {
        const rotated = await rotateT2({
          previous: existing.credential,
          signal: params.signal,
          fetchImpl: params.fetchImpl,
        });
        storeOwn({ credential: rotated });
        return rotated;
      } catch (error) {
        if (error instanceof QwenError && error.code === "mint_failed") {
          dropOwn();
        } else {
          // 轮换临时故障：旧令牌还没真过期就沿用并静默 30 秒，别把请求打死
          const stillValid =
            existing.credential.expiresAtMs === null ||
            existing.credential.expiresAtMs > (params.now ?? Date.now());
          storeOwn({ credential: existing.credential, retryAfterMs: Date.now() + 30_000 });
          if (stillValid) return existing.credential;
        }
      }
    }
    const minted = await mintT2({
      t1: params.t1,
      sessionId: desktopUuid,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
    });
    storeOwn({ credential: minted });
    return minted;
  })();

  flights.set(desktopUuid, flight);
  try {
    return await flight;
  } finally {
    if (flights.get(desktopUuid) === flight) flights.delete(desktopUuid);
  }
}

/** 推理 401/403：作废该会话那条 T2，下次请求重开 */
export function invalidateT2(sessionId?: string): void {
  cache.delete(normalizeDesktopSessionUuid(sessionId));
}

export function clearT2Cache(): void {
  cache.clear();
  flights.clear();
  lastIdentity = null;
}

export function t2CacheStats(): { sessions: number; identity: string | null } {
  return { sessions: cache.size, identity: lastIdentity };
}

/** 该会话是否开过桌面会话（=服务端已有计费身份，标题同步的隐私闸门） */
export function hasT2(sessionId?: string): boolean {
  return cache.has(normalizeDesktopSessionUuid(sessionId));
}

export interface TurnTransportContext {
  requestId: string;
  traceId: string;
}

/** 当前用户轮次的关联 id：同一轮内多次模型请求（工具循环 / 重试）复用同一个
 * x-mm-client-request-id，服务端才能把一轮归集成一条账单行。 */
const currentTurns = new Map<string, TurnTransportContext>();
/** 本轮发过的 requestId，agent_settled 后查账用；会话级有界缓存 */
const turnRequestIds = new Map<string, Set<string>>();

/** 新的用户轮次开始（pi 的 before_agent_start）：生成本轮 requestId，本轮所有请求共用 */
export function beginTurn(rawSessionId: string): TurnTransportContext {
  const sessionUuid = normalizeDesktopSessionUuid(rawSessionId);
  const requestId = crypto.randomUUID();
  const context: TurnTransportContext = {
    requestId,
    // 官方每轮由 OTel 生成 W3C trace-id；不可用时回退 randomUUID 去横杠，形状均为 32 位小写 hex
    traceId: crypto.randomUUID().replaceAll("-", ""),
  };
  currentTurns.set(sessionUuid, context);
  if (currentTurns.size > CONFIG.maxCachedSessions) currentTurns.delete(currentTurns.keys().next().value!);
  let seen = turnRequestIds.get(sessionUuid);
  if (seen === undefined) {
    seen = new Set();
    turnRequestIds.set(sessionUuid, seen);
    if (turnRequestIds.size > CONFIG.maxCachedSessions) turnRequestIds.delete(turnRequestIds.keys().next().value!);
  }
  seen.add(requestId);
  if (seen.size > 256) seen.delete(seen.values().next().value!);
  return context;
}

/** 当前轮的关联 id（同轮内幂等复用）；尚未登记轮次时按需开一轮 */
export function turnTransportContext(sessionId: string): TurnTransportContext {
  return currentTurns.get(normalizeDesktopSessionUuid(sessionId)) ?? beginTurn(sessionId);
}

/** 取走并清空：agent_settled 后查账用，避免重复计入上一轮 */
export function drainTurnRequestIds(sessionUuid: string): string[] {
  const key = normalizeDesktopSessionUuid(sessionUuid);
  const ids = turnRequestIds.get(key);
  turnRequestIds.delete(key);
  currentTurns.delete(key);
  return ids ? [...ids] : [];
}

/**
 * 限流闸门。实测（2026-12-30）429 的 body 是
 * `{"dimension":"target","scope":"user","resource":"llm","target":"flash","limit":12}`
 * —— 限额按「账号 + 模型」分键（12 次/分钟/模型，60s 滑窗），所以闸门也用这个粒度，
 * 不让一个模型的退避拖住其他模型。pi-web 单进程多会话与桌面端共用同一账号+模型时
 * 必须共用一个闸门，否则并发重试会互相踩。按 T1 credentialId 分键，换账号自然重置。
 */
const quotaGates = new Map<string, number>();

/** 限流闸门的分键：同账号 + 同模型（网关就是按这个维度限额的） */
export function rateLimitKey(t1: string, modelId: string): string {
  return `${credentialIdOf(t1)}:${modelId}`;
}

/** 记录一次限流：该账号+模型在 retryAfterMs 内不再发推理请求（带小抖动，避免同一毫秒一起放行） */
export function noteAccountRateLimit(accountKey: string, retryAfterMs: number): void {
  const base = Math.max(Date.now(), quotaGates.get(accountKey) ?? 0);
  quotaGates.set(accountKey, base + Math.max(0, retryAfterMs) + Math.floor(Math.random() * 150));
  while (quotaGates.size > CONFIG.maxCachedSessions) {
    const oldest = quotaGates.keys().next().value;
    if (oldest === undefined) break;
    quotaGates.delete(oldest);
  }
}

/** 等到该账号+模型的闸门放行（上限 rateLimitMaxWaitMs；signal 中止则提前放行），返回实际等待毫秒 */
export async function acquireQuotaSlot(accountKey: string, signal?: AbortSignal): Promise<number> {
  const until = quotaGates.get(accountKey) ?? 0;
  const waitMs = Math.min(Math.max(0, until - Date.now()), CONFIG.rateLimitMaxWaitMs);
  if (waitMs === 0 || signal?.aborted === true) return 0;
  const started = Date.now();
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return Date.now() - started;
}

/** MaaS 推理头（Authorization 由 pi-ai 按 apiKey 自己加，这里不碰） */
export function maasHeaders(params: {
  sessionId: string;
  requestId: string;
  traceId: string;
  accept?: string;
}): Record<string, string> {
  return {
    Accept: params.accept ?? "text/event-stream",
    "x-session-id": params.sessionId,
    "x-mm-client-request-id": params.requestId,
    "x-mm-client-request-source": "qwenwork_desktop",
    "x-mm-client-trace-id": params.traceId,
    "x-mm-device-type": CONFIG.deviceType,
  };
}
