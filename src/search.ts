/**
 * 云端联网搜索（web_search 工具的后端）：POST {maasBase}/v1/tools/web-search。
 *
 * 契约取证自 DSH qwenwork-connect 的线上实现（QwenWork 2.8.0+，2026-12 核验）：
 * query 截 70 码点；count 服务端按 10 分页（10–50）；recency 只认 oneDay|oneWeek|oneMonth。
 *
 * 两条刻意的设计约束，改动前务必读：
 * 1. 搜索用**独立** requestId，不复用 turnTransportContext：2027-01 真网关实测（t7-search-probe，
 *    轮询至 5min）——共用 turnId 的轮次 details 与纯 chat 分毫不差，搜索自己的 turnId 永不结算，
 *    余额差恰等于纯 chat 费用：服务端不归集，共用只会让搜索 id 混进 drainTurnRequestIds
 *    把查账轮询拖长。搜索是否真免计费只能定到「≤5min 观测窗内不落地」，站点可能批量/滞后结算。
 * 2. 401 是 **T2 被拒**，不是 T1 失效（requestJson 会一律标 t1Invalid，别往上抛原错误
 *    让用户去 /login）：作废 T2 重签一次，再 401 才报登录态失效。
 */

import crypto from "node:crypto";

import { CONFIG, log } from "./config.ts";
import { friendlyError } from "./http.ts";
import { acquireT2, invalidateT2, maasHeaders } from "./maas.ts";
import { QwenError, asNonEmptyString, isRecord, parseRateLimit, requestJson } from "./http.ts";
import type { FetchLike } from "./types.ts";

/** T2Credential.baseUrl 已剥尾部 /v1（并带上 baseSuffix），路径自己含 /v1 */
const SEARCH_PATH = "/v1/tools/web-search";
const ATTEMPT_TIMEOUT_MS = 20_000;
/** 一条查询的总预算（含错峰等待与重试），对齐 DSH 默认值 */
const TOTAL_BUDGET_MS = 25_000;
const QUERY_MAX_CODEPOINTS = 70;
const SNIPPET_MAX_CODEPOINTS = 300;
/** 429 没给 retry_after 时的兜底退避 */
const RATE_FALLBACK_MS = 2_000;

const RECENCY: Record<string, string> = { day: "oneDay", week: "oneWeek", month: "oneMonth" };

export interface WebSearchItem {
  title: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
}

export interface WebSearchOutput {
  query: string;
  results: WebSearchItem[];
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new QwenError("aborted", "搜索已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, Math.max(0, ms));
    if (signal?.aborted === true) {
      clearTimeout(timer);
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
  });

// 账号级发送错峰（webSearchMinIntervalMs，0=关）：pi-web 单进程多会话共用一个闸门。
// shortcut: 只有全局错峰一层；实测多会话并发仍常撞 429 再按账号分键排队。
let gateUntilMs = 0;

function normalizeResults(data: unknown, query: string, maxResults: number): WebSearchOutput {
  const rec = isRecord(data) ? data : {};
  const box = isRecord(rec.data) ? rec.data : rec;
  const raw = Array.isArray(box.results) ? box.results : [];
  const results: WebSearchItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const url = asNonEmptyString(entry.url);
    if (url === null) continue; // 没 url 的来源模型没法引用，丢弃
    const snippet =
      asNonEmptyString(entry.snippet) ??
      asNonEmptyString(entry.summary) ??
      asNonEmptyString(entry.content) ??
      asNonEmptyString(entry.mainBody);
    const publishedAt = asNonEmptyString(entry.published_at);
    results.push({
      title: asNonEmptyString(entry.title) ?? url,
      url,
      ...(snippet !== null ? { snippet: Array.from(snippet).slice(0, SNIPPET_MAX_CODEPOINTS).join("") } : {}),
      ...(publishedAt !== null ? { publishedAt } : {}),
    });
    if (results.length >= maxResults) break;
  }
  return { query, results };
}

