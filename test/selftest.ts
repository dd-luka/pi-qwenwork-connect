/**
 * 自检：不起 pi、不发真实网络请求，用假 fetch 把三条链路的关键判断跑一遍。
 * 运行：node --experimental-strip-types test/selftest.ts   （容器内 /work/qwenwork-connect）
 */

import assert from "node:assert/strict";

import { buildAuthorizeUrl, buildRefreshBody, credentialFromPoll, exchangePat, pollDeviceToken } from "../src/auth.ts";
import { modelDisplayName, parseCatalogPayload, fetchCatalog, toProviderModels } from "../src/catalog.ts";
import { CONFIG, PATHS } from "../src/config.ts";
import { QwenError } from "../src/http.ts";
import { acquireT2, clearT2Cache, invalidateT2, maasHeaders, normalizeMaasBaseUrl, t2CacheStats, turnTransportContext } from "../src/maas.ts";
import { streamQwenwork } from "../src/stream.ts";
import { friendlyError } from "../src/stream.ts";
import type { FetchLike } from "../src/types.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import activate from "../index.ts";

// 自检绝不写进真机的目录缓存（catalog.ts 每次现读这个变量）
process.env.QWENWORK_CACHE_FILE = join(tmpdir(), `qwenwork-selftest-${process.pid}.json`);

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
  const saved = CONFIG.maxCachedSessions;
  const calls = { mint: 0 };
  try {
    CONFIG.maxCachedSessions = 3;
    clearT2Cache();
    const fetchImpl = makeGateway(calls);
    for (let i = 0; i < 6; i++) {
      await acquireT2({ t1: "T1", sessionId: `bounded-${i}`, fetchImpl });
    }
    assert.equal(t2CacheStats().sessions, 3, `缓存应剪到 3 条，实际 ${t2CacheStats().sessions}`);
  } finally {
    CONFIG.maxCachedSessions = saved;
    clearT2Cache();
  }
});

test("MaaS 头：带会话与关联 id，不带 Authorization", () => {
  const turn = turnTransportContext("S");
  const headers = maasHeaders({ sessionId: "S", ...turn });
  assert.equal(headers["x-session-id"], "S");
  assert.equal(headers["x-mm-request-set"], turn.requestSetId);
  assert.match(headers["x-mm-client-request-id"], /^[0-9a-f-]{36}$/);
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
  assert.equal(models[1]!.protocol, "anthropic/messages");
  assert.equal(models[1]!.reasoning, true);
  assert.equal(models[1]!.supportsImages, true);
  const provider = toProviderModels(models);
  assert.equal(provider[1]!.input.includes("image"), true);
  assert.deepEqual(provider[0]!.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(provider[0]!.name, "Qwen Max x 2.50"); // 倍率拼进模型名，pi-web 列表才看得见
  assert.match(String(provider[0]!.label), /x 2\.50/);
  // 标准/高级 加站点前缀；倍率 0 写限免；其它模型名不动
  assert.equal(modelDisplayName({ name: "标准", billingRate: 0 }), "千问办公 · 标准 限免");
  assert.equal(modelDisplayName({ name: "高级", billingRate: 1 }), "千问办公 · 高级 x 1.00");
  assert.equal(modelDisplayName({ name: "Qwen3.8-Flash", billingRate: 0.1 }), "Qwen3.8-Flash x 0.10");
  assert.equal(modelDisplayName({ name: "Qwen3.8-Flash", billingRate: null }), "Qwen3.8-Flash");

  const savedOverride = CONFIG.protocolOverride;
  try {
    CONFIG.protocolOverride = "claude-x=anthropic-messages";
    assert.equal(parseCatalogPayload(payload)[1]!.api, "anthropic-messages");
  } finally {
    CONFIG.protocolOverride = savedOverride;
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
test("友好报错分类", () => {
  assert.match(friendlyError("HTTP 429 Too Many Requests"), /限流/);
  assert.match(friendlyError("insufficient quota"), /额度不足/);
  assert.match(friendlyError("401 Unauthorized"), /登录态失效/);
  assert.match(friendlyError("something odd"), /请求失败/);
});

// --- 7. /qwenwork 命令面 ---
test("activate 注册 /qwenwork，五个子命令分支都有回话", async () => {
  const savedGateway = CONFIG.gateway;
  const savedFetch = globalThis.fetch;
  const spoken: string[] = [];
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  try {
    CONFIG.gateway = "https://gateway.test";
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
    CONFIG.gateway = savedGateway;
    clearT2Cache();
  }
});

test("没设 QWENWORK_PAT 时 oauth.login 走设备码（回归：undefined 被塞进 PAT 分支报 trim 崩）", async () => {
  const savedGateway = CONFIG.gateway;
  const savedPat = CONFIG.personalAccessToken;
  const savedFetch = globalThis.fetch;
  const authUrls: string[] = [];
  let providerCfg:
    | { oauth: { login: (cb: { onAuth?: (i: { url: string }) => void }) => Promise<{ access: string }> } }
    | undefined;
  try {
    CONFIG.gateway = "https://gateway.test";
    delete CONFIG.personalAccessToken; // 模拟容器里没设 QWENWORK_PAT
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
    CONFIG.gateway = savedGateway;
    CONFIG.personalAccessToken = savedPat;
    globalThis.fetch = savedFetch;
  }
});

test("首次会话提示：未登录只提示一次，已登录不提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qw-first-run-"));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir; // 别把标记写进真机 agent 目录
  const spoken: string[] = [];
  let handler: ((data: unknown, ctx: unknown) => Promise<void>) | undefined;
  activate({
    registerProvider: () => {},
    registerCommand: () => {},
    on: (_event: string, fn: (data: unknown, ctx: unknown) => Promise<void>) => {
      handler = fn;
    },
  } as never);
  assert.ok(handler, "没挂上 session_start");
  const makeCtx = (key: string | undefined) => ({
    hasUI: true,
    ui: { notify: (message: string) => spoken.push(message) },
    modelRegistry: { getApiKeyForProvider: async () => key },
  });
  try {
    await handler!(undefined, makeCtx(undefined));
    assert.equal(spoken.length, 1, "第一次进会话该提示登录");
    await handler!(undefined, makeCtx(undefined));
    assert.equal(spoken.length, 1, `提示只该出现一次，实际 ${spoken.length} 次`);
    assert.match(spoken[0]!, /设置 › 模型/);
    await handler!(undefined, makeCtx("T1-logged-in"));
    assert.equal(spoken.length, 1, "已登录不该再提示");
    await handler!(undefined, { ...makeCtx(undefined), hasUI: false });
    assert.equal(spoken.length, 1, "无 UI 场景不该提示");
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    rmSync(dir, { recursive: true, force: true });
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
