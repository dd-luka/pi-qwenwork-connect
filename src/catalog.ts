/**
 * 模型目录：GET {gateway}/api/desktop/chat-modes（chat-modes-v2）→ pi 的 ProviderModelConfig[]。
 *
 * 目录是账号级、与 pi 会话无关，所以缓存放在模块级；TTL 到期或 /qwenwork refresh 才重新拉。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CONFIG, DEFAULT_CONTEXT_WINDOW, FALLBACK_MAX_OUTPUT_TOKENS, PATHS, SITE, agentDir } from "./config.ts";
import { QwenError, asNonEmptyString, gatewayHeaders, isRecord, redact, requestJson } from "./http.ts";
import type { FetchLike, ProviderModelConfig } from "./types.ts";

export interface CatalogModel {
  id: string;
  name: string;
  api: string;
  reasoning: boolean;
  supportsImages: boolean;
  contextWindow: number;
  maxTokens: number;
  billingRate: number | null;
  isDefault: boolean;
  /** pi 思考档 → 服务端 reasoning_effort 取值；null = 该档不支持，pi 会从选择列表里隐藏 */
  thinkingLevelMap: Record<string, string | null>;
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

function parseProtocolOverride(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of (CONFIG.protocolOverride ?? "").split(",")) {
    const [id, api] = pair.split("=").map((part) => part?.trim());
    if (id && api) result[id] = api;
  }
  return result;
}

function resolveContextWindow(raw: Record<string, unknown>): number {
  const config = isRecord(raw.context_config ?? raw.contextConfig)
    ? (raw.context_config ?? raw.contextConfig)
    : {};
  const tiers = Array.isArray(config.tiers) ? config.tiers.filter(isRecord) : [];
  const defaultWin =
    positiveInt(raw.default_context_window ?? raw.defaultContextWindow) ??
    positiveInt(config.default_context_window ?? config.defaultContextWindow) ??
    tiers.find((tier) => tier.is_default === true || tier.isDefault === true)?.token_count ??
    tiers[0]?.token_count;
  const maxInput = positiveInt(raw.max_input_tokens ?? raw.maxInputTokens);
  return positiveInt(defaultWin) ?? maxInput ?? DEFAULT_CONTEXT_WINDOW;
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
    // 默认一律 openai-completions：网关对目录里所有模型都提供 /v1/chat/completions
    // （2026-12-29 实测，含目录标 anthropic 的 qwen4-max / minimax-m4 / minimax-m3.1-flash）。
    // 模型 api 标成非 openai 时 pi 会绕过插件的 streamSimple、拿 provider 的 baseUrl 走内置实现，
    // 直接 404。确实要原生协议的个别模型用 QWENWORK_PROTOCOL_OVERRIDE=id=anthropic-messages 指定。
    const api = forced ?? "openai-completions";
    const contextWindow = resolveContextWindow(item);
    const thinkingConfig = isRecord(item.thinking_config ?? item.thinkingConfig)
      ? (item.thinking_config ?? item.thinkingConfig)
      : {};
    const policy = isRecord(item.thinking_policy ?? item.thinkingPolicy)
      ? (item.thinking_policy ?? item.thinkingPolicy)
      : null;
    const policyLevels = policy !== null && isRecord(policy.levels) ? policy.levels : {};

    models.push({
      id,
      name:
        localizedText(i18n?.display_name) ??
        asNonEmptyString(item.display_name ?? item.displayName) ??
        id,
      api,
      reasoning: item.is_reasoning === true || item.isReasoning === true || thinkingConfig.enabled === true,
      supportsImages: item.is_vl === true || item.isVl === true,
      contextWindow,
      maxTokens:
        positiveInt(item.max_output_tokens ?? item.maxOutputTokens) ?? FALLBACK_MAX_OUTPUT_TOKENS,
      billingRate: nonNegative(item.price_factor ?? item.priceFactor) ?? null,
      isDefault: item.is_default === true || item.isDefault === true,
      thinkingLevelMap: thinkingLevelMapOf(policyLevels),
    });
  }

  if (models.length === 0) {
    throw new QwenError("schema_invalid", "模型目录里没有可用模型（可能全部被 disable）。");
  }
  return models;
}

