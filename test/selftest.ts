/**
 * 自检：不起 pi、不发真实网络请求，用假 fetch 把三条链路的关键判断跑一遍。
 * 运行：npm install && npm test   （node --experimental-strip-types test/selftest.ts）
 *
 * 宿主包 `@earendil-works/pi-ai` 在 devDependencies 里钉住（版本跟本机 pi 对齐）：
 * streamQwenwork 那 5 条跑的是真 pi-ai 实现，验的是“我们改 baseUrl/apiKey/headers 后它真会这么发”，
 * 换成 mock 就变成自证。运行时不依赖这份副本（pi 会注入自己的模块映射）。
 */

import assert from "node:assert/strict";

import { buildAuthorizeUrl, buildRefreshBody, credentialFromPoll, exchangePat, pollDeviceToken, refreshT1 } from "../src/auth.ts";
import { cachedModels, modelDisplayName, parseCatalogPayload, fetchCatalog, resetCatalogCache, thinkingLevelMapOf, toProviderModels } from "../src/catalog.ts";
import { CONFIG, PATHS, overrideConfig, reloadFileConfig } from "../src/config.ts";
import { friendlyError, QwenError, parseRateLimit, requestJson } from "../src/http.ts";
import { acquireQuotaSlot, acquireT2, beginTurn, clearT2Cache, drainTurnRequestIds, invalidateT2, maasHeaders, noteAccountRateLimit, normalizeDesktopSessionUuid, normalizeMaasBaseUrl, rateLimitKey, t2CacheStats, turnTransportContext } from "../src/maas.ts";
import { streamQwenwork } from "../src/stream.ts";
import { composeBalanceStatus, fetchBalance, fetchTurnCredits, parseBalance } from "../src/billing.ts";
import { normalizeTitle, syncSessionTitle } from "../src/titlesync.ts";
import { runWebSearch, webSearchResultText } from "../src/search.ts";
import { resetDefaults, setValue, snapshot } from "../src/settings.ts";
import type { FetchLike } from "../src/types.ts";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import activate, { hasQwenInference, sessionTitleOf } from "../index.ts";

// 自检绝不写进真机的目录缓存（catalog.ts 每次现读这个变量）
process.env.QWENWORK_CACHE_FILE = join(tmpdir(), `qwenwork-selftest-${process.pid}.json`);
// 同理隔离真机 qwenwork.json：用户开着 titleSync/webSearch 时，「默认关」类断言不能被真机配置砸到
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "qwenwork-selftest-dir-"));

let passed = 0;
const checks: Array<[string, () => unknown | Promise<unknown>]> = [];
const test = (name: string, fn: () => unknown | Promise<unknown>) => checks.push([name, fn]);

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const sseResponse = (chunks: string[]): Response =>
  new Response(chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

// --- 1. 设备码 ---
test("授权 URL 带 PKCE 与站点参数", () => {
  const url = new URL(buildAuthorizeUrl({ challenge: "CH", nonce: "NO", machineId: "MA" }));
  assert.equal(url.origin + url.pathname, `${CONFIG.gateway}/device/selectAccounts`);
  assert.equal(url.searchParams.get("challenge"), "CH");
  assert.equal(url.searchParams.get("challenge_method"), "S256");
  assert.equal(url.searchParams.get("nonce"), "NO");
  assert.equal(url.searchParams.get("machine_id"), "MA");
  assert.ok(url.searchParams.get("client_id"));
  assert.equal(url.searchParams.get("redirect_uri"), "qwenwork-cn://");
});

test("轮询：404 继续等，出 token 才收", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    if (calls < 3) return new Response("", { status: 404 });
    return jsonResponse({
      data: {
        token: "T1",
        nonce: "N",
        code_challenge: "C",
        code_challenge_method: "S256",
        refresh_token: "R",
        expires_at: Date.now() + 3_600_000,
      },
    });
  };
  const payload = await pollDeviceToken({ nonce: "N", verifier: "V", challenge: "C", fetchImpl, intervalMs: 1 });
  assert.equal(payload.token, "T1");
  assert.equal(calls, 3);
  const credential = credentialFromPoll(payload, "MA");
  assert.equal(credential.access, "T1");
  assert.equal(credential.refresh, "R");
  assert.equal(credential.loginMethod, "device");
});

test("轮询：nonce 不匹配视为串号，直接拒", async () => {
  const fetchImpl: FetchLike = async () => jsonResponse({ data: { token: "T1", nonce: "OTHER" } });
  await assert.rejects(
    () => pollDeviceToken({ nonce: "N", verifier: "V", challenge: "C", fetchImpl, intervalMs: 1 }),
    (error: unknown) => error instanceof QwenError && error.code === "schema_invalid",
  );
});

test("轮询：网络抖动和 5xx/429 继续等，出 token 才收", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    if (calls === 1) throw new Error("ECONNRESET");
    if (calls === 2) return new Response("bad gateway", { status: 502 });
    if (calls === 3) return new Response("slow down", { status: 429 });
    return jsonResponse({ token: "T1" });
  };
  const payload = await pollDeviceToken({ nonce: "N", verifier: "V", challenge: "C", fetchImpl, intervalMs: 1, timeoutMs: 2000 });
  assert.equal(payload.token, "T1");
  assert.equal(calls, 4);
});

// --- 2. PAT 与续期 ---
test("PAT 换取 T1", async () => {
  let seen: Record<string, unknown> = {};
  const fetchImpl: FetchLike = async (url, init) => {
    seen = { url, body: JSON.parse(String(init?.body)) };
    return jsonResponse({ data: { token: "T1", refresh_token: "R1", user_id: "U1" } });
  };
  const credential = await exchangePat({ personalToken: " pt-1 ", fetchImpl });
  assert.equal(seen.url, `${CONFIG.gateway}/api/v1/jobToken/exchange`);
  assert.deepEqual(seen.body, { personal_token: "pt-1" });
  assert.equal(credential.access, "T1");
  assert.equal(credential.loginMethod, "pat");
  assert.equal(credential.userId, "U1");
});

test("T1 续期：换到新令牌并保留身份，401 视为凭据被拒", async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({ url, body: JSON.parse(String(init?.body)) });
    return jsonResponse({ device_token: "T1-new", refresh_token: "R-new", expires_in: 3600 });
  };
  const before = Date.now();
  const next = await refreshT1({
    credential: { access: "T1-old", refresh: "R-old", expires: before, teamId: "team-1", machineId: "M" },
    fetchImpl,
  });
  assert.equal(next.access, "T1-new");
  assert.equal(next.refresh, "R-new");
  assert.equal(next.teamId, "team-1");
  assert.ok(next.expires > before);
  assert.equal(seen[0]!.url, `${CONFIG.gateway}${PATHS.deviceRefresh}`);
  assert.equal(seen[0]!.body.team_id, "team-1");
  const rejectFetch: FetchLike = async () => new Response("unauthorized", { status: 401 });
  await assert.rejects(
    () => refreshT1({ credential: { access: "T1-old", refresh: "R-old", expires: 0 }, fetchImpl: rejectFetch }),
    (error: unknown) => error instanceof QwenError && error.code === "refresh_rejected",
  );
});

test("续期请求体：个人版不带 team_id", () => {
  const personal = buildRefreshBody({ access: "A", refresh: "R", expires: 0 });
  assert.equal(personal.target, "c");
  assert.equal("team_id" in personal, false);
  const biz = buildRefreshBody({ access: "A", refresh: "R", expires: 0, teamId: "T" });
  assert.equal(biz.target, "biz");
  assert.equal(biz.team_id, "T");
});

// --- 3. T2 会话 ---
test("base_url 归一化剥掉尾部 /v1", () => {
  assert.equal(normalizeMaasBaseUrl("https://maas.example.com/v1/"), "https://maas.example.com");
  assert.equal(normalizeMaasBaseUrl("https://maas.example.com"), "https://maas.example.com");
});

const makeGateway = (calls: { mint: number }): FetchLike =>
  async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      calls.mint += 1;
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: `t2-${calls.mint}`,
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 1_800_000,
        expires_at_ms: Date.now() + 1_800_000,
      });
    }
    if (url.endsWith("/v1/chat/completions")) {
      return sseResponse([
        JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "你好" } }] }),
        JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      ]);
    }
    return new Response("nope", { status: 500 });
  };

test("换账号后，旧账号在途的 T2 mint 不会写回缓存", async () => {
  clearT2Cache();
  let releaseOld: () => void = () => {};
  const oldFetch: FetchLike = async (url, init) => {
    if (!url.endsWith("/api/desktop-sessions")) throw new Error(`unexpected url: ${url}`);
    const body = JSON.parse(String(init?.body)) as { session_id: string };
    return new Promise<Response>((resolve) => {
      releaseOld = () =>
        resolve(jsonResponse({
          access_token: "T2-old",
          session_id: body.session_id,
          base_url: "https://maas.example.com",
          ttl_ms: 1_800_000,
          expires_at_ms: Date.now() + 1_800_000,
        }));
    });
  };
  const newFetch: FetchLike = async (url, init) => {
    if (!url.endsWith("/api/desktop-sessions")) throw new Error(`unexpected url: ${url}`);
    const body = JSON.parse(String(init?.body)) as { session_id: string };
    return jsonResponse({
      access_token: "T2-new",
      session_id: body.session_id,
      base_url: "https://maas.example.com",
      ttl_ms: 1_800_000,
      expires_at_ms: Date.now() + 1_800_000,
    });
  };
  try {
    const oldPromise = acquireT2({ t1: "T1-old", sessionId: "acct-switch", fetchImpl: oldFetch });
    await new Promise((resolve) => setImmediate(resolve));
    const fresh = await acquireT2({ t1: "T1-new", sessionId: "acct-switch", fetchImpl: newFetch });
    assert.equal(fresh.access, "T2-new");
    releaseOld();
    assert.equal((await oldPromise).access, "T2-old");
    const cached = await acquireT2({ t1: "T1-new", sessionId: "acct-switch", fetchImpl: newFetch });
    assert.equal(cached.access, "T2-new", "旧账号的 T2 不该覆盖缓存");
  } finally {
    clearT2Cache();
  }
});

