/**
 * T1（设备令牌）来源：浏览器设备码授权，或个人访问令牌（PAT）静默换取。
 *
 * 端点与载荷形状取自千问办公桌面端协议：
 *   GET  {gateway}/device/selectAccounts?challenge&challenge_method&nonce&machine_id&client_id&redirect_uri
 *   GET  {gateway}/api/v1/deviceToken/poll?nonce&verifier&challenge_method   （404 = 尚未授权，继续等）
 *   POST {gateway}/api/v1/jobToken/exchange      { personal_token }
 *   POST {gateway}/api/v1/deviceToken/refresh    { refresh_token, target?, team_id?, client_id, redirect_uri }
 */

import crypto from "node:crypto";

import { CONFIG, PATHS, SITE } from "./config.ts";
import {
  QwenError,
  asNonEmptyString,
  gatewayHeaders,
  isRecord,
  jwtExpirySeconds,
  pickString,
  redact,
  requestJson,
  resolveExpiryMs,
} from "./http.ts";
import type { FetchLike, OAuthCredentials, OAuthLoginCallbacks } from "./types.ts";

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkce(): PkcePair {
  const verifier = crypto.randomBytes(48).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
}

export function buildAuthorizeUrl(params: {
  challenge: string;
  nonce: string;
  machineId: string;
  gateway?: string;
}): string {
  const query = new URLSearchParams({
    challenge: params.challenge,
    challenge_method: "S256",
    nonce: params.nonce,
    machine_id: params.machineId,
    client_id: SITE.clientId,
    redirect_uri: SITE.redirectUri,
  });
  return `${params.gateway ?? CONFIG.gateway}${PATHS.deviceAuthorize}?${query.toString()}`;
}

