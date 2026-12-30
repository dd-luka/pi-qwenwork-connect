/**
 * T6-② 最后一击：用「小并发 × 多波」在 60s 内塞进 >12 次请求，逼出 429，
 * 然后看这一轮的账本积分是按成功次数算，还是把被拒的也算上。
 *
 * 运行：node --experimental-strip-types test/t6-reject-billing.mjs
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
const sid = "t6-rej-" + Date.now();
const uuid = normalizeDesktopSessionUuid(sid);

async function fire() {
  const stream = await streamQwenwork(model, { messages: [{ role: "user", content: "1+1=?" }] },
    { apiKey: t1, sessionId: sid, reasoning: "off" });
  for await (const ev of stream) if (ev.type === "error") return false;
  return true;
}

beginTurn(sid);
let ok = 0, rej = 0, wave = 0;
while (rej < 4 && wave < 8) {
  wave += 1;
  const results = await Promise.all(Array.from({ length: 5 }, () => fire())); // 5 路并发：够快，又不至于绕过准入计数
  ok += results.filter(Boolean).length;
  rej += results.filter((v) => !v).length;
  console.log(`第 ${wave} 波：累计成功 ${ok} / 被拒 ${rej}`);
}
const turnId = drainTurnRequestIds(sid).pop();
console.log(`本轮 requestId=${turnId}，成功 ${ok} / 被拒 ${rej}`);

const started = Date.now();
for (const offset of TURN_POLL_OFFSETS_MS) {
  const wait = started + offset - Date.now();
  if (wait > 0) await sleep(wait);
  const credits = await fetchTurnCredits({ token: t1, sessionUuid: uuid, turnId }).catch((e) => String(e).slice(0, 60));
  console.log(`+${offset / 1000}s 结算：${credits === null ? "未结算" : credits}`);
  if (typeof credits === "number") {
    console.log(`每次成功折合 ${(credits / Math.max(1, ok)).toFixed(5)} 积分（基线单价约 0.0006）`);
    console.log(`若被拒也计费，每次尝试折合 ${(credits / Math.max(1, ok + rej)).toFixed(5)}`);
    break;
  }
}