test("acquireT2：同会话复用，换会话另开", async () => {
  clearT2Cache();
  const calls = { mint: 0 };
  const fetchImpl = makeGateway(calls);
  const a = await acquireT2({ t1: "T1", sessionId: "pi-session-1", fetchImpl });
  const b = await acquireT2({ t1: "T1", sessionId: "pi-session-1", fetchImpl });
  const c = await acquireT2({ t1: "T1", sessionId: "pi-session-2", fetchImpl });
  assert.equal(a.access, "t2-1");
  assert.equal(b.access, "t2-1");
  assert.equal(c.access, "t2-2");
  assert.equal(calls.mint, 2);
  assert.match(a.sessionId, /^[0-9a-f-]{36}$/);
  const d = await acquireT2({ t1: "T1", sessionId: "pi-session-1", fetchImpl, refresh: true });
  assert.equal(d.access, "t2-3");
  invalidateT2("pi-session-2");
  const e = await acquireT2({ t1: "T1", sessionId: "pi-session-2", fetchImpl });
  assert.equal(e.access, "t2-4");
  clearT2Cache();
});

test("T2 缓存有界：超过 maxCachedSessions 会剪掉最旧的", async () => {
  const calls = { mint: 0 };
  try {
    overrideConfig("maxCachedSessions", "3");
    clearT2Cache();
    const fetchImpl = makeGateway(calls);
    for (let i = 0; i < 6; i++) {
      await acquireT2({ t1: "T1", sessionId: `bounded-${i}`, fetchImpl });
    }
    assert.equal(t2CacheStats().sessions, 3, `缓存应剪到 3 条，实际 ${t2CacheStats().sessions}`);
  } finally {
    overrideConfig("maxCachedSessions", null);
    clearT2Cache();
  }
});

test("MaaS 头：带会话与关联 id，不带 Authorization", () => {
  const turn = turnTransportContext("S");
  const headers = maasHeaders({ sessionId: "S", ...turn });
  assert.equal(headers["x-session-id"], "S");
  assert.match(headers["x-mm-client-request-id"], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(headers["x-mm-client-trace-id"], /^[0-9a-f]{32}$/);
  assert.equal("x-mm-request-set" in headers, false, "官方桌面端不发 x-mm-request-set");
  assert.equal("Authorization" in headers, false);
});

// --- 4. 模型目录 ---
test("目录解析：过滤 disable、协议统一 openai、倍率拼进名称", () => {
  const payload = {
    catalog: [
      { key: "qwen-max", display_name: "Qwen Max", protocol: "openai/chat-completions", price_factor: 2.5, is_default: true, max_output_tokens: 8192 },
      { key: "claude-x", display_name: "Claude X", protocol: "anthropic/messages", is_vl: true, thinking_config: { enabled: true } },
      { key: "gone", enable: false },
    ],
  };
  const models = parseCatalogPayload(payload);
  assert.deepEqual(models.map((m) => m.id), ["qwen-max", "claude-x"]);
  assert.equal(models[0]!.api, "openai-completions");
  assert.equal(models[0]!.billingRate, 2.5);
  assert.equal(models[0]!.isDefault, true);
  // 目录标 anthropic，也一律按 openai-completions 交给插件的 streamSimple（网关两边都通）
  assert.equal(models[1]!.api, "openai-completions");
  assert.equal(models[1]!.reasoning, true);
  assert.equal(models[1]!.supportsImages, true);
  const provider = toProviderModels(models);
  assert.equal(provider[1]!.input.includes("image"), true);
  // 倍率换算成积分单价（每百万 token，实测基准 x1 = 输入 200 / 输出 800 / 缓存读 4）；无倍率→全 0
  assert.deepEqual(provider[0]!.cost, { input: 500, output: 2000, cacheRead: 10, cacheWrite: 500 });
  assert.deepEqual(provider[1]!.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(provider[0]!.name, "Qwen Max x 2.50"); // 倍率拼进模型名，pi-web 列表才看得见
  assert.match(String(provider[0]!.label), /x 2\.50/);
  // 标准/高级 加站点前缀；倍率 0 写限免；其它模型名不动
  assert.equal(modelDisplayName({ name: "标准", billingRate: 0 }), "千问办公 · 标准 限免");
  assert.equal(modelDisplayName({ name: "高级", billingRate: 1 }), "千问办公 · 高级 x 1.00");
  assert.equal(modelDisplayName({ name: "Qwen3.8-Flash", billingRate: 0.1 }), "Qwen3.8-Flash x 0.10");
  assert.equal(modelDisplayName({ name: "Qwen3.8-Flash", billingRate: null }), "Qwen3.8-Flash");

  try {
    overrideConfig("protocolOverride", "claude-x=anthropic-messages");
    assert.equal(parseCatalogPayload(payload)[1]!.api, "anthropic-messages");
  } finally {
    overrideConfig("protocolOverride", null);
  }
});

test("目录空列表报错而不是静默", () => {
  assert.throws(
    () => parseCatalogPayload({ catalog: [{ key: "a", enable: false }] }),
    (error: unknown) => error instanceof QwenError && error.code === "schema_invalid",
  );
});

test("fetchCatalog 用 fetchImpl 且写缓存", async () => {
  let hits = 0;
  const fetchImpl: FetchLike = async () => {
    hits += 1;
    return jsonResponse({ catalog: [{ key: "m1", display_name: "M1", format: "openai" }] });
  };
  const first = await fetchCatalog({ token: "T1", fetchImpl, force: true });
  assert.equal(first.models[0]!.id, "m1");
  const second = await fetchCatalog({ token: "T1", fetchImpl });
  assert.equal(second.source, "cache");
  assert.equal(hits, 1);
});

// --- 4.5 思考档映射（thinking_policy）---
test("thinkingLevelMapOf：无表时只修 off，其它档原样透传", () => {
  assert.deepEqual(thinkingLevelMapOf({}), { off: "none" });
});

test("thinkingLevelMapOf：按网关表映射，auto→medium，表外 minimal 隐藏", () => {
  assert.deepEqual(
    thinkingLevelMapOf({ auto: { effort: "medium" }, low: { effort: "low" }, high: { effort: "xhigh" } }),
    { off: "none", low: "low", medium: "medium", high: "xhigh", minimal: null },
  );
  // xhigh / max 只在表里给了才存在（pi 靠这个决不展示该档）；表里真给了 minimal 就用它
  assert.deepEqual(thinkingLevelMapOf({ high: { effort: "max" }, max: { effort: "max" } }), {
    off: "none",
    high: "max",
    max: "max",
    minimal: null,
  });
  assert.deepEqual(thinkingLevelMapOf({ minimal: { effort: "minimal" }, high: { effort: "max" } }), {
    off: "none",
    minimal: "minimal",
    high: "max",
  });
});

test("目录解析：thinking_policy 进 thinkingLevelMap 并透到 provider 模型", () => {
  const models = parseCatalogPayload({
    catalog: [
      { key: "flash", is_reasoning: true },
      {
        key: "qwen3.8-max-preview",
        is_reasoning: true,
        thinking_policy: { default_level: "auto", levels: { auto: { effort: "medium" }, low: { effort: "low" }, high: { effort: "xhigh" } } },
      },
    ],
  });
  assert.deepEqual(models[0]!.thinkingLevelMap, { off: "none" });
  assert.deepEqual(models[1]!.thinkingLevelMap, { off: "none", low: "low", high: "xhigh", medium: "medium", minimal: null });
  const provider = toProviderModels(models);
  assert.deepEqual(provider[1]!.thinkingLevelMap, models[1]!.thinkingLevelMap);
});

// --- 5. 端到端委托 ---
test("streamQwenwork：mint + /v1/chat/completions + T2 头", async () => {
  clearT2Cache();
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const base = makeGateway({ mint: 0 });
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (typeof url === "string" && url.endsWith("/v1/chat/completions")) {
      seen.push({ url, headers: { ...headers, ...(init?.headers instanceof Headers ? Object.fromEntries(init.headers) : {}) } });
    }
    return base(url, init);
  };
  const model = {
    id: "qwen-max",
    name: "Qwen Max",
    provider: "qwenwork",
    api: "openai-completions",
    baseUrl: "unset",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
  const stream = await streamQwenwork(
    model,
    { messages: [{ role: "user", content: "hi" }] },
    { apiKey: "T1", sessionId: "pi-e2e", fetch: fetchImpl },
  );
  let text = "";
  let errored: string | null = null;
  for await (const event of stream) {
    if (event.type === "text_delta") text += String((event as { delta?: string }).delta ?? "");
    if (event.type === "error") {
      const error = (event as { error?: { errorMessage?: string } }).error;
      errored = error?.errorMessage ?? "unknown";
    }
  }
  assert.equal(errored, null, `委托报错：${errored}`);
  assert.equal(text, "你好");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://maas.example.com/v1/chat/completions");
  assert.equal(seen[0]!.headers.authorization ?? seen[0]!.headers.Authorization, "Bearer t2-1");
  assert.match(String(seen[0]!.headers["x-session-id"]), /^[0-9a-f-]{36}$/);
  clearT2Cache();
});

// --- 6. 报错文案 ---
test("requestJson：已中止的 signal 不发请求", async () => {
  const ac = new AbortController();
  ac.abort();
  let called = 0;
  await assert.rejects(
    () =>
      requestJson("x", "https://example.test", {}, {
        signal: ac.signal,
        fetchImpl: async () => ((called += 1), new Response("{}")),
      }),
    (error: unknown) => error instanceof QwenError && error.code === "aborted",
  );
  assert.equal(called, 0, "已取消的请求不该发出");
});

test("友好报错分类", () => {
  assert.match(friendlyError("HTTP 429 Too Many Requests"), /限流/);
  assert.match(friendlyError("insufficient quota"), /额度不足/);
  assert.match(friendlyError("401 Unauthorized"), /登录态失效/);
  assert.match(friendlyError("something odd"), /请求失败/);
});

// --- 6b. 429 限流退避（账号+模型 60s 滑窗）---
// 网关真实形状（retry_after 在 body 里，不在响应头）；测试里用 0 秒免等待
const RATE_LIMIT_BODY = {
  error: {
    message:
      '429: {"code":"quota_exceeded","details":{"dimension":"target","limit":12,"resource":"llm","scope":"user","used":12},"message":"llm requests_per_minute quota exceeded at user scope","param":null,"retry_after":0}',
  },
};

const chatModel = {
  id: "qwen-max",
  name: "Qwen Max",
  provider: "qwenwork",
  api: "openai-completions",
  baseUrl: "unset",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8192,
};

const okSse = (content: string): Response =>
  sseResponse([
    JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content } }] }),
    JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
  ]);

