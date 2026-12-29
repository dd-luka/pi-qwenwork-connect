/**
 * 积分余额：GET {gateway}/api/v1/adapter/user/account-context?include=...（接口②）
 * 只取 quota 字段，用于状态栏显示；实测个人身份返回 { remaining, exceeded }。
 */

import { CONFIG, PATHS } from "./config.ts";
import { gatewayHeaders, isRecord, requestJson } from "./http.ts";
import type { FetchLike } from "./types.ts";

export interface Balance {
  remaining: number | null;
  exceeded: boolean;
}

/** 从 account-context 响应提取 quota；结构不符返回 null（绝不猜字段） */
export function parseBalance(payload: unknown): Balance | null {
  if (!isRecord(payload) || !isRecord(payload.data)) return null;
  const quota = payload.data.quota;
  if (!isRecord(quota)) return null;
  const remaining =
    typeof quota.remaining === "number" && Number.isFinite(quota.remaining) ? quota.remaining : null;
  return { remaining, exceeded: quota.exceeded === true };
}

export async function fetchBalance(options: {
  token: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<Balance | null> {
  const url = `${CONFIG.gateway}${PATHS.accountContext}`;
  const result = await requestJson("account-context", url, { headers: gatewayHeaders({ token: options.token }) }, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  return parseBalance(result.data);
}