interface PollPayload {
  token?: string;
  nonce?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  refresh_token?: string;
  refreshToken?: string;
  user_id?: string;
  user_name?: string;
  team_id?: string;
  teamId?: string;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new QwenError("aborted", "登录已取消"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new QwenError("aborted", "登录已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 轮询直到用户在浏览器里完成授权；404 视为「还没授权」而不是失败 */
export async function pollDeviceToken(params: {
  nonce: string;
  verifier: string;
  challenge: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  gateway?: string;
  intervalMs?: number;
  timeoutMs?: number;
}): Promise<PollPayload> {
  const query = new URLSearchParams({
    nonce: params.nonce,
    verifier: params.verifier,
    challenge_method: "S256",
  });
  const url = `${params.gateway ?? CONFIG.gateway}${PATHS.devicePoll}?${query.toString()}`;
  const intervalMs = params.intervalMs ?? CONFIG.loginPollIntervalMs;
  const deadline = Date.now() + (params.timeoutMs ?? CONFIG.loginTimeoutMs);
  const activeFetch: FetchLike = params.fetchImpl ?? globalThis.fetch;
  let lastStatus = 0;

  while (Date.now() < deadline) {
    if (params.signal?.aborted) throw new QwenError("aborted", "登录已取消");
    let status: number;
    let text: string;
    try {
      const timeout = AbortSignal.timeout(CONFIG.requestTimeoutMs);
      const signal = params.signal !== undefined ? AbortSignal.any([params.signal, timeout]) : timeout;
      const response = await activeFetch(url, {
        headers: gatewayHeaders(),
        signal,
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (params.signal?.aborted) throw new QwenError("aborted", "登录已取消", { cause: error });
      // 单次网络抖动不等于登录失败：等下一个轮询间隔继续，直到 deadline
      await sleep(intervalMs, params.signal);
      continue;
    }
    lastStatus = status;

    if (status === 404 || status === 429 || status >= 500) {
      await sleep(intervalMs, params.signal);
      continue;
    }
    if (status >= 400) {
      throw new QwenError(
        status === 403 ? "login_denied" : "schema_invalid",
        `设备授权轮询 HTTP ${status}：${redact(text) || "无响应体"}`,
        { status, retryable: status === 429 || status >= 500 },
      );
    }

    let payload: PollPayload = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) payload = (isRecord(parsed.data) ? parsed.data : parsed) as PollPayload;
    } catch {
      /* 少数实现未完成时返回空体，继续等 */
    }
    const token = asNonEmptyString(payload.token);
    if (token === null) {
      await sleep(intervalMs, params.signal);
      continue;
    }
    if (
      payload.nonce !== undefined &&
      (payload.nonce !== params.nonce ||
        payload.code_challenge !== params.challenge ||
        payload.code_challenge_method !== "S256")
    ) {
      throw new QwenError(
        "schema_invalid",
        "设备授权响应与本次登录不匹配（nonce/challenge 不一致），请重新发起登录。",
      );
    }
    return { ...payload, token };
  }

  throw new QwenError(
    "login_timeout",
    `登录超时：${Math.round((params.timeoutMs ?? CONFIG.loginTimeoutMs) / 1000)} 秒内未完成浏览器授权（最后一次轮询 HTTP ${lastStatus}）。`,
    { retryable: true },
  );
}

export function credentialFromPoll(payload: PollPayload, machineId: string): OAuthCredentials {
  const access = asNonEmptyString(payload.token);
  if (access === null) throw new QwenError("login_denied", "设备授权响应缺少 token。");
  const expires = resolveExpiryMs([payload as unknown as Record<string, unknown>], jwtExpirySeconds(access));
  return {
    access,
    refresh: asNonEmptyString(payload.refresh_token ?? payload.refreshToken) ?? "",
    expires: expires ?? Date.now() + 3_600_000,
    machineId,
    loginMethod: "device",
    userId: asNonEmptyString(payload.user_id) ?? undefined,
    userName: asNonEmptyString(payload.user_name) ?? undefined,
    teamId: asNonEmptyString(payload.team_id ?? payload.teamId) ?? undefined,
  };
}

/** PAT 换 T1（无浏览器场景） */
export async function exchangePat(params: {
  personalToken: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  machineId?: string;
}): Promise<OAuthCredentials> {
  const pat = params.personalToken?.trim() ?? "";
  if (pat === "") throw new QwenError("pat_invalid", "Personal Access Token 不能为空。");
  const { data } = await requestJson<unknown>(
    "PAT 换取登录态",
    `${CONFIG.gateway}${PATHS.patExchange}`,
    { method: "POST", headers: gatewayHeaders({ json: true }), body: JSON.stringify({ personal_token: pat }) },
    {
      fetchImpl: params.fetchImpl,
      signal: params.signal,
      clientErrorCodes: { 400: "pat_invalid", 401: "pat_invalid", 403: "pat_invalid" },
    },
  );
  const root = isRecord(data) ? data : {};
  const token = pickString(root, "token", "access_token", "device_token");
  if (token === null) throw new QwenError("schema_invalid", "PAT 响应缺少有效 token。");
  const expires = resolveExpiryMs([root], jwtExpirySeconds(token));
  return {
    access: token,
    refresh: pickString(root, "refresh_token", "refreshToken") ?? "",
    expires: expires ?? Date.now() + 3_600_000,
    machineId: params.machineId ?? "",
    loginMethod: "pat",
    userId: pickString(root, "user_id", "userId") ?? undefined,
    userName: pickString(root, "user_name", "userName") ?? undefined,
    teamId: pickString(root, "team_id", "teamId") ?? undefined,
  };
}

/**
 * 刷新请求体：企业身份必须带 team_id，否则只发 refresh_token
 * （发 target=biz 而缺 team_id 会被网关 400 INVALID_REFRESH_REQUEST 拒）。
 */
export function buildRefreshBody(credential: OAuthCredentials): Record<string, unknown> {
  const teamId = asNonEmptyString(credential.teamId);
  const body: Record<string, unknown> =
    teamId !== null
      ? { refresh_token: credential.refresh, target: "biz", team_id: teamId }
      : { refresh_token: credential.refresh, target: "c" };
  return { ...body, client_id: SITE.clientId, redirect_uri: SITE.redirectUri };
}

/** T1 续期。refresh 被拒（401/403）说明设备授权失效，需要重新登录。 */
export async function refreshT1(params: {
  credential: OAuthCredentials;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<OAuthCredentials> {
  const current = params.credential;
  if (asNonEmptyString(current.refresh) === null) {
    throw new QwenError(
      "refresh_rejected",
      "当前登录态没有可用的 refresh_token（PAT 登录请更新 QWENWORK_PAT，或改用设备码登录）。",
    );
  }
  const { data } = await requestJson<unknown>(
    "Token 续期",
    `${CONFIG.gateway}${PATHS.deviceRefresh}`,
    {
      method: "POST",
      headers: gatewayHeaders({ json: true }),
      body: JSON.stringify(buildRefreshBody(current)),
    },
    {
      fetchImpl: params.fetchImpl,
      signal: params.signal,
      clientErrorCodes: { 400: "refresh_rejected", 401: "refresh_rejected", 403: "refresh_rejected" },
    },
  );
  const root = isRecord(data) ? data : {};
  const access = pickString(root, "device_token", "token", "access_token");
  if (access === null) throw new QwenError("refresh_rejected", "续期响应缺少有效访问令牌。");
  const expires = resolveExpiryMs([root], jwtExpirySeconds(access));
  return {
    ...current,
    access,
    refresh: pickString(root, "refresh_token", "refreshToken") ?? current.refresh,
    expires: expires ?? Date.now() + 3_600_000,
    refreshedAt: Date.now(),
  };
}

/** 设备码登录：把授权 URL 交给回调（TUI 打开浏览器 / pi-web 通知用户），然后轮询 */
export async function loginWithDeviceCode(
  callbacks: OAuthLoginCallbacks = {},
  options: { fetchImpl?: FetchLike; machineId?: string } = {},
): Promise<OAuthCredentials> {
  const machineId = options.machineId ?? crypto.randomUUID();
  const { verifier, challenge } = createPkce();
  const nonce = crypto.randomUUID();
  const url = buildAuthorizeUrl({ challenge, nonce, machineId });
  await callbacks.onAuth?.({
    url,
    instructions: "用千问办公账号在浏览器里完成授权；本容器不需要处理回调，页面提示无法打开客户端属正常。",
  });
  const payload = await pollDeviceToken({ nonce, verifier, challenge, signal: callbacks.signal, fetchImpl: options.fetchImpl });
  return credentialFromPoll(payload, machineId);
}
