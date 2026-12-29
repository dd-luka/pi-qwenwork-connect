/**
 * 模型目录：GET {gateway}/api/desktop/chat-modes（chat-modes-v2）→ pi 的 ProviderModelConfig[]。
 *
 * 目录是账号级、与 pi 会话无关，所以缓存放在模块级；TTL 到期或 /qwenwork refresh 才重新拉。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { CONFIG, DEFAULT_CONTEXT_WINDOW, FALLBACK_MAX_OUTPUT_TOKENS, PATHS, PROTOCOL_TO_API, SITE } from "./config.ts";
import { QwenError, asNonEmptyString, gatewayHeaders, isRecord, redact } from "./http.ts";
import type { FetchLike, ProviderModelConfig } from "./types.ts";

export interface CatalogModel {
  id: string;
  name: string;
  protocol: string;
  api: string;
  reasoning: boolean;
  supportsImages: boolean;
  contextWindow: number;
  availableContextWindows: number[];
  maxTokens: number;
  billingRate: number | null;
  isDefault: boolean;
  tags: string[];
}

export interface CatalogSnapshot {
  models: CatalogModel[];
  fetchedAt: number;
  source: "network" | "cache" | "static";
}

const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

const nonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function localizedText(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return asNonEmptyString(value.zh) ?? asNonEmptyString(value.en) ?? null;
}

function pickFormat(raw: Record<string, unknown>): string {
  return (
    asNonEmptyString(raw.protocol) ??
    asNonEmptyString(raw.default_protocol ?? raw.defaultProtocol) ??
    asNonEmptyString(raw.format) ??
    "openai/chat-completions"
  );
}

function parseProtocolOverride(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of (CONFIG.protocolOverride ?? "").split(",")) {
    const [id, api] = pair.split("=").map((part) => part?.trim());
    if (id && api) result[id] = api;
  }
  return result;
}

function resolveContextWindow(raw: Record<string, unknown>): {
  contextWindow: number;
  available: number[];
} {
  const config = isRecord(raw.context_config ?? raw.contextConfig)
    ? (raw.context_config ?? raw.contextConfig)
    : {};
  const available = new Set<number>();
  const candidates = [
    raw.available_context_windows,
    raw.availableContextWindows,
    config.available_context_windows,
    config.availableContextWindows,
    config.options,
    config.values,
  ];
  for (const candidate of candidates) {
    const list = Array.isArray(candidate)
      ? candidate
      : isRecord(candidate)
        ? Object.values(candidate)
        : [];
    for (const item of list) {
      const tokens = positiveInt(isRecord(item) ? (item.token_count ?? item.tokenCount) : item);
      if (tokens !== undefined) available.add(tokens);
    }
  }
  const tiers = Array.isArray(config.tiers) ? config.tiers.filter(isRecord) : [];
  const defaultWin =
    positiveInt(raw.default_context_window ?? raw.defaultContextWindow) ??
    positiveInt(config.default_context_window ?? config.defaultContextWindow) ??
    tiers.find((tier) => tier.is_default === true || tier.isDefault === true)?.token_count ??
    tiers[0]?.token_count;
  const maxInput = positiveInt(raw.max_input_tokens ?? raw.maxInputTokens);
  const contextWindow = positiveInt(defaultWin) ?? maxInput ?? DEFAULT_CONTEXT_WINDOW;
  available.add(contextWindow);
  return { contextWindow, available: [...available].sort((a, b) => a - b) };
}

export function parseCatalogPayload(payload: unknown): CatalogModel[] {
  if (!isRecord(payload)) throw new QwenError("schema_invalid", "模型目录响应不是 JSON 对象。");
  const list = Array.isArray(payload.catalog)
    ? payload.catalog
    : Array.isArray(payload.models)
      ? payload.models
      : null;
  if (list === null) {
    throw new QwenError(
      "schema_invalid",
      `模型目录响应缺少 catalog 数组：${redact(Object.keys(payload), 160)}`,
    );
  }
  const overrides = parseProtocolOverride();
  const seen = new Set<string>();
  const models: CatalogModel[] = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    if (item.enable === false || item.enabled === false) continue;
    const id = asNonEmptyString(item.key ?? item.id);
    if (id === null || seen.has(id)) continue;
    seen.add(id);

    const i18n = isRecord(item.i18n) ? item.i18n : null;
    const forced = overrides[id];
    const protocol = forced !== undefined ? protocolIdFromApi(forced) : pickFormat(item);
    // 默认一律 openai-completions：网关对目录里所有模型都提供 /v1/chat/completions
    // （2026-12-29 实测，含目录标 anthropic 的 qwen4-max / minimax-m4 / minimax-m3.1-flash）。
    // 模型 api 标成非 openai 时 pi 会绕过插件的 streamSimple、拿 provider 的 baseUrl 走内置实现，
    // 直接 404。确实要原生协议的个别模型用 QWENWORK_PROTOCOL_OVERRIDE=id=anthropic-messages 指定。
    const api = forced ?? "openai-completions";
    const { contextWindow, available } = resolveContextWindow(item);
    const thinkingConfig = isRecord(item.thinking_config ?? item.thinkingConfig)
      ? (item.thinking_config ?? item.thinkingConfig)
      : {};

    models.push({
      id,
      name:
        localizedText(i18n?.display_name) ??
        asNonEmptyString(item.display_name ?? item.displayName) ??
        id,
      protocol,
      api,
      reasoning: item.is_reasoning === true || item.isReasoning === true || thinkingConfig.enabled === true,
      supportsImages: item.is_vl === true || item.isVl === true,
      contextWindow,
      availableContextWindows: available,
      maxTokens:
        positiveInt(item.max_output_tokens ?? item.maxOutputTokens) ?? FALLBACK_MAX_OUTPUT_TOKENS,
      billingRate: nonNegative(item.price_factor ?? item.priceFactor) ?? null,
      isDefault: item.is_default === true || item.isDefault === true,
      tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : [],
    });
  }

  if (models.length === 0) {
    throw new QwenError("schema_invalid", "模型目录里没有可用模型（可能全部被 disable）。");
  }
  return models;
}

function protocolIdFromApi(api: string): string {
  const entry = Object.entries(PROTOCOL_TO_API).find(([, value]) => value === api);
  return entry?.[0] ?? api;
}

/** 网关给这两档起的名字太通用（标准/高级），加站点前缀才认得出是谁家的 */
const PREFIXED_NAMES = new Set(["标准", "高级"]);
const PREFIX_SEPARATOR = " · ";

