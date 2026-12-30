/**
 * T6 实测脚本（真网关，会产生 ~20 次请求）：
 *   ④ 有 thinking_policy 表的模型，reasoning_effort="none" 会不会被服务端拒
 *   ① 被 429 拒掉的请求是否计入滑窗（看 429 body 里 used 会不会继续涨）
 *   ③ retry_after 的单位（等 20% 与等满，看哪一次能过）
 *   ② 这一轮的账本扣费（含被拒请求）
 *
 * 运行：node --experimental-strip-types test/t6-probe.mjs
 * 环境变量：T6_LEVELS_ONLY=1 只跑 ④；T6_TARGET=qwen3.8-flash 换目标模型
 *
 * 注意：会打满目标模型的 12 次/分钟窗口（实测维度是 dimension:"target"，按模型分键，
 * 不影响其它模型），期间同账号其它会话用这个模型会被限流约 1 分钟。
 */
process.env.QWENWORK_RATE_LIMIT_RETRIES = "0"; // 看网关原始行为，别被插件退避盖掉

const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { fetchCatalog, toProviderModels } = await import("../src/catalog.ts");
const { streamQwenwork } = await import("../src/stream.ts");
const { parseRateLimit } = await import("../src/http.ts");
const { fetchTurnCredits, TURN_POLL_OFFSETS_MS } = await import("../src/billing.ts");
const { drainTurnRequestIds, normalizeDesktopSessionUuid, turnTransportContext } = await import("../src/maas.ts");

const t1 = JSON.parse(readFileSync(join(process.env.HOME, ".pi/agent/auth.json"), "utf8")).qwenwork.access;
const TARGET = process.env.T6_TARGET ?? "qwen3.8-flash";
const model = toProviderModels((await fetchCatalog({ token: t1 })).models).find((m) => m.id === TARGET);
if (!model) throw new Error(`目录里没有 ${TARGET}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sid = "t6-probe-" + Date.now();
const MAP = { off: "none", low: "low", medium: "high", high: "max", minimal: null };

/** 发一次请求；返回发出的 effort、思考长度、以及原始非 2xx 响应体 */
async function once(reasoning) {
  let sentEffort;
  let rawError = null;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/v1/chat/completions")) sentEffort = JSON.parse(String(init.body)).reasoning_effort;
    const res = await globalThis.fetch(url, init);
    if (!res.ok && String(url).endsWith("/v1/chat/completions")) rawError = `${res.status} ${await res.clone().text()}`;
    return res;
  };
  const stream = await streamQwenwork({ ...model, thinkingLevelMap: MAP },
    { messages: [{ role: "user", content: "1+1=?" }] },
    { apiKey: t1, sessionId: sid, reasoning, fetch: fetchImpl });
  let thinking = 0, text = "", err = null;
  for await (const ev of stream) {
    if (ev.type === "thinking_delta") thinking += String(ev.delta ?? "").length;
    if (ev.type === "text_delta") text += String(ev.delta ?? "");
    if (ev.type === "error") err = String(ev.error?.errorMessage ?? "unknown");
  }
  return { sentEffort, thinking, text: text.slice(0, 20), err, rawError };
}

console.log(`目标 ${TARGET}（倍率 ${(model.cost.input / 200).toFixed(2)}），插件退避已关`);

// ---- ④ ----
for (const level of ["off", "minimal", "low"]) {
  const r = await once(level);
  console.log(`④ ${level.padEnd(8)} 发出=${JSON.stringify(r.sentEffort)} 思考=${r.thinking} ${r.err ? "ERR " + r.rawError?.slice(0, 120) : "OK " + JSON.stringify(r.text)}`);
  await sleep(1200);
}
if (process.env.T6_LEVELS_ONLY) process.exit(0);

// ---- ①③ ----
turnTransportContext(normalizeDesktopSessionUuid(sid));
const ids = drainTurnRequestIds(sid);
let ok = 0, rejected = 0;
const trail = [];
let firstReject = null;
for (let i = 1; i <= 18; i += 1) {
  const r = await once("off");
  if (r.err === null) {
    ok += 1;
    trail.push(`ok(${ok})`);
  } else {
    rejected += 1;
    const hint = parseRateLimit(r.rawError ?? r.err);
    trail.push(`429 used=${hint?.used} after=${hint?.retryAfterMs}`);
    if (firstReject === null) firstReject = { raw: r.rawError ?? r.err, hint };
  }
  if (rejected >= 4) break;
}
console.log(`① 连发轨迹：${trail.join(" → ")}`);
console.log(`① 首个 429 原文：${firstReject === null ? "没撞上 429（窗口没打满）" : firstReject.raw?.slice(0, 320)}`);

if (firstReject?.hint?.retryAfterMs != null) {
  const R = firstReject.hint.retryAfterMs;
  await sleep(Math.max(80, Math.round(R * 0.2)));
  const early = await once("off");
  await sleep(Math.max(80, R - R * 0.2));
  const onTime = await once("off");
  console.log(`③ retry_after=${R}ms → 等 20% 后：${early.err ? "仍拒" : "通过"}；等满后：${onTime.err ? "仍拒" : "通过"}`);
  console.log(`③ 等满仍拒的原文：${onTime.rawError?.slice(0, 200) ?? "-"}`);
}

// ---- ② ----
const turnId = ids[ids.length - 1];
const desktopUuid = normalizeDesktopSessionUuid(sid);
const started = Date.now();
console.log(`② 本轮 requestId=${turnId}（成功 ${ok} / 被拒 ${rejected}），等结算…`);
for (const offset of TURN_POLL_OFFSETS_MS) {
  const wait = started + offset * 1000 - Date.now();
  if (wait > 0) await sleep(wait);
  const credits = await fetchTurnCredits({ token: t1, sessionUuid: desktopUuid, turnId }).catch((e) => `ERR ${String(e).slice(0, 80)}`);
  console.log(`② +${offset}s → ${credits === null ? "未结算" : credits}`);
  if (typeof credits === "number") break;
}