export async function runWebSearch(params: {
  t1: string;
  /** pi 的会话 id，与推理共用同一条 T2 缓存 */
  piSessionId?: string;
  query: string;
  maxResults?: number;
  timeRange?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<WebSearchOutput> {
  const query = Array.from((params.query ?? "").trim()).slice(0, QUERY_MAX_CODEPOINTS).join("");
  if (query === "") throw new QwenError("schema_invalid", "搜索关键词不能为空。");
  const maxResults = Math.max(1, Math.min(50, Math.floor(params.maxResults ?? 5)));
  const count = Math.min(50, Math.max(10, Math.ceil(maxResults / 10) * 10));
  const recency = RECENCY[params.timeRange ?? ""];
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  const once = async (refresh: boolean): Promise<unknown> => {
    const t2 = await acquireT2({
      t1: params.t1,
      sessionId: params.piSessionId,
      refresh,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
    });
    // 醒来后重新抢闸门：并发的搜索都在等同一个时刻时，只有抢到槽位的先发
    for (;;) {
      const wait = gateUntilMs - Date.now();
      if (wait <= 0) break;
      await sleep(wait, params.signal);
    }
    gateUntilMs = Date.now() + CONFIG.webSearchMinIntervalMs;
    const url = `${t2.baseUrl.replace(/\/+$/, "")}${SEARCH_PATH}`;
    log("search", JSON.stringify(Array.from(query).slice(0, 12)).slice(0, 40), `count=${count}`);
    const { data } = await requestJson<unknown>(
      "云端搜索",
      url,
      {
        method: "POST",
        redirect: "error",
        headers: {
          ...maasHeaders({
            sessionId: t2.sessionId,
            requestId: crypto.randomUUID(),
            traceId: crypto.randomUUID().replaceAll("-", ""),
            accept: "application/json",
          }),
          Authorization: `Bearer ${t2.access}`,
          "Content-Type": "application/json",
          "User-Agent": "QwenWork WebSearch",
        },
        body: JSON.stringify({ query, count, ...(recency !== undefined ? { recency } : {}) }),
      },
      { fetchImpl: params.fetchImpl, signal: params.signal, timeoutMs: ATTEMPT_TIMEOUT_MS },
    );
    return data;
  };

  let authRetried = false;
  let rateRetried = false;
  let refresh = false;
  for (;;) {
    try {
      return normalizeResults(await once(refresh), query, maxResults);
    } catch (error) {
      const qwen = error instanceof QwenError ? error : null;
      const status = qwen?.status;
      if (status === 401 && !authRetried) {
        authRetried = true;
        refresh = true;
        invalidateT2(params.piSessionId);
        log("search 401，重签 T2 重试一次");
        continue;
      }
      const remaining = deadline - Date.now();
      if (status === 429 && !rateRetried && remaining > 1_000) {
        rateRetried = true;
        const hint = parseRateLimit(qwen?.message ?? "");
        await sleep(Math.min(hint?.retryAfterMs ?? RATE_FALLBACK_MS, remaining - 500), params.signal);
        continue;
      }
      // 复用推理的报错口径：限流说「限流（rate limit）」避开 pi 的 NON_RETRYABLE 词表
      throw new QwenError(qwen?.code ?? "upstream", friendlyError(qwen?.message ?? String(error)));
    }
  }
}

export function webSearchResultText(out: WebSearchOutput): string {
  if (out.results.length === 0) {
    return `联网搜索「${out.query}」：未返回可用结果。可换个说法或加 time_range 再试。`;
  }
  const lines = out.results.map((item, i) =>
    [
      `${i + 1}. ${item.title}`,
      `   ${item.url}`,
      item.publishedAt !== undefined ? `   发布：${item.publishedAt}` : null,
      item.snippet !== undefined ? `   ${item.snippet}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return `联网搜索「${out.query}」（千问办公云端搜索）命中 ${out.results.length} 条来源：\n${lines.join("\n")}`;
}
