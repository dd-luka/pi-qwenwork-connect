/**
 * 站点常量与可调口径。所有对外行为差异集中在这里，可由环境变量覆盖
 * （pi-web 里通过 compose 的 environment 传入）。
 */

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

function envInt(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const CONFIG = {
  /** 覆盖网关地址（联调 / 走代理时用） */
  gateway: (env("QWENWORK_GATEWAY") ?? SITE.gateway).replace(/\/+$/, ""),
  /** 无 UI 场景的免浏览器登录：个人访问令牌 */
  personalAccessToken: env("QWENWORK_PAT"),
  /** MaaS base_url 追加路径；若实测网关要求 /v1 再设 */
  baseSuffix: (env("QWENWORK_BASE_SUFFIX") ?? "").replace(/\/+$/, ""),
  /** 强制某些模型走某种协议：`id=openai-responses,id2=anthropic-messages` */
  protocolOverride: env("QWENWORK_PROTOCOL_OVERRIDE"),
  /** x-mm-device-type 头 */
  deviceType: env("QWENWORK_DEVICE_TYPE") ?? SITE.deviceType,
  /** 会话级 T2 缓存条数上限（pi-web 单进程承载多会话，必须有界） */
  maxCachedSessions: envInt("QWENWORK_MAX_CACHED_SESSIONS", 64),
  requestTimeoutMs: envInt("QWENWORK_TIMEOUT_MS", 30_000),
  loginTimeoutMs: envInt("QWENWORK_LOGIN_TIMEOUT_MS", 300_000),
  loginPollIntervalMs: envInt("QWENWORK_LOGIN_POLL_MS", 2_000),
  /** 模型目录缓存时长 */
  catalogTtlMs: envInt("QWENWORK_CATALOG_TTL_MS", 300_000),
  /** 推理被 429 限流后的自动重试次数（千问是按「账号+模型」的 60s 滑动窗口） */
  rateLimitMaxRetries: envInt("QWENWORK_RATE_LIMIT_RETRIES", 3),
  /** 单次限流退避的最长等待；服务端 retry_after 超过它也照这个值等 */
  rateLimitMaxWaitMs: envInt("QWENWORK_RATE_LIMIT_MAX_WAIT_MS", 60_000),
  /** 脱敏诊断信息写 stderr（pi-web 容器日志可见） */
  debug: env("QWENWORK_DEBUG") === "1",
} as const;

export function log(...args: unknown[]): void {
  if (CONFIG.debug) console.error("[qwenwork]", ...args);
}
