/**
 * T7 实测脚本（真网关，会产生 ~6 次请求 + 账单轮询）：
 *   P1 插件 runWebSearch 全链路打真端点（/v1/tools/web-search 契约是否如 DSH 取证）
 *   P2 搜索用独立 requestId → 轮次账本 details 能否查到搜索自己的扣费（搜索是否计费、按 id 归集）
 *   P3 chat 与搜索共用同一 requestId → 该轮扣费是否 = chat + 搜索（归集到当前轮次是否成立）
 *      对照：另一条只 chat 的轮次。余额差做交叉验证。
 *
 * 运行：node --experimental-strip-types test/t7-search-probe.mjs
 * 结论用途：决定 search.ts 的 requestId 是自己生成还是复用 turnTransportContext。
 *
 * 实测结论（2027-01，TARGET=pro，轮询至 300s）：共用 turnId 的轮次 details 恒 = 纯 chat（0.0032，50s 已结算）；
 * 搜索 turnId 到 300s 未结算；余额差恰 = 两笔 chat（4 位精度，P1/P2/P3 三笔搜索共 0 贡献）
 * → 共享 requestId **不能**把搜索归集进轮次账，∴ 保持独立 requestId。「免计费」只定到 ≤5min 窗，
 * 站点可能批量/滞后结算，可在 qwenwork.cn 账单页隔 24h 复核；另 /user/billings/sessions/{uuid}
 * 交易列表对 T1 是 403（站点 web 会话域），插件无从枚举搜索交易。
 * 重跑：T7_TARGET=pro T7_POLL=5000,30000,60000,120000,180000,240000,300000 node --experimental-strip-types test/t7-search-probe.mjs
 */
process.env.QWENWORK_RATE_LIMIT_RETRIES = "0"; // 看网关原始行为，别被插件退避盖掉

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { CONFIG, SITE } = await import("../src/config.ts");
const { gatewayHeaders } = await import("../src/http.ts");
const { fetchCatalog, cachedModels } = await import("../src/catalog.ts");
const { acquireT2, maasHeaders, normalizeDesktopSessionUuid } = await import("../src/maas.ts");
const { fetchBalance } = await import("../src/balance.ts");
const { fetchTurnCredits, TURN_POLL_OFFSETS_MS } = await import("../src/billing.ts");
const { runWebSearch } = await import("../src/search.ts");

const t1 = JSON.parse(readFileSync(join(process.env.HOME, ".pi/agent/auth.json"), "utf8")).qwenwork.access;
if (!t1) throw new Error("auth.json 里没有 qwenwork.access，先 /login qwenwork");

const sid = "t7-probe-" + Date.now();
const uuid = normalizeDesktopSessionUuid(sid);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (row) => console.log(JSON.stringify(row));
const POLL_OFFSETS = (process.env.T7_POLL ?? "")
  .split(",")
  .map((v) => Number.parseInt(v.trim(), 10))
  .filter((v) => Number.isFinite(v) && v > 0);
const pollOffsets = POLL_OFFSETS.length > 0 ? POLL_OFFSETS : [...TURN_POLL_OFFSETS_MS];

await fetchCatalog({ token: t1 });
const TARGET = process.env.T7_TARGET ?? "pro"; // 必须选非限免档，否则账单全 null（flash 倍率 0 实测无法验证归集）
const model = cachedModels().find((m) => m.id === TARGET) ?? cachedModels()[0];
log({ step: "model", id: model.id });

const t2 = await acquireT2({ t1, sessionId: sid });
const base = t2.baseUrl.replace(/\/+$/, "");
const maas = (requestId) => ({
  ...maasHeaders({
    sessionId: t2.sessionId,
    requestId,
    traceId: crypto.randomUUID().replaceAll("-", ""),
    accept: "application/json",
  }),
  Authorization: `Bearer ${t2.access}`,
  "Content-Type": "application/json",
});
const short = (id) => String(id).slice(0, 8);
const SITE_ORIGIN = SITE.origin;
const BILL_HEADERS = {
  ...gatewayHeaders({ token: t1 }),
  "User-Agent": `QwenWork/${SITE.appVersion} (Windows; ${SITE.arch})`,
  "x-mule-language": "zh-CN",
};