/** 倍率固定格式 x 0.00（两位小数）；倍率为 0 写「限免」 */
export function modelDisplayName(model: Pick<CatalogModel, "name" | "billingRate">): string {
  const name = PREFIXED_NAMES.has(model.name) ? `${SITE.label}${PREFIX_SEPARATOR}${model.name}` : model.name;
  const rate = model.billingRate;
  if (rate === null || rate === undefined) return name;
  return rate === 0 ? `${name} ${SITE.freeLabel}` : `${name} x ${rate.toFixed(2)}`;
}

export function toProviderModels(models: CatalogModel[]): ProviderModelConfig[] {
  return models.map((model, index) => ({
    id: model.id,
    name: modelDisplayName(model),
    api: model.api,
    type: "chat",
    input: model.supportsImages ? (["text", "image"] as const).slice() : (["text"] as const).slice(),
    reasoning: model.reasoning,
    // MaaS 按积分计费（price_factor），没有 per-token 美元价，成本一律记 0，倍率已拼进 name
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    rank: model.isDefault ? 0 : index + 1,
    label: modelDisplayName(model),
    compat: { supportsStore: false, supportsDeveloperMessage: false },
  }));
}

let snapshot: CatalogSnapshot | null = null;

/**
 * 目录落盘：pi 在启动阶段用 allowNetwork=false 问一次模型，异步 refreshModels 赶不上
 * `--model` 解析，所以 registerProvider 必须能同步给出上次的目录 —— 存在 agent 目录里。
 * QWENWORK_CACHE_FILE 让自检与假网关写到临时文件，别污染真机缓存；路径每次现读，测试里改 env 也生效。
 */
function cacheFile(): string {
  return (
    process.env.QWENWORK_CACHE_FILE?.trim() ||
    join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "qwenwork-catalog.json")
  );
}
let diskChecked = false;

function ensureLoaded(): void {
  if (snapshot !== null || diskChecked) return;
  diskChecked = true;
  try {
    const saved = JSON.parse(readFileSync(cacheFile(), "utf8")) as { fetchedAt?: number; payload?: unknown };
    const models = parseCatalogPayload(saved.payload);
    snapshot = {
      models,
      fetchedAt: typeof saved.fetchedAt === "number" ? saved.fetchedAt : 0,
      source: "network",
    };
  } catch {
    // 没有缓存或缓存读坏了：等登录后的 refreshModels
  }
}

function persist(payload: unknown, fetchedAt: number): void {
  try {
    const file = cacheFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ fetchedAt, payload }), { mode: 0o600 });
  } catch {
    // 只读目录或并发写失败都不影响本次使用
  }
}

export async function fetchCatalog(params: {
  token: string;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  force?: boolean;
  now?: number;
}): Promise<CatalogSnapshot> {
  ensureLoaded();
  const now = params.now ?? Date.now();
  if (
    !params.force &&
    snapshot !== null &&
    now - snapshot.fetchedAt < CONFIG.catalogTtlMs &&
    snapshot.source === "network"
  ) {
    return { ...snapshot, source: "cache" };
  }
  const response = await (params.fetchImpl ?? fetch)(`${CONFIG.gateway}${PATHS.chatModes}`, {
    headers: gatewayHeaders({ token: params.token }),
    signal: params.signal,
  }).catch((error: unknown) => {
    throw new QwenError("network", `模型目录请求网络失败：${redact(error, 200)}`, {
      retryable: true,
      cause: error,
    });
  });
  const text = await response.text();
  if (!response.ok) {
    throw new QwenError(
      response.status === 401 || response.status === 403 ? "refresh_rejected" : "schema_invalid",
      `模型目录 HTTP ${response.status}：${redact(text)}`,
      { status: response.status, t1Invalid: response.status === 401 },
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new QwenError("schema_invalid", `模型目录不是合法 JSON：${redact(text, 160)}`, { cause: error });
  }
  const models = parseCatalogPayload(payload);
  snapshot = { models, fetchedAt: now, source: "network" };
  // 注入 fetchImpl 的是自检/探针，别把假目录写进真机缓存
  if (params.fetchImpl === undefined) persist(payload, now);
  return snapshot;
}

/** 目录里查模型的 pi 协议 id；未登录或目录没拉过时返回 undefined，由调用方兜底 */
export function apiForModel(modelId: string): string | undefined {
  ensureLoaded();
  return snapshot?.models.find((model) => model.id === modelId)?.api;
}

/** 当前可用的模型（内存或磁盘缓存，可能为空），供 registerProvider.models 与 /qwenwork status 用 */
export function cachedModels(): CatalogModel[] {
  ensureLoaded();
  return snapshot?.models ?? [];
}

export function resetCatalogCache(): void {
  snapshot = null;
}
