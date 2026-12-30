/**
 * 积分域（含原 balance.ts）：余额走网关 account-context，真实扣费走站点按轮账单。
 *
 * 按轮真实积分消耗（站点域名，非网关）：
 * GET {SITE.origin}/user/billings/sessions/{桌面会话UUID}/turns/{requestId}/details
 *
 * 服务端语义（对齐 DSH qwenwork-connect 实测结论）：transaction_amount 为带符号数值，
 * 负且非零 = 已确认扣费；404 / 零 / 正数 = 尚未结算（不能当作免费，返回 null 让调用方重试）。
 */

import { CONFIG, PATHS, SITE } from "./config.ts";
import { QwenError, gatewayHeaders, isRecord, requestJson } from "./http.ts";
import type { FetchLike } from "./types.ts";

/** 站点计费接口比网关多认语言，UA 带 Windows 平台段（对齐官方） */
function billingHeaders(token: string): Record<string, string> {
  return {
    ...gatewayHeaders({ token }),
    "User-Agent": `QwenWork/${SITE.appVersion} (Windows; ${SITE.arch})`,
    "x-mule-language": "zh-CN",
  };
}

/** 已结算返回正数消耗（积分），未结算返回 null */
export async function fetchTurnCredits(options: {
  token: string;
  sessionUuid: string;
  turnId: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<number | null> {
  const path = `/user/billings/sessions/${encodeURIComponent(options.sessionUuid)}/turns/${encodeURIComponent(options.turnId)}/details`;
  let amount: number;
  try {
    const result = await requestJson(
      "turn-details",
      `${SITE.origin}${path}`,
      { headers: billingHeaders(options.token) },
      { fetchImpl: options.fetchImpl, signal: options.signal },
    );
    const data = isRecord(result.data) && isRecord(result.data.data) ? result.data.data : null;
    const raw = data?.transaction_amount;
    amount =
      typeof raw === "number" && Number.isFinite(raw)
        ? raw
        : typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw)
          ? Number(raw)
          : NaN;
  } catch (error) {
    if (error instanceof QwenError && error.status === 404) return null;
    throw error;
  }
  if (!Number.isFinite(amount) || amount >= 0) return null;
  return -amount;
}

/** 从轮次结束时刻起的有界查账时间点（毫秒）：5s → 30s → 60s → 120s */
export const TURN_POLL_OFFSETS_MS = [5_000, 30_000, 60_000, 120_000] as const;

/** 状态栏文案：标签用默认灰，余额绿加粗、上轮黄（pi-web 支持 16 色 ANSI） */
const greenBold = (value: number): string => `\u001b[1;32m${value.toFixed(2)}\u001b[0m`;
const yellow = (value: number): string => `\u001b[33m${value.toFixed(2)}\u001b[0m`;

export function composeBalanceStatus(
  remaining: number,
  exceeded: boolean,
  turnCredits: number | null,
): string {
  const base = `千问办公积分 ${greenBold(remaining)}${exceeded ? "（已超额）" : ""}`;
  return turnCredits === null ? base : `${base} · 上轮 ${yellow(-turnCredits)}`;
}

/* ===== 余额（原 balance.ts）：只认 quota 字段，用于状态栏；实测个人身份返回 { remaining, exceeded } ===== */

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
