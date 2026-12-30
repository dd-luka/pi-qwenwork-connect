/**
 * 站点常量与可调口径。所有对外行为差异集中在这里。
 * 配置优先级：环境变量 > 配置文件 `<agent 目录>/qwenwork.json` > 默认值。
 * 环境变量留给容器 compose、联调与测试覆盖用，日常配置写文件即可。
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PROVIDER_ID = "qwenwork";

/** pi 的 agent 目录，解析口径跟 pi 一致（PI_CODING_AGENT_DIR 优先） */
export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override || join(homedir(), ".pi", "agent");
}

/** 千问办公国内站（不做国际站） */
export const SITE = {
  label: "千问办公",
  /** 倍率为 0 的档位显示成这个，而不是 x 0.00 */
  freeLabel: "限免",
  gateway: "https://gateway.qwenwork.cn",
  /** 账本/积分等 web-parity 接口在站点域名，不在网关 */
  origin: "https://qwenwork.cn",
  clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
  redirectUri: "qwenwork-cn://",
  appVersion: "2.10.0",
  appBuild: "26122901",
  appReleaseVersion: "2.10.0-26122901",
  appMode: "standard",
  /** 协议取自 Windows 官方客户端，三个平台相关头固定发 Windows 取值 */
  platform: "win32",
  arch: "x64",
  deviceType: "windows",
} as const;

/** 网关端点（与 DSH qwenwork-connect 插件同源事实） */
export const PATHS = {
  deviceAuthorize: "/device/selectAccounts",
  devicePoll: "/api/v1/deviceToken/poll",
  deviceRefresh: "/api/v1/deviceToken/refresh",
  patExchange: "/api/v1/jobToken/exchange",
  chatModes: "/api/desktop/chat-modes",
  desktopSessions: "/api/desktop-sessions",
  accessTokenExchange: "/v1/access-tokens/exchange",
  accountContext: "/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
} as const;

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
/** 目录没给 max_output_tokens 时的兜底上限（网关硬上限 393216，别顶到） */
export const FALLBACK_MAX_OUTPUT_TOKENS = 32_768;

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

let fileCache: { mtimeMs: number | null; data: Record<string, unknown> } | undefined;
function fileCfg(): Record<string, unknown> {
  const path = join(agentDir(), "qwenwork.json");
  let mtimeMs: number | null = null;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    mtimeMs = null; // 文件不存在
  }
  if (fileCache !== undefined && fileCache.mtimeMs === mtimeMs) return fileCache.data;
  let data: Record<string, unknown> = {};
  if (mtimeMs !== null) {
    try {
      data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      data = {}; // 不是合法 JSON：视为没配
    }
  }
  fileCache = { mtimeMs, data };
  return data;
}

const overrides = new Map<string, string>();
/** 测试/运行时钉住某项（键名 = CONFIG 键，优先级最高）；传 null/undefined = 取消 */
export function overrideConfig(key: string, value: string | null | undefined): void {
  if (value === null || value === undefined) overrides.delete(key);
  else overrides.set(key, value);
}

/** 先查环境变量，再查配置文件同名键；接受 string/number/boolean */
function setting(envName: string, key: string): string | undefined {
  const pinned = overrides.get(key);
  if (pinned !== undefined) return pinned;
  const fromEnv = env(envName);
  if (fromEnv !== undefined) return fromEnv;
  const v = fileCfg()[key];
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return String(v);
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(envName: string, key: string, fallback: number): number {
  const raw = setting(envName, key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 设置页保存后重读文件配置（settings.ts 调用） */
export function reloadFileConfig(): void {
  fileCache = undefined;
}

/** 惰性求值：环境变量 > 配置文件 > 默认值；改文件后 reloadFileConfig() 即生效 */
export const CONFIG = {
  /** 覆盖网关地址（联调 / 走代理时用）。注意：provider 注册时读一次，改了要重启会话进程 */
  get gateway() {
    return (setting("QWENWORK_GATEWAY", "gateway") ?? SITE.gateway).replace(/\/+$/, "");
  },
  /** 无 UI 场景的免浏览器登录：个人访问令牌 */
  get personalAccessToken() {
    return setting("QWENWORK_PAT", "personalAccessToken");
  },
  /** MaaS base_url 追加路径；若实测网关要求 /v1 再设 */
  get baseSuffix() {
    return (setting("QWENWORK_BASE_SUFFIX", "baseSuffix") ?? "").replace(/\/+$/, "");
  },
  /** 强制某些模型走某种协议：`id=openai-responses,id2=anthropic-messages` */
  get protocolOverride() {
    return setting("QWENWORK_PROTOCOL_OVERRIDE", "protocolOverride");
  },
  /** x-mm-device-type 头 */
  get deviceType() {
    return setting("QWENWORK_DEVICE_TYPE", "deviceType") ?? SITE.deviceType;
  },
  /** 会话级 T2 缓存条数上限（pi-web 单进程承载多会话，必须有界） */
  get maxCachedSessions() {
    return num("QWENWORK_MAX_CACHED_SESSIONS", "maxCachedSessions", 64);
  },
  get requestTimeoutMs() {
    return num("QWENWORK_TIMEOUT_MS", "requestTimeoutMs", 30_000);
  },
  get loginTimeoutMs() {
    return num("QWENWORK_LOGIN_TIMEOUT_MS", "loginTimeoutMs", 300_000);
  },
  get loginPollIntervalMs() {
    return num("QWENWORK_LOGIN_POLL_MS", "loginPollIntervalMs", 2_000);
  },
  /** 模型目录缓存时长 */
  get catalogTtlMs() {
    return num("QWENWORK_CATALOG_TTL_MS", "catalogTtlMs", 300_000);
  },
  /** 推理被 429 限流后的自动重试次数（千问是按「账号+模型」的 60s 滑动窗口） */
  get rateLimitMaxRetries() {
    return num("QWENWORK_RATE_LIMIT_RETRIES", "rateLimitMaxRetries", 3);
  },
  /** 单次限流退避的最长等待；服务端 retry_after 超过它也照这个值等 */
  get rateLimitMaxWaitMs() {
    return num("QWENWORK_RATE_LIMIT_MAX_WAIT_MS", "rateLimitMaxWaitMs", 60_000);
  },
  /** 脱敏诊断信息写 stderr（pi-web 容器日志可见） */
  get debug() {
    return setting("QWENWORK_DEBUG", "debug") === "1";
  },
  /** 会话标题同步到千问办公（涉隐私，默认关；开启后仅上报跑过推理的会话名） */
  get titleSync() {
    return setting("QWENWORK_TITLE_SYNC", "titleSync") === "1";
  },
  /** 云端联网搜索工具 web_search（涉隐私，默认关；开启后检索词会发送到千问办公云端） */
  get webSearch() {
    return setting("QWENWORK_WEB_SEARCH", "webSearch") === "1";
  },
  /** 相邻搜索请求的最小发送间隔（错峰防 429），0 = 不间隔 */
  get webSearchMinIntervalMs() {
    return num("QWENWORK_SEARCH_MIN_INTERVAL_MS", "webSearchMinIntervalMs", 0);
  },
};

export function log(...args: unknown[]): void {
  if (CONFIG.debug) console.error("[qwenwork]", ...args);
}