async function rawSearch(requestId, query) {
  const res = await fetch(`${base}/v1/tools/web-search`, {
    method: "POST",
    headers: { ...maas(requestId), "User-Agent": "QwenWork WebSearch" },
    body: JSON.stringify({ query, count: 10 }),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* 保留状态码即可 */
  }
  return {
    status: res.status,
    results: Array.isArray(parsed?.results) ? parsed.results.length : null,
    keys: parsed === null ? text.slice(0, 120) : Object.keys(parsed).join(","),
  };
}

async function rawChat(requestId) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: maas(requestId),
    body: JSON.stringify({
      model: model.id,
      messages: [{ role: "user", content: "只回复一个字：好" }],
      stream: false,
      max_tokens: 16,
      reasoning_effort: "none",
    }),
  });
  const text = await res.text();
  let usage = null;
  try {
    usage = JSON.parse(text).usage ?? null;
  } catch {
    /* ignore */
  }
  return { status: res.status, usage };
}

const balance0 = await fetchBalance({ token: t1 }).catch(() => null);
log({ step: "balance0", remaining: balance0?.remaining ?? null });

// P1 插件链路（内部自造 requestId）
try {
  const out = await runWebSearch({ t1, piSessionId: sid, query: "千问办公 最新版本", maxResults: 3 });
  log({ step: "P1", ok: true, results: out.results.length, firstUrl: out.results[0]?.url ?? null });
} catch (error) {
  log({ step: "P1", ok: false, error: String(error.message).slice(0, 200) });
}

// P2 独立 id 的纯搜索（记全量 id，长轮询要用）
const rSearch = crypto.randomUUID();
log({ step: "P2-search", fullId: rSearch, ...(await rawSearch(rSearch, "北京 天气")) });

// P3 chat 与搜索共用 requestId（T 组）对比只 chat（C 组）
const cTurn = crypto.randomUUID();
const tTurn = crypto.randomUUID();
log({ step: "P3-chatC", fullId: cTurn, ...(await rawChat(cTurn)) });
log({ step: "P3-chatT", fullId: tTurn, ...(await rawChat(tTurn)) });
log({ step: "P3-searchT", fullId: tTurn, ...(await rawSearch(tTurn, "上海 天气")) });

// 有界轮询账单（对齐插件节奏 5s→30s→60s→120s）
const pending = { [rSearch]: null, [cTurn]: null, [tTurn]: null };
let prev = 0;
for (const at of pollOffsets) {
  await sleep(Math.max(0, at - prev));
  prev = at;
  for (const id of Object.keys(pending)) {
    if (pending[id] !== null) continue;
    const credits = await fetchTurnCredits({ token: t1, sessionUuid: uuid, turnId: id }).catch((e) => {
      log({ step: "poll-error", id: short(id), error: String(e.message).slice(0, 120) });
      return undefined;
    });
    if (credits !== null && credits !== undefined) pending[id] = credits;
  }
  log({
    step: "poll",
    atMs: at,
    searchOnly: pending[rSearch],
    chatOnly: pending[cTurn],
    chatPlusSearch: pending[tTurn],
  });
  if (Object.values(pending).every((v) => v !== null)) break;
}

const balance1 = await fetchBalance({ token: t1 }).catch(() => null);
log({
  step: "conclusion",
  remainingDelta: balance0?.remaining !== null && balance1?.remaining !== null
    ? (balance1.remaining - balance0.remaining).toFixed(4)
    : null,
  searchBilledStandalone: pending[rSearch],
  searchAttributedToTurn:
    pending[cTurn] !== null && pending[tTurn] !== null ? (pending[tTurn] - pending[cTurn]).toFixed(4) : null,
});

// 会话级账单列表：看搜索交易到底存不存在（若 details 始终 404，父集合里应有别的落法）
for (const listPath of [
  `/user/billings/sessions/${encodeURIComponent(uuid)}`,
  `/user/billings/sessions/${encodeURIComponent(uuid)}/transactions`,
]) {
  try {
    const res = await fetch(`${SITE_ORIGIN}${listPath}`, { headers: BILL_HEADERS });
    const text = await res.text();
    log({ step: "billings-list", path: listPath, status: res.status, body: text.slice(0, 600) });
    if (res.ok) break;
  } catch (error) {
    log({ step: "billings-list", path: listPath, error: String(error).slice(0, 120) });
  }
}
void CONFIG; // 保留 import 以便调试时读网关值