const drain = async (
  stream: Awaited<ReturnType<typeof streamQwenwork>>,
): Promise<{ text: string; errored: string | null }> => {
  let text = "";
  let errored: string | null = null;
  for await (const event of stream) {
    if (event.type === "text_delta") text += String((event as { delta?: string }).delta ?? "");
    if (event.type === "error")
      errored = String((event as { error?: { errorMessage?: string } }).error?.errorMessage ?? "unknown");
  }
  return { text, errored };
};

test("友好报错：每分钟限流不判为额度不足，且文案不命中 pi 的终局分类", () => {
  const out = friendlyError(RATE_LIMIT_BODY.error.message, 3);
  assert.match(out, /限流/);
  assert.doesNotMatch(out, /额度不足/);
  assert.match(out, /rate limit/i, "得命中 pi 的可重试词表");
  assert.doesNotMatch(out, /quota exceeded/i, "抄原话会被 pi 判为终局错误");
  assert.match(out, /已自动重试 3 次/);
});

test("streamQwenwork：429 退避后重发，复用同一条 T2", async () => {
  clearT2Cache();
  let mint = 0;
  let chats = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      mint += 1;
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: `t2-${mint}`,
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 1_800_000,
        expires_at_ms: Date.now() + 1_800_000,
      });
    }
    if (url.endsWith("/v1/chat/completions")) {
      chats += 1;
      if (chats === 1) return jsonResponse(RATE_LIMIT_BODY, 429);
      return okSse("限流后成功");
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    const stream = await streamQwenwork(
      chatModel,
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "T1-rate-ok", sessionId: "rate-retry", fetch: fetchImpl },
    );
    const { text, errored } = await drain(stream);
    assert.equal(errored, null, `限流重试不该报错：${errored}`);
    assert.equal(text, "限流后成功");
    assert.equal(chats, 2, `应只重发一次，实际 ${chats} 次`);
    assert.equal(mint, 1, "限流重试不该重开桌面会话");
  } finally {
    clearT2Cache();
  }
});

test("streamQwenwork：限流重试有上限，最终报错仍能让 pi 再兜一轮", async () => {
  clearT2Cache();
  let chats = 0;
  const fetchImpl: FetchLike = async (url) => {
    if (url.endsWith("/api/desktop-sessions")) {
      return jsonResponse({
        access_token: "t2-1",
        session_id: normalizeDesktopSessionUuid("rate-exhaust"),
        base_url: "https://maas.example.com/v1",
        ttl_ms: 1_800_000,
        expires_at_ms: Date.now() + 1_800_000,
      });
    }
    if (url.endsWith("/v1/chat/completions")) {
      chats += 1;
      return jsonResponse(RATE_LIMIT_BODY, 429);
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    const stream = await streamQwenwork(
      chatModel,
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "T1-rate-exhaust", sessionId: "rate-exhaust", fetch: fetchImpl },
    );
    const { errored } = await drain(stream);
    assert.ok(errored !== null, "一直限流应该报错");
    assert.equal(chats, 1 + CONFIG.rateLimitMaxRetries, `重试次数超上限：${chats}`);
    assert.match(errored, /rate limit/i);
    assert.doesNotMatch(errored, /quota exceeded/i);
  } finally {
    clearT2Cache();
  }
});

test("限流闸门（账号+模型）：同键并发一起退避，不同模型不受牵连，中止能立即放行", async () => {
  const account = rateLimitKey("T1-gate", "flash");
  const otherModel = rateLimitKey("T1-gate", "pro");
  assert.equal(await acquireQuotaSlot(account), 0, "未限流时不该等待");
  noteAccountRateLimit(account, 120);
  const waited = await acquireQuotaSlot(account);
  assert.ok(waited >= 100, `应等满约 120ms，实际 ${waited}`);
  assert.ok(waited <= 1_500, `等待不该远超 retry_after + 抖动（负载高时定时器会拖后），实际 ${waited}`);
  // setTimeout 可能比 Date.now 基准早 1ms 触发（两套时钟取整），严格 0 在负载下偶发失败——这是之前 flake 的根因
  const afterRelease = await acquireQuotaSlot(account);
  assert.ok(afterRelease <= 5, `放行后不该再等，实际 ${afterRelease}ms`);
  assert.equal(await acquireQuotaSlot(otherModel), 0, "限额按模型分键，另一个模型不该被拖住");

  const controller = new AbortController();
  noteAccountRateLimit(account, 5_000);
  setTimeout(() => controller.abort(), 20);
  const abortedWait = await acquireQuotaSlot(account, controller.signal);
  assert.ok(abortedWait < 3_000, `中止应提前放行（闸门还挂着 5s），实际等了 ${abortedWait}ms`);
});

test("限流识别：实测网关 body 的形状（type:rate_limit_error，retry_after 单位是秒）", () => {
  // 2026-12-30 真网关原文（去掉尾部无关字段）
  const raw =
    '429 {"error":{"code":"quota_exceeded","details":{"dimension":"target","limit":12,"resource":"llm","scope":"user","target":"flash","used":12},"message":"llm requests_per_minute quota exceeded at user scope","retry_after":3,"type":"rate_limit_error"}}';
  assert.deepEqual(parseRateLimit(raw), { retryAfterMs: 3_000, limit: 12, used: 12 });
  // 只有 type 没有状态码也要认出来
  assert.notEqual(parseRateLimit('{"error":{"type":"rate_limit_error"}}'), null);
});

// --- 6c. 档位映射真的进了请求体 ---
test("thinkingLevelMap：pi 的 high 按表发成服务端的 xhigh", async () => {
  clearT2Cache();
  let sent: Record<string, unknown> | null = null;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: "t2-1",
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 1_800_000,
        expires_at_ms: Date.now() + 1_800_000,
      });
    }
    if (url.endsWith("/v1/chat/completions")) {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return okSse("好");
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    const stream = await streamQwenwork(
      { ...chatModel, reasoning: true, thinkingLevelMap: { off: "none", high: "xhigh" } },
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "T1-map", sessionId: "map-probe", reasoning: "high", fetch: fetchImpl },
    );
    for await (const event of stream) void event;
    assert.equal((sent as { reasoning_effort?: string } | null)?.reasoning_effort, "xhigh");
  } finally {
    clearT2Cache();
  }
});