/**
 * pi 档位 → 服务端 effort 词表。
 *
 * 网关目录的 thinking_policy.levels 是官方客户端自己用的映射（实测 qwen4-max 的 high→max、
 * qwen3.8-max-preview 的 high→xhigh）；表里没给的档原样发档位名（flash 无表，行为不变）。
 * 例外：有表但表里没 minimal 时置 null 隐藏（服务端词表不认这个值，发出去会落到默认档）。
 *
 * off 固定映射成 "none"：2026-12-29 实测 flash 发 reasoning_effort=none 思考长度归零；
 * 而**不发这个字段**会落到服务端默认档（实测比 high 还长），所以 /thinking off 必须显式给值。
 */
export function thinkingLevelMapOf(levels: Record<string, unknown>): Record<string, string | null> {
  const map: Record<string, string | null> = { off: "none" };
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
    const entry = isRecord(levels[level]) ? levels[level] : null;
    const effort = entry === null ? null : asNonEmptyString(entry.effort);
    if (effort !== null) map[level] = effort;
  }
  // 只给 auto（服务端自选）的表，把它的 effort 当作 medium 的落点
  if (map.medium === undefined) {
    const auto = isRecord(levels.auto) ? asNonEmptyString(levels.auto.effort) : null;
    if (auto !== null) map.medium = auto;
  }
  // 有表但表里没 minimal：发 "minimal" 不被认，会落到服务端默认档（实测比 high 还长）→ 隐藏。
  // 完全无表的模型（flash / pro）保留原样透传：实测发 "minimal" 确实比 medium 短。
  if (map.minimal === undefined && Object.keys(levels).length > 0) map.minimal = null;
  return map;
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
  return models.map((model, index) => {
    // MaaS 按积分计费：model.cost 单位是积分/百万 token（pi 按此算 usage.cost.total），
    // 基准倍率 x1.00 = 输入 200 / 输出 800 / 缓存读 4（实测 deepseek-flash 31 条账本；
    // 注意忙闲时可能再打折，夜间实测曾整体降为一半）。
    // shortcut: cacheWrite 无实测样本按输入价计，拿到带 cacheWrite 的账本后校准
    const rate = model.billingRate ?? 0;
    return {
      id: model.id,
      name: modelDisplayName(model),
      api: model.api,
      type: "chat" as const,
      input: model.supportsImages ? (["text", "image"] as const).slice() : (["text"] as const).slice(),
      reasoning: model.reasoning,
      cost: { input: rate * 200, output: rate * 800, cacheRead: rate * 4, cacheWrite: rate * 200 },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      rank: model.isDefault ? 0 : index + 1,
      label: modelDisplayName(model),
      // 档位名→服务端 effort（pi-ai 用 model.thinkingLevelMap[level] 发 reasoning_effort）
      thinkingLevelMap: model.thinkingLevelMap,
      compat: { supportsStore: false, supportsDeveloperMessage: false },
    };
  });
}

let snapshot: CatalogSnapshot | null = null;

/**
 * 目录落盘：pi 在启动阶段用 allowNetwork=false 问一次模型，异步 refreshModels 赶不上
 * `--model` 解析，所以 registerProvider 必须能同步给出上次的目录 —— 存在 agent 目录里。
 * QWENWORK_CACHE_FILE 让自检与假网关写到临时文件，别污染真机缓存；路径每次现读，测试里改 env 也生效。
 */
function cacheFile(): string {
  return process.env.QWENWORK_CACHE_FILE?.trim() || join(agentDir(), "qwenwork-catalog.json");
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
  const result = await requestJson<unknown>(
    "模型目录",
    `${CONFIG.gateway}${PATHS.chatModes}`,
    { headers: gatewayHeaders({ token: params.token }) },
    { fetchImpl: params.fetchImpl, signal: params.signal },
  );
  const payload = result.data;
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
  diskChecked = false;
}
