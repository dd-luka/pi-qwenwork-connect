/**
 * T6-② 实测：被 429 拒掉的请求会不会进账本（会不会多算积分）。
 *
 * 两轮同样的提示词：A 轮 2 次成功；B 轮 12 次成功 + 若干被拒。
 * 若账本按成功次数线性 → B/A ≈ 6；若被拒也算 → B/A ≈ 8。
 *
 * 运行：node --experimental-strip-types test/t6-billing-probe.mjs
 */
const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { fetchCatalog, toProviderModels } = await import("../src/catalog.ts");
const { streamQwenwork } = await import("../src/stream.ts");
const { fetchTurnCredits, TURN_POLL_OFFSETS_MS } = await import("../src/billing.ts");
const { beginTurn, drainTurnRequestIds, normalizeDesktopSessionUuid } = await import("../src/maas.ts");

process.env.QWENWORK_RATE_LIMIT_RETRIES = "0";

const t1 = JSON.parse(readFileSync(join(process.env.HOME, ".pi/agent/auth.json"), "utf8")).qwenwork.access;
const TARGET = process.env.T6_TARGET ?? "qwen3.8-flash";
const model = toProviderModels((await fetchCatalog({ token: t1 })).models).find((m) => m.id === TARGET);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sid = "t6-bill-" + Date.now();
const uuid = normalizeDesktopSessionUuid(sid);

async function fire() {
  const stream = await streamQwenwork(model, { messages: [{ role: "user", content: "1+1=?" }] },
    { apiKey: t1, sessionId: sid, reasoning: "off" });
  for await (const ev of stream) if (ev.type === "error") return false;
  return true;
}

async function settle(turnId) {
  for (const offset of TURN_POLL_OFFSETS_MS) {
    await sleep(offset); // TURN_POLL_OFFSETS_MS 已是毫秒
    const credits = await fetchTurnCredits({ token: t1, sessionUuid: uuid, turnId }).catch((e) => String(e).slice(0, 60));
    console.log(`  +${offset / 1000}s → ${credits === null ? "未结算" : credits}`);
    if (typeof credits === "number") return credits;
  }
  return null;
}

if (process.env.T6_SKIP_A) { /* 只跑 B 轮，用已知单价比 */ }
beginTurn(sid);
let okA = 0;
for (let i = 0; i < 2; i += 1) if (await fire()) okA += 1;
const idA = drainTurnRequestIds(sid).pop();
console.log(`A 轮：成功 ${okA} 次，requestId=${idA}`);
const creditsA = await settle(idA);
console.log(`A 轮结算积分：${creditsA}`);

// 等窗口滑走，避免 B 轮一开始就被拒
console.log("等 65s 让限流窗口滑走…");
await sleep(65_000);

// B 轮：串行发（并发会绕过网关的准入计数，实测 30 并发全部通过），直到出现被拒
beginTurn(sid);
let okB = 0, rejB = 0;
while (rejB < 4 && okB + rejB < 22) {
  if (await fire()) okB += 1;
  else rejB += 1;
  await sleep(200); // 串行但不完全串行，贴近真实工具循环
}
const idB = drainTurnRequestIds(sid).pop();
console.log(`B 轮：成功 ${okB} / 被拒 ${rejB}，requestId=${idB}`);
const creditsB = await settle(idB);
console.log(`B 轮结算积分：${creditsB}`);

if (typeof creditsA === "number" && typeof creditsB === "number" && creditsA > 0) {
  const ratio = creditsB / creditsA;
  console.log(`比值 B/A = ${ratio.toFixed(2)}（只算成功 ≈ ${(okB / okA).toFixed(2)}；把被拒也算上 ≈ ${((okB + rejB) / okA).toFixed(2)}）`);
}