// --- 7. /qwenwork 命令面 ---
test("activate 注册 /qwenwork，五个子命令分支都有回话", async () => {
  const savedFetch = globalThis.fetch;
  const spoken: string[] = [];
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  try {
    overrideConfig("gateway", "https://gateway.test");
    clearT2Cache();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/desktop/chat-modes")) {
        return jsonResponse({ catalog: [{ key: "m1", display_name: "M1", format: "openai/chat-completions" }] });
      }
      if (url.endsWith("/api/desktop-sessions")) {
        return jsonResponse({
          access_token: "t2-cmd",
          session_id: (JSON.parse(String(init?.body)) as { session_id: string }).session_id,
          base_url: "https://maas.example.com/v1",
          ttl_ms: 1_800_000,
          expires_at_ms: Date.now() + 1_800_000,
        });
      }
      throw new Error(`命令面不该请求这个 URL：${url}`);
    }) as typeof fetch;
    activate({
      registerProvider: () => {},
      registerCommand: (_name: string, cfg: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = cfg;
      },
    } as never);
    assert.ok(command, "没注册 /qwenwork 命令");
    const ctx = {
      modelRegistry: { getApiKeyForProvider: async () => "T1-cmd" },
      ui: { notify: (message: string) => spoken.push(message) },
    };
    for (const sub of ["status", "refresh", "doctor", "logout", "瞎写"]) {
      await command.handler(sub, ctx);
    }
    assert.equal(spoken.length, 5, spoken.join(" / "));
    assert.match(spoken[0]!, /已登录/);
    assert.match(spoken[1]!, /已刷新模型目录：1 个/);
    assert.match(spoken[2]!, /T2 https:\/\/maas\.example\.com/);
    assert.match(spoken[3]!, /T2 缓存/);
    assert.match(spoken[4]!, /已登录/);
  } finally {
    globalThis.fetch = savedFetch;
    overrideConfig("gateway", null);
    clearT2Cache();
  }
});

test("没设 QWENWORK_PAT 时 oauth.login 走设备码（回归：undefined 被塞进 PAT 分支报 trim 崩）", async () => {
  const savedFetch = globalThis.fetch;
  const authUrls: string[] = [];
  let providerCfg:
    | { oauth: { login: (cb: { onAuth?: (i: { url: string }) => void }) => Promise<{ access: string }> } }
    | undefined;
  try {
    overrideConfig("gateway", "https://gateway.test");
    overrideConfig("personalAccessToken", ""); // 模拟容器里没设 QWENWORK_PAT
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(PATHS.devicePoll)) {
        // 不回 nonce，走「未附带校验字段」分支；nonce/challenge 不匹配已有专门用例
        return jsonResponse({ data: { token: "T1-web", refresh_token: "R1-web", user_id: "U1" } });
      }
      if (url.endsWith(PATHS.chatModes)) {
        return jsonResponse({ catalog: [{ key: "m1", display_name: "M1", format: "openai/chat-completions" }] });
      }
      throw new Error(`登录流程不该请求这个 URL：${url}`);
    }) as typeof fetch;
    activate({
      registerProvider: (_id: string, cfg: unknown) => {
        providerCfg = cfg as typeof providerCfg;
      },
      registerCommand: () => {},
    } as never);
    const credential = await providerCfg!.oauth.login({ onAuth: (i) => authUrls.push(i.url) });
    assert.equal(authUrls.length, 1, "没弹出设备码授权链接");
    assert.match(authUrls[0]!, /\/device\/selectAccounts\?/);
    assert.equal(credential.access, "T1-web");
  } finally {
    overrideConfig("gateway", null);
    overrideConfig("personalAccessToken", null);
    globalThis.fetch = savedFetch;
  }
});

test("首次会话提示：未登录只提示一次，已登录不提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qw-first-run-"));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir; // 别把标记写进真机 agent 目录
  const spoken: string[] = [];
  const handlers: Array<(data: unknown, ctx: unknown) => Promise<void>> = [];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (_event: string, fn: (data: unknown, ctx: unknown) => Promise<void>) => {
      handlers.push(fn);
    },
  } as never);
  assert.ok(handlers.length > 0, "没挂上 session_start");
  const fire = async (ctx: unknown) => {
    for (const fn of handlers) await fn(undefined, ctx);
  };
  const makeCtx = (key: string | undefined) => ({
    hasUI: true,
    ui: { notify: (message: string) => spoken.push(message) },
    modelRegistry: { getApiKeyForProvider: async () => key },
  });
  try {
    await fire(makeCtx(undefined));
    assert.equal(spoken.length, 1, "第一次进会话该提示登录");
    await fire(makeCtx(undefined));
    assert.equal(spoken.length, 1, `提示只该出现一次，实际 ${spoken.length} 次`);
    assert.match(spoken[0]!, /设置 › 模型/);
    await fire(makeCtx("T1-logged-in"));
    assert.equal(spoken.length, 1, "已登录不该再提示");
    await fire({ ...makeCtx(undefined), hasUI: false });
    assert.equal(spoken.length, 1, "无 UI 场景不该提示");
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("积分余额：parseBalance 只认 quota，结构不符返回 null", () => {
  assert.deepEqual(parseBalance({ data: { quota: { remaining: 1034.9958, exceeded: false } } }), {
    remaining: 1034.9958,
    exceeded: false,
  });
  assert.equal(parseBalance({ data: { quota: { remaining: null, exceeded: true } } })?.exceeded, true);
  assert.equal(parseBalance({ data: {} }), null);
  assert.equal(parseBalance({ data: { quota: { remaining: "1035" } } })?.remaining, null);
  assert.equal(parseBalance(null), null);
});

test("积分余额：fetchBalance 走网关 account-context，带版本头和 Bearer", async () => {
  let seenUrl = "";
  let seenAuth = "";
  let seenVersion = "";
  let seenUA = "";
  const fetchImpl = ((url: string, init?: RequestInit) => {
    seenUrl = url;
    const headers = init?.headers as Record<string, string>;
    seenAuth = headers.Authorization ?? "";
    seenVersion = headers["X-QwenWork-Version"] ?? "";
    seenUA = headers["User-Agent"] ?? "";
    return Promise.resolve(
      jsonResponse({ code: "ok", data: { quota: { remaining: 668.09, exceeded: false } } }),
    );
  }) satisfies FetchLike;
  const balance = await fetchBalance({ token: "T1-fake", fetchImpl });
  assert.equal(balance?.remaining, 668.09);
  assert.equal(balance?.exceeded, false);
  assert.ok(seenUrl.startsWith(`${CONFIG.gateway}/api/v1/adapter/user/account-context?include=`), seenUrl);
  assert.equal(seenAuth, "Bearer T1-fake");
  assert.ok(seenVersion.length > 0, "缺 X-QwenWork-Version 头");
  assert.ok(seenUA.startsWith("qoderwork/"), "通用 UA 应为官方 qoderwork/ 前缀");
});

test("积分状态栏：当前模型不是千问办公时清空，不取密钥不联网", async () => {
  const events: Array<[string, (d: unknown, c: unknown) => void]> = [];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (d: unknown, c: unknown) => void) => {
      events.push([event, fn]);
    },
  } as never);
  const status: Array<string | undefined> = [];
  let keyTouched = false;
  const ctx = {
    model: { provider: "deepseek" },
    ui: { setStatus: (_id: string, text?: string) => void status.push(text) },
    modelRegistry: { getApiKeyForProvider: async () => void (keyTouched = true) },
  };
  for (const [event, fn] of events) if (event === "session_start" || event === "model_select") fn(undefined, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(status.length >= 1, "没调 setStatus");
  assert.ok(status.every((s) => s === undefined), `非千问办公模型该清空，实际 ${JSON.stringify(status)}`);
  assert.equal(keyTouched, false, "不该去取密钥");
});

test("积分状态栏：切走模型后，在途的旧余额请求不覆盖状态栏", async () => {
  const events: Array<[string, (d: unknown, c: unknown) => void]> = [];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (d: unknown, c: unknown) => void) => void events.push([event, fn]),
  } as never);
  const savedFetch = globalThis.fetch;
  let release: () => void = () => {};
  try {
    globalThis.fetch = (async () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(jsonResponse({ data: { quota: { remaining: 50, exceeded: false } } }));
      })) as typeof fetch;
    const status: Array<string | undefined> = [];
    const ctx = {
      model: { provider: "qwenwork" },
      ui: { setStatus: (_id: string, text?: string) => void status.push(text) },
      sessionManager: { getSessionId: () => "s-balance-race" },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    const fire = (event: string, c: unknown): void => {
      for (const [e, fn] of events) if (e === event) fn(undefined, c);
    };
    fire("session_start", ctx);
    await new Promise((resolve) => setImmediate(resolve));
    fire("model_select", { ...ctx, model: { provider: "deepseek" } });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(status.at(-1), undefined, `切走模型后不该再画余额：${JSON.stringify(status)}`);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("按轮账本：负数=已结算，零/正/404=未结算", async () => {
  const cases: Array<[unknown, number | null]> = [
    [{ code: "ok", data: { transaction_amount: "-3.215" } }, 3.215],
    [{ code: "ok", data: { transaction_amount: -1 } }, 1],
    [{ code: "ok", data: { transaction_amount: "0" } }, null],
    [{ code: "ok", data: { transaction_amount: 2 } }, null],
    [{ code: "ok", data: {} }, null],
  ];
  for (const [body, expected] of cases) {
    const balance = await fetchTurnCredits({
      token: "T1",
      sessionUuid: "s-1",
      turnId: "t-1",
      fetchImpl: () => Promise.resolve(jsonResponse(body)),
    });
    assert.equal(balance, expected, JSON.stringify(body));
  }
  const missing = await fetchTurnCredits({
    token: "T1",
    sessionUuid: "s-1",
    turnId: "t-1",
    fetchImpl: () => Promise.resolve(new Response("nope", { status: 404 })),
  });
  assert.equal(missing, null);
  let billingHeaders: Record<string, string> = {};
  await fetchTurnCredits({
    token: "T1",
    sessionUuid: "s-1",
    turnId: "t-1",
    fetchImpl: ((_url: string, init?: RequestInit) => {
      billingHeaders = init?.headers as Record<string, string>;
      return Promise.resolve(jsonResponse({ code: "ok", data: { transaction_amount: -1 } }));
    }) satisfies FetchLike,
  });
  assert.ok(billingHeaders["User-Agent"]?.startsWith("QwenWork/"), "计费 UA 要带 QwenWork/ 前缀");
  assert.equal(billingHeaders["User-Agent"], `QwenWork/2.10.0 (Windows; x64)`);
  assert.equal(billingHeaders["X-QwenWork-Platform"], "win32");
  assert.equal(billingHeaders["X-QwenWork-Arch"], "x64");
  assert.equal(billingHeaders["x-mule-language"], "zh-CN");
});

test("状态栏文案：标签灰色，余额绿加粗、上轮黄", () => {
  assert.equal(composeBalanceStatus(1034.9958, false, null), "千问办公积分 \u001b[1;32m1035.00\u001b[0m");
  assert.equal(
    composeBalanceStatus(1035, false, 3.215),
    "千问办公积分 \u001b[1;32m1035.00\u001b[0m · 上轮 \u001b[33m-3.21\u001b[0m",
  );
  assert.equal(
    composeBalanceStatus(0, true, 1),
    "千问办公积分 \u001b[1;32m0.00\u001b[0m（已超额） · 上轮 \u001b[33m-1.00\u001b[0m",
  );
});

test("requestId 登记：同轮复用同一个 id，drain 后清空", () => {
  const first = turnTransportContext("drain-me").requestId;
  const sameTurn = turnTransportContext("drain-me").requestId;
  assert.equal(sameTurn, first, "同轮内多次请求应复用同一 x-mm-client-request-id");
  assert.deepEqual(drainTurnRequestIds("drain-me"), [first]);
  assert.equal(drainTurnRequestIds("drain-me").length, 0);
  const nextTurn = turnTransportContext("drain-me").requestId;
  assert.notEqual(nextTurn, first, "新一轮应换新的 requestId");
});

// --- 8. 目录缓存与 T2 轮换 ---
test("resetCatalogCache 会重新从磁盘加载目录", () => {
  const file = join(tmpdir(), `qwenwork-disk-${process.pid}.json`);
  const saved = process.env.QWENWORK_CACHE_FILE;
  try {
    writeFileSync(file, JSON.stringify({ fetchedAt: 0, payload: { catalog: [{ key: "disk-model" }] } }));
    process.env.QWENWORK_CACHE_FILE = file;
    resetCatalogCache();
    assert.equal(cachedModels()[0]?.id, "disk-model");
  } finally {
    if (saved === undefined) delete process.env.QWENWORK_CACHE_FILE;
    else process.env.QWENWORK_CACHE_FILE = saved;
    resetCatalogCache();
    rmSync(file, { force: true });
  }
});

test("T2 轮换失败：旧令牌未过期时沿用并静默 30s，不重新 mint", async () => {
  clearT2Cache();
  let mint = 0;
  let exchange = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      mint += 1;
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: `t2-${mint}`,
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 10_000,
        expires_at_ms: Date.now() + 10_000,
      });
    }
    if (url.endsWith("/v1/access-tokens/exchange")) {
      exchange += 1;
      return new Response("busy", { status: 503 });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    const first = await acquireT2({ t1: "T1", sessionId: "rot-fail", fetchImpl });
    const future = Date.now() + 6_000; // 进入 ttl/2 轮换窗口但还没过期
    const second = await acquireT2({ t1: "T1", sessionId: "rot-fail", fetchImpl, now: future });
    const third = await acquireT2({ t1: "T1", sessionId: "rot-fail", fetchImpl, now: future });
    assert.equal(second.access, first.access, "旧令牌未过期应沿用");
    assert.equal(third.access, first.access);
    assert.equal(mint, 1, `不该重新 mint，实际 ${mint}`);
    assert.equal(exchange, 1, "静默期内不该重复轮换");
  } finally {
    clearT2Cache();
  }
});

test("T2 轮换成功：用旧令牌换新令牌并缓存", async () => {
  clearT2Cache();
  let mint = 0;
  let exchange = 0;
  let seenAuth = "";
  let seenTtl: unknown;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      mint += 1;
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: `t2-${mint}`,
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 10_000,
        expires_at_ms: Date.now() + 10_000,
      });
    }
    if (url.endsWith("/v1/access-tokens/exchange")) {
      exchange += 1;
      seenAuth = (init?.headers as Record<string, string>).Authorization;
      seenTtl = (JSON.parse(String(init?.body)) as { ttl_ms: unknown }).ttl_ms;
      return jsonResponse({ access_token: "t2-rot", expires_in: 1800 });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    await acquireT2({ t1: "T1", sessionId: "rot-ok", fetchImpl });
    const rotated = await acquireT2({ t1: "T1", sessionId: "rot-ok", fetchImpl, now: Date.now() + 6_000 });
    assert.equal(rotated.access, "t2-rot");
    assert.equal(seenAuth, "Bearer t2-1");
    assert.equal(seenTtl, 10_000);
    const cached = await acquireT2({ t1: "T1", sessionId: "rot-ok", fetchImpl, now: Date.now() + 7_000 });
    assert.equal(cached.access, "t2-rot");
    assert.equal(exchange, 1, "新令牌已在缓存里，不该再轮换");
  } finally {
    clearT2Cache();
  }
});

// --- 9. 推理 401 重试 ---
test("streamQwenwork：T2 401 且未吐字时重开一次并重试", async () => {
  clearT2Cache();
  let mint = 0;
  let chats = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url.endsWith("/api/desktop-sessions")) {
      mint += 1;
      const body = JSON.parse(String(init?.body)) as { session_id: string };
      return jsonResponse({
        access_token: `t2-${mint}`,
        session_id: body.session_id,
        base_url: "https://maas.example.com/v1",
        ttl_ms: 1_800_000,
        expires_at_ms: Date.now() + 1_800_000,
      });
    }
    if (url.endsWith("/v1/chat/completions")) {
      chats += 1;
      if (chats === 1) return jsonResponse({ error: { message: "401 unauthorized" } }, 401);
      return sseResponse([
        JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "重试成功" } }] }),
        JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      ]);
    }
    throw new Error(`unexpected url: ${url}`);
  };
  try {
    const stream = await streamQwenwork(
      {
        id: "qwen-max",
        name: "Qwen Max",
        provider: "qwenwork",
        api: "openai-completions",
        baseUrl: "unset",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "T1", sessionId: "retry-session", fetch: fetchImpl },
    );
    let text = "";
    let errored: string | null = null;
    for await (const event of stream) {
      if (event.type === "text_delta") text += String((event as { delta?: string }).delta ?? "");
      if (event.type === "error") errored = String((event as { error?: { errorMessage?: string } }).error?.errorMessage ?? "unknown");
    }
    assert.equal(errored, null, `重试不该报错：${errored}`);
    assert.equal(text, "重试成功");
    assert.equal(chats, 2, `应只重试一次，实际请求 ${chats} 次`);
    assert.equal(mint, 2, "重试前应作废旧 T2 重新 mint");
  } finally {
    clearT2Cache();
  }
});

// --- 10. 计费轮询时间表 ---
test("计费轮询：429 暂停不丢 id，到点重试并更新上轮", async () => {
  const events: Record<string, (data: unknown, ctx: unknown) => unknown> = {};
  const timers: Array<{ at: number; fn: () => void }> = [];
  let clock = 1_000_000;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    const target = clock + ms;
    for (;;) {
      await flush();
      timers.sort((a, b) => a.at - b.at);
      const next = timers.find((timer) => timer.at <= target);
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.fn();
    }
    clock = target;
    await flush();
  };
  const savedFetch = globalThis.fetch;
  const status: Array<string | undefined> = [];
  let billingCalls = 0;
  let start = 0;
  try {
    activate(
      {
        registerProvider: () => {},
        registerCommand: () => {},
        on: (event: string, fn: (data: unknown, ctx: unknown) => unknown) => {
          events[event] = fn;
        },
      } as never,
      { setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }), now: () => clock },
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("account-context")) {
        return jsonResponse({ data: { quota: { remaining: 100, exceeded: false } } });
      }
      if (url.includes("/user/billings/")) {
        billingCalls += 1;
        if (billingCalls === 1) return jsonResponse({ error: "too many" }, 429);
        if (clock < start + 90_000) return new Response("not found", { status: 404 });
        return jsonResponse({ data: { transaction_amount: -2.5 } });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;
    const sessionId = "poll-session-429";
    const desktopUuid = normalizeDesktopSessionUuid(sessionId);
    turnTransportContext(desktopUuid);
    const ctx = {
      model: { provider: "qwenwork" },
      sessionManager: { getSessionId: () => sessionId },
      ui: { setStatus: (_id: string, text?: string) => void status.push(text) },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    start = clock;
    events.agent_settled!(undefined, ctx);
    await advance(200_000);
    assert.equal(billingCalls, 2, `5s 被 429 后应在 120s 再查一次，实际 ${billingCalls}`);
    assert.ok(status.some((s) => s?.includes("上轮 \u001b[33m-2.50")), `状态栏没显示上轮：${JSON.stringify(status)}`);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("计费轮询：429 带 retry_after 时按它退避，不等满 60s", async () => {
  const events: Record<string, (data: unknown, ctx: unknown) => unknown> = {};
  const timers: Array<{ at: number; fn: () => void }> = [];
  let clock = 1_000_000;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    const target = clock + ms;
    for (;;) {
      await flush();
      timers.sort((a, b) => a.at - b.at);
      const next = timers.find((timer) => timer.at <= target);
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.fn();
    }
    clock = target;
    await flush();
  };
  const savedFetch = globalThis.fetch;
  let billingCalls = 0;
  const start = clock;
  try {
    activate(
      {
        registerProvider: () => {},
        registerCommand: () => {},
        on: (event: string, fn: (data: unknown, ctx: unknown) => unknown) => {
          events[event] = fn;
        },
      } as never,
      { setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }), now: () => clock },
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("account-context")) return jsonResponse({ data: { quota: { remaining: 100, exceeded: false } } });
      if (url.includes("/user/billings/")) {
        billingCalls += 1;
        if (billingCalls === 1) {
          return jsonResponse({ error: { message: '429: {"resource":"billing","retry_after":10}' } }, 429);
        }
        return jsonResponse({ data: { transaction_amount: -1.5 } });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;
    const sessionId = "poll-session-retry-after";
    turnTransportContext(normalizeDesktopSessionUuid(sessionId));
    const ctx = {
      model: { provider: "qwenwork" },
      sessionManager: { getSessionId: () => sessionId },
      ui: { setStatus: () => {} },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    events.agent_settled!(undefined, ctx);
    // 暂停只到 5s+10s=15s，所以下一个时间点 30s 就能重查；固定 60s 会拖到 60s 之后
    await advance(40_000);
    assert.equal(billingCalls, 2, `应按 retry_after=10s 在 30s 那轮重查，实际 ${billingCalls} 次`);
    assert.ok(clock - start <= 40_000);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("计费轮询：只重查未结算 id，结算齐后停止", async () => {
  const events: Record<string, (data: unknown, ctx: unknown) => unknown> = {};
  const timers: Array<{ at: number; fn: () => void }> = [];
  let clock = 2_000_000;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    const target = clock + ms;
    for (;;) {
      await flush();
      timers.sort((a, b) => a.at - b.at);
      const next = timers.find((timer) => timer.at <= target);
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.fn();
    }
    clock = target;
    await flush();
  };
  const savedFetch = globalThis.fetch;
  const status: Array<string | undefined> = [];
  const seen = new Map<string, number>();
  let start = 0;
  try {
    activate(
      {
        registerProvider: () => {},
        registerCommand: () => {},
        on: (event: string, fn: (data: unknown, ctx: unknown) => unknown) => {
          events[event] = fn;
        },
      } as never,
      { setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }), now: () => clock },
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("account-context")) {
        return jsonResponse({ data: { quota: { remaining: 100, exceeded: false } } });
      }
      if (url.includes("/user/billings/")) {
        const turnId = url.split("/turns/")[1]!.split("/")[0]!;
        seen.set(turnId, (seen.get(turnId) ?? 0) + 1);
        const index = [...seen.keys()].indexOf(turnId);
        if (index === 1 && clock < start + 30_000) return new Response("not found", { status: 404 });
        return jsonResponse({ data: { transaction_amount: index === 0 ? -1 : -2 } });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;
    // 按请求到达顺序区分两个 id：第一个 5s 即结算，第二个 30s 后才结算
    const sessionId = "poll-session-two";
    const desktopUuid = normalizeDesktopSessionUuid(sessionId);
    turnTransportContext(desktopUuid);
    beginTurn(desktopUuid);
    turnTransportContext(desktopUuid);
    const ctx = {
      model: { provider: "qwenwork" },
      sessionManager: { getSessionId: () => sessionId },
      ui: { setStatus: (_id: string, text?: string) => void status.push(text) },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    start = clock;
    events.agent_settled!(undefined, ctx);
    await advance(5_000);
    assert.equal(status.at(-1)?.includes("上轮 \u001b[33m-1.00"), true, `5s 应先显示已结算部分：${JSON.stringify(status)}`);
    await advance(40_000); // 30s 那轮带 jitter，留够余量
    assert.equal(status.at(-1)?.includes("上轮 \u001b[33m-3.00"), true, `30s 轮应显示合计：${JSON.stringify(status)}`);
    const callsAt30 = [...seen.values()].reduce((a, b) => a + b, 0);
    await advance(200_000);
    const callsAfter = [...seen.values()].reduce((a, b) => a + b, 0);
    assert.equal(callsAfter, callsAt30, "全部结算后不应再查");
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("计费轮询：旧轮结果不覆盖新轮且停止轮询", async () => {
  const events: Record<string, (data: unknown, ctx: unknown) => unknown> = {};
  const timers: Array<{ at: number; fn: () => void }> = [];
  let clock = 1_000_000;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    const target = clock + ms;
    for (;;) {
      await flush();
      timers.sort((a, b) => a.at - b.at);
      const next = timers.find((timer) => timer.at <= target);
      if (next === undefined) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.fn();
    }
    clock = target;
    await flush();
  };
  const savedFetch = globalThis.fetch;
  const status: Array<string | undefined> = [];
  const calls = new Map<string, number>();
  let oldId = "";
  let releaseOld: ((r: Response) => void) | undefined;
  try {
    activate(
      {
        registerProvider: () => {},
        registerCommand: () => {},
        on: (event: string, fn: (data: unknown, ctx: unknown) => unknown) => {
          events[event] = fn;
        },
      } as never,
      { setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }), now: () => clock },
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("account-context")) {
        return jsonResponse({ data: { quota: { remaining: 100, exceeded: false } } });
      }
      if (url.includes("/user/billings/")) {
        const id = url.split("/turns/")[1]!.split("/")[0]!;
        calls.set(id, (calls.get(id) ?? 0) + 1);
        if (id === oldId) {
          return await new Promise<Response>((resolve) => {
            releaseOld = (r) => resolve(r);
          });
        }
        return jsonResponse({ data: { transaction_amount: -2 } });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;
    const sessionId = "poll-race";
    const desktopUuid = normalizeDesktopSessionUuid(sessionId);
    const ctx = {
      model: { provider: "qwenwork" },
      sessionManager: { getSessionId: () => sessionId },
      ui: { setStatus: (_id: string, text?: string) => void status.push(text) },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    events.session_start!(undefined, ctx);
    await advance(0);
    oldId = turnTransportContext(desktopUuid).requestId;
    events.agent_settled!(undefined, ctx);
    await advance(5_000);
    assert.ok(releaseOld, "旧轮应已发起账单请求");
    beginTurn(desktopUuid);
    events.agent_settled!(undefined, ctx);
    await advance(5_000);
    assert.ok(status.some((s) => s?.includes("上轮 \u001b[33m-2.00")), `新轮应显示 -2.00：${JSON.stringify(status)}`);
    releaseOld!(jsonResponse({ data: { transaction_amount: -1 } }));
    await advance(200_000);
    assert.ok(status.at(-1)?.includes("上轮 \u001b[33m-2.00"), `旧轮不得覆盖新轮：${JSON.stringify(status.at(-1))}`);
    assert.equal(calls.get(oldId), 1, `旧轮应停止轮询，实际请求 ${calls.get(oldId)} 次`);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// --- 配置文件 ---
test("配置文件 <agent目录>/qwenwork.json 生效，环境变量优先", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qwenwork-cfg-"));
  writeFileSync(join(dir, "qwenwork.json"), JSON.stringify({ gateway: "http://file-gw/", maxCachedSessions: 7, debug: true }));
  const savedDir = process.env.PI_CODING_AGENT_DIR, savedGw = process.env.QWENWORK_GATEWAY;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const m1 = await import(`../src/config.ts?case=file`);
    assert.equal(m1.CONFIG.gateway, "http://file-gw"); // 尾斜杠被剔
    assert.equal(m1.CONFIG.maxCachedSessions, 7);
    assert.equal(m1.CONFIG.debug, true);
    assert.equal(m1.CONFIG.personalAccessToken, undefined); // 没配的键走默认，不被文件砸到
    process.env.QWENWORK_GATEWAY = "http://env-gw";
    const m2 = await import(`../src/config.ts?case=env`);
    assert.equal(m2.CONFIG.gateway, "http://env-gw", "环境变量应压过配置文件");
  } finally {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedDir;
    if (savedGw === undefined) delete process.env.QWENWORK_GATEWAY; else process.env.QWENWORK_GATEWAY = savedGw;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("配置文件缺失或非法 JSON 时不炸，全走默认", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qwenwork-cfg-"));
  writeFileSync(join(dir, "qwenwork.json"), "{not json");
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const m = await import(`../src/config.ts?case=bad`);
    assert.equal(m.CONFIG.gateway, "https://gateway.qwenwork.cn");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("配置文件：外部改写按 mtime 自动生效，不用重启或过设置页", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qwenwork-cfg-"));
  const path = join(dir, "qwenwork.json");
  writeFileSync(path, JSON.stringify({ titleSync: false }));
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    const m = await import(`../src/config.ts?case=mtime`);
    assert.equal(m.CONFIG.titleSync, false);
    writeFileSync(path, JSON.stringify({ titleSync: true }));
    const t = new Date(Date.now() + 5000);
    utimesSync(path, t, t);
    assert.equal(m.CONFIG.titleSync, true, "外部改写应自动生效");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 设置页数据层 ---
test("设置页：即时保存、校验、重置只清界面键（PAT 与手工键保留）", () => {
  const dir = mkdtempSync(join(tmpdir(), "qwenwork-settings-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const path = join(dir, "qwenwork.json");
    writeFileSync(path, JSON.stringify({ gateway: "http://my-gw", personalAccessToken: "pat-1" }));
    chmodSync(path, 0o644);
    assert.equal(setValue("rateLimitMaxRetries", "0"), null);
    assert.equal(statSync(path).mode & 0o777, 0o600, "已有配置文件也要收紧到 0600");
    assert.equal(CONFIG.rateLimitMaxRetries, 0, "写文件后应即时生效");
    let file = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(file.gateway, "http://my-gw", "UI 外的键不能被抹掉");
    assert.ok(setValue("maxCachedSessions", "-5")?.includes("最小"));
    assert.ok(setValue("debug", "banana") !== null);
    assert.equal(setValue("debug", true), null);
    assert.equal(CONFIG.debug, true);
    assert.equal(resetDefaults(), null);
    file = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(file.rateLimitMaxRetries, undefined);
    assert.equal(file.gateway, "http://my-gw", "重置保留手工键");
    assert.equal(file.personalAccessToken, "pat-1", "重置保留 PAT");
    assert.equal(CONFIG.rateLimitMaxRetries, 3, "重置后回到默认");
    const snap = snapshot("测试回执") as Record<string, unknown>;
    assert.equal(snap.title, "千问办公 · 设置");
    assert.equal(snap.notice, "测试回执");
    const groups = snap.groups as Array<{ rows: Array<Record<string, unknown>> }>;
    assert.ok(groups.some((g) => g.rows.some((r) => r.key === "debug")));
    assert.ok(!groups.some((g) => g.rows.some((r) => String(r.key).match(/gateway|baseSuffix|deviceType|protocolOverride|catalogTtlMs/))), "连接/目录组不进设置页");
    assert.ok(!JSON.stringify(snap).includes("pat-1"), "快照不得带出 PAT 明文");

    // 文件损坏时拒绝写入，绝不能把原文件清成只剩一个键
    const broken = '{ "gateway": "http://my-gw", }';
    writeFileSync(path, broken);
    assert.ok(setValue("debug", true)?.includes("不是合法 JSON"), "坏文件应拒绝保存");
    assert.ok(resetDefaults()?.includes("不是合法 JSON"), "坏文件应拒绝重置");
    assert.equal(readFileSync(path, "utf8"), broken, "坏文件不能被覆盖");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
    reloadFileConfig(); // 别让本用例写过的文件污染后续 CONFIG 断言
  }
});

// --- web card 协议 ---
test("web card：首帧渲染 + update(整 card) 不炸（回归：曾把 next 当裸 props 用，第一帧更新即抛→落 TUI 降级）", async () => {
  const mkEl = (): Record<string, unknown> => {
    const el: Record<string, unknown> = {
      children: [] as unknown[], className: "", textContent: "", value: "", checked: false, disabled: false,
      append: (...cs: unknown[]) => (el.children as unknown[]).push(...cs),
      appendChild: (c: unknown) => (el.children as unknown[]).push(c),
      replaceChildren: () => ((el.children as unknown[]).length = 0),
      addEventListener: () => {},
      setAttribute: () => {},
      querySelector: (sel: string) => (el.children as Array<Record<string, unknown>>).find((c) => String(c.className ?? "").split(" ").includes(sel.slice(1))),
    };
    return el;
  };
  const savedDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = { createElement: () => mkEl() };
  try {
    const mod = await import("../web/config.js");
    const sent: unknown[] = [];
    const card = { el: mkEl(), props: snapshot("首帧"), send: (m: unknown) => (sent.push(m), true), done: () => true, cancel: () => true };
    const inst = mod.default(card);
    assert.ok((card.el.children as unknown[]).length > 0, "首帧应渲染出内容");
    inst.update({ ...card, props: snapshot("第二帧") }); // 旧实现在这里 throw
    inst.update({ ...card, props: snapshot("第三帧") });
    inst.dispose();
  } finally {
    if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document; else (globalThis as Record<string, unknown>).document = savedDoc;
  }
});

test("标题规范化：控制字符、空白折叠、50 码点截断", () => {
  assert.equal(normalizeTitle("a\u0001b  \nc"), "a b c");
  assert.equal(normalizeTitle("   "), "");
  assert.equal(Array.from(normalizeTitle("汉".repeat(80))).length, 50);
});

test("标题同步：首报 report → 同名去重 → 改名走 PATCH → PATCH 404 回落重报", async () => {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let patchStatus = 200;
  const fetchImpl: FetchLike = (url, init) => {
    const method = String(init?.method ?? "GET");
    calls.push({ method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "POST") return Promise.resolve(new Response("{}", { status: 200 }));
    return patchStatus === 200 ? Promise.resolve(jsonResponse({ id: "u-flow" })) : Promise.resolve(new Response("", { status: patchStatus }));
  };
  const base = { token: "T1", sessionUuid: "u-flow", fetchImpl };
  assert.equal(await syncSessionTitle({ ...base, name: "第一轮" }), true);
  assert.deepEqual(calls.map((c) => c.method), ["POST"]); // 未注册过 → 直接 report
  assert.equal((calls[0]!.body as { session_name: string }).session_name, "第一轮");
  const afterFirst = calls.length;
  assert.equal(await syncSessionTitle({ ...base, name: "第一轮" }), true, "同名应短路");
  assert.equal(calls.length, afterFirst, "同名不该发请求");
  assert.equal(await syncSessionTitle({ ...base, name: "改名" }), true);
  assert.deepEqual(calls.slice(afterFirst).map((c) => c.method), ["PATCH"]); // 已注册 → PATCH
  patchStatus = 404;
  assert.equal(await syncSessionTitle({ ...base, name: "再改" }), true);
  assert.deepEqual(calls.slice(afterFirst + 1).map((c) => c.method), ["PATCH", "POST"]);
});

test("标题同步：report 409 → GET 取真实 created_at → 重报", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    const method = String(init?.method ?? "GET");
    calls.push(method);
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as { created_at: string };
      return Promise.resolve(
        body.created_at === "2026-01-01T00:00:00Z" ? jsonResponse({}) : new Response("", { status: 409 }),
      );
    }
    return Promise.resolve(jsonResponse({ id: "u-409", created_at: "2026-01-01T00:00:00Z" }));
  };
  assert.equal(await syncSessionTitle({ token: "T1", sessionUuid: "u-409", name: "冲突名", fetchImpl }), true);
  assert.deepEqual(calls, ["POST", "GET", "POST"]);
});

test("标题同步：未 /name 时回落首条用户消息（界面显示的同源）", () => {
  const blocks = { type: "message", message: { role: "user", content: [{ type: "text", text: "你是谁，什么时候发布的" }, { type: "image" }] } };
  const sm = { getSessionName: () => undefined, getEntries: () => [{ type: "model_change" }, blocks] } as never;
  assert.equal(sessionTitleOf(sm), "你是谁，什么时候发布的");
  assert.equal(sessionTitleOf({ getSessionName: () => "显式名", getEntries: () => [blocks] } as never), "显式名");
  assert.equal(sessionTitleOf({ getSessionName: () => undefined, getEntries: () => [] } as never), undefined);
});

test("标题同步：隐私闸门认会话历史里的 qwenwork 推理记录（不依赖进程内 T2）", () => {
  const qwen = { type: "message", message: { role: "assistant", provider: "qwenwork" } };
  const other = { type: "message", message: { role: "assistant", provider: "deepseek" } };
  assert.equal(hasQwenInference({ getEntries: () => [other] }), false);
  assert.equal(hasQwenInference({ getEntries: () => [other, qwen] }), true);
  assert.equal(hasQwenInference({}), false);
});

test("标题同步：session_start 打开老会话也补报（不依赖进程内 T2）", async () => {
  const events: Array<[string, (d: unknown, c: unknown) => void]> = [];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (d: unknown, c: unknown) => void) => void events.push([event, fn]),
  } as never);
  const savedFetch = globalThis.fetch;
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/desktop-sessions/report")) {
      posts.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return jsonResponse({ result: "created" });
    }
    return jsonResponse({});
  }) as typeof fetch;
  overrideConfig("titleSync", "1");
  try {
    const entries = [
      { type: "message", message: { role: "assistant", provider: "qwenwork" } },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "老会话标题" }] } },
    ];
    const ctx = {
      model: { provider: "qwenwork" },
      ui: {},
      sessionManager: { getSessionId: () => "s-backfill", getEntries: () => entries, getSessionName: () => undefined },
      modelRegistry: { getApiKeyForProvider: async () => "T1" },
    };
    for (const [event, fn] of events) if (event === "session_start") fn(undefined, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(posts.length, 1, "打开老会话应自动补报一次");
    assert.equal(posts[0]!.body.session_name, "老会话标题");
  } finally {
    globalThis.fetch = savedFetch;
    overrideConfig("titleSync", null);
  }
});

test("标题同步开关：关闭时不取密钥不发请求", async () => {
  const events: Array<[string, (d: unknown, c: unknown) => void]> = [];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (d: unknown, c: unknown) => void) => void events.push([event, fn]),
  } as never);
  let keyTouched = false;
  const ctx = {
    model: { provider: "qwenwork" },
    ui: {},
    sessionManager: { getSessionId: () => "s-off", getSessionName: () => "标题" },
    modelRegistry: { getApiKeyForProvider: async () => void (keyTouched = true) },
  };
  overrideConfig("titleSync", null); // 默认关
  for (const [event, fn] of events) if (event === "session_info_changed") fn(undefined, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(keyTouched, false, "开关关闭时不该取密钥");
});

// --- 云端联网搜索 ---
const searchMint: FetchLike = async (url, init) =>
  jsonResponse({
    access_token: "T2-s",
    session_id: (JSON.parse(String(init?.body)) as { session_id: string }).session_id,
    base_url: "https://maas.example.com",
    ttl_ms: 1_800_000,
    expires_at_ms: Date.now() + 1_800_000,
  });

const gatewayWithSearch = (onSearch: (init?: RequestInit) => Response): FetchLike =>
  async (url, init) =>
    String(url).endsWith("/api/desktop-sessions")
      ? searchMint(url, init)
      : onSearch(init);

test("搜索契约：70 码点截断、count 取整、recency 映射、头不复用轮次 requestId", async () => {
  clearT2Cache();
  const seen: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl = gatewayWithSearch((init) => {
    const h = init?.headers as unknown as Record<string, string>;
    seen.push({ url: "https://maas.example.com/v1/tools/web-search", body: JSON.parse(String(init?.body)), headers: h });
    return jsonResponse({ results: [{ title: "标题", url: "https://a.cn", snippet: "摘要" }] });
  });
  const turn = beginTurn("s-search");
  const out = await runWebSearch({
    t1: "T1",
    piSessionId: "s-search",
    query: `${"🚀".repeat(80)} 最新新闻`,
    maxResults: 12,
    timeRange: "week",
    fetchImpl,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://maas.example.com/v1/tools/web-search");
  const body = seen[0]!.body as { query: string; count: number; recency: string };
  assert.equal(body.query, Array.from("🚀".repeat(80)).slice(0, 70).join(""), "按码点截 70");
  assert.equal(body.count, 20);
  assert.equal(body.recency, "oneWeek");
  const h = seen[0]!.headers;
  assert.equal(h["x-session-id"], normalizeDesktopSessionUuid("s-search"));
  assert.equal(h["Authorization"], "Bearer T2-s");
  assert.ok(String(h["x-mm-client-request-id"]) !== turn.requestId, "搜索共用轮次 id 会污染按轮账单");
  assert.equal(out.results[0]!.title, "标题");
});

test("搜索结果归一化：丢无 url、兜底链、maxResults 截断、空列表是结果不是错误", async () => {
  clearT2Cache();
  const fetchImpl = gatewayWithSearch(() =>
    jsonResponse({
      results: [
        { title: "A", url: "https://a", snippet: "s1" },
        { title: "无链接条目", content: "x" },
        { url: "https://b", summary: "s2" },
        { url: "https://c", content: "正文" },
        "junk",
      ],
    }),
  );
  const out = await runWebSearch({ t1: "T1", piSessionId: "s-norm", query: "q", maxResults: 3, fetchImpl });
  assert.deepEqual(out.results.map((r) => r.url), ["https://a", "https://b", "https://c"]);
  assert.equal(out.results[1]!.title, "https://b", "缺 title 兜底 url");
  assert.equal(out.results[1]!.snippet, "s2", "summary 参与兜底链");
  assert.equal(out.results[2]!.snippet, "正文", "content 参与兜底链");
  const empty = await runWebSearch({ t1: "T1", piSessionId: "s-norm", query: "q", fetchImpl: gatewayWithSearch(() => jsonResponse({ results: [] })) });
  assert.ok(webSearchResultText(empty).includes("未返回可用结果"));
  assert.ok(webSearchResultText(out).startsWith("联网搜索「q」"));
});

test("搜索 401：重签 T2 重试一次；再 401 才报登录态失效", async () => {
  clearT2Cache();
  let mints = 0;
  let searches = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (String(url).endsWith("/api/desktop-sessions")) {
      mints += 1;
      return jsonResponse({ access_token: `T2-r${mints}`, session_id: normalizeDesktopSessionUuid("s-401"), base_url: "https://maas.example.com", ttl_ms: 1_800_000, expires_at_ms: Date.now() + 1_800_000 });
    }
    searches += 1;
    return searches === 1 ? new Response("{}", { status: 401 }) : jsonResponse({ results: [{ title: "ok", url: "https://x" }] });
  };
  const out = await runWebSearch({ t1: "T1", piSessionId: "s-401", query: "q", fetchImpl });
  assert.equal(out.results.length, 1);
  assert.equal(searches, 2);
  assert.equal(mints, 2, "重签应强制新开 T2");

  clearT2Cache();
  await assert.rejects(
    () => runWebSearch({ t1: "T1", piSessionId: "s-401b", query: "q", fetchImpl: gatewayWithSearch(() => new Response("{}", { status: 401 })) }),
    (error: unknown) => error instanceof QwenError && error.message.includes("登录态失效"),
    "T1 真失效时文案应指向重新授权",
  );
});

test("搜索 429：按 retry_after 等待重试一次，仍限流则报限流文案", async () => {
  clearT2Cache();
  let n = 0;
  const fetchImpl = gatewayWithSearch(() => {
    n += 1;
    return new Response(JSON.stringify({ error: { message: 'rate limit, "retry_after": 0.01' } }), { status: 429 });
  });
  const started = Date.now();
  await assert.rejects(
    () => runWebSearch({ t1: "T1", piSessionId: "s-429", query: "q", fetchImpl }),
    (error: unknown) => error instanceof QwenError && error.message.includes("限流（rate limit"),
  );
  assert.equal(n, 2, "429 只重试一次");
  assert.ok(Date.now() - started >= 10);
});

test("搜索错峰：webSearchMinIntervalMs 拉开相邻（含并发）请求", async () => {
  clearT2Cache();
  overrideConfig("webSearchMinIntervalMs", "150");
  try {
    const times: number[] = [];
    const fetchImpl = gatewayWithSearch(() => {
      times.push(Date.now());
      return jsonResponse({ results: [{ title: "t", url: "https://t" }] });
    });
    await Promise.all([
      runWebSearch({ t1: "T1", piSessionId: "s-gate", query: "q1", fetchImpl }),
      runWebSearch({ t1: "T1", piSessionId: "s-gate", query: "q2", fetchImpl }),
    ]);
    assert.equal(times.length, 2);
    assert.ok(times[1]! - times[0]! >= 140, `并发搜索也应隔开，实际 ${times[1]! - times[0]!}ms`);
  } finally {
    overrideConfig("webSearchMinIntervalMs", null);
  }
});

test("web_search 开关：默认关；开且模型属 qwenwork 才激活，且保留用户其它工具", () => {
  const events: Array<[string, (d: unknown, c: unknown) => void]> = [];
  let registered: Record<string, unknown> | undefined;
  let active = ["bash", "read"];
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (d: unknown, c: unknown) => void) => void events.push([event, fn]),
    registerTool: (def: Record<string, unknown>) => void (registered = def),
    getActiveTools: () => active,
    setActiveTools: (names: readonly string[]) => void (active = [...names]),
  } as never);
  assert.equal((registered as { name?: string } | undefined)?.name, "web_search");
  assert.equal((registered as { defaultActive?: boolean } | undefined)?.defaultActive, false);
  const fire = (event: string, ctx: unknown) => {
    for (const [e, fn] of events) if (e === event) fn(undefined, ctx);
  };
  const qCtx = { model: { provider: "qwenwork" }, ui: {}, sessionManager: { getSessionId: () => "s-toggle" } };
  overrideConfig("webSearch", null);
  fire("session_start", qCtx);
  assert.ok(!active.includes("web_search"), "默认关时不进 active set");
  overrideConfig("webSearch", "1");
  fire("model_select", qCtx);
  assert.ok(active.includes("web_search") && active.includes("bash"), "激活时不能砸掉用户已有工具");
  fire("model_select", { ...qCtx, model: { provider: "anthropic" } });
  assert.ok(!active.includes("web_search"), "换到别的 provider 应撤下声明");
  overrideConfig("webSearch", null);
});

test("设置页 webSearch：默认关、bool 校验、保存即时生效", () => {
  const dir = mkdtempSync(join(tmpdir(), "qwenwork-ws-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    overrideConfig("webSearch", null);
    overrideConfig("webSearchMinIntervalMs", null);
    reloadFileConfig();
    assert.equal(CONFIG.webSearch, false, "默认关");
    assert.equal(CONFIG.webSearchMinIntervalMs, 0);
    assert.equal(setValue("webSearch", "true"), null);
    assert.equal(CONFIG.webSearch, true, "写文件后即时生效");
    assert.ok(setValue("webSearchMinIntervalMs", "-1")?.includes("最小"));
    const snap = snapshot() as { groups: Array<{ rows: Array<{ key: string }> }> };
    assert.ok(snap.groups.some((g) => g.rows.some((r) => r.key === "webSearch")), "工具组进设置页");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
    reloadFileConfig();
  }
});

for (const [name, fn] of checks) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}\n     ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${checks.length} 通过`);
