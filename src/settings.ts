/**
 * 设置页数据层（pi-web web card 与 CLI TUI 共用）。
 *
 * 只管界面上暴露的键；gateway / baseSuffix / deviceType / catalogTtlMs /
 * protocolOverride 属于联调向配置，不进 UI，在 qwenwork.json 里直接编辑。
 * 写文件保留未知键（含 PAT 与上面那些），保存即 reloadFileConfig 生效。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, agentDir, reloadFileConfig } from "./config.ts";

export const SETTINGS_FILE = "qwenwork.json";

export interface FieldMeta {
  key: string;
  label: string;
  group: string;
  type: "int" | "bool";
  /** 展示单位换算：ms 值按秒/分钟显示 */
  unit?: "ms" | "count";
  defaultValue: number | boolean;
  min?: number;
  max?: number;
  advanced?: boolean;
  envVar: string;
  hint?: string;
}

/** 界面字段清单。第一行会成为 web card tab 标题，见 index.ts 的 props() */
export const FIELDS: FieldMeta[] = [
  { key: "rateLimitMaxRetries", label: "429 自动重试次数", group: "限流与缓存", type: "int", unit: "count", defaultValue: 3, min: 0, max: 10, envVar: "QWENWORK_RATE_LIMIT_RETRIES", hint: "0 = 关闭" },
  { key: "rateLimitMaxWaitMs", label: "单次退避封顶", group: "限流与缓存", type: "int", unit: "ms", defaultValue: 60_000, min: 1_000, max: 600_000, envVar: "QWENWORK_RATE_LIMIT_MAX_WAIT_MS" },
  { key: "requestTimeoutMs", label: "请求超时", group: "限流与缓存", type: "int", unit: "ms", defaultValue: 30_000, min: 1_000, max: 600_000, envVar: "QWENWORK_TIMEOUT_MS" },
  { key: "maxCachedSessions", label: "会话缓存上限", group: "限流与缓存", type: "int", unit: "count", defaultValue: 64, min: 1, max: 10_000, envVar: "QWENWORK_MAX_CACHED_SESSIONS" },
  { key: "loginTimeoutMs", label: "设备码整体等待", group: "凭据", type: "int", unit: "ms", defaultValue: 300_000, min: 10_000, max: 900_000, advanced: true, envVar: "QWENWORK_LOGIN_TIMEOUT_MS" },
  { key: "loginPollIntervalMs", label: "设备码轮询间隔", group: "凭据", type: "int", unit: "ms", defaultValue: 2_000, min: 500, max: 60_000, advanced: true, envVar: "QWENWORK_LOGIN_POLL_MS" },
  { key: "debug", label: "诊断日志（stderr）", group: "调试", type: "bool", defaultValue: false, envVar: "QWENWORK_DEBUG" },
  { key: "titleSync", label: "同步会话标题到千问办公", group: "隐私", type: "bool", defaultValue: false, envVar: "QWENWORK_TITLE_SYNC", hint: "开启后，跑过推理的会话标题（未 /name 命名时为首条消息，同界面显示）会上传到 qwenwork.cn（账单/会话列表显示用）；纯本地会话不会上报" },
];

export function settingsFilePath(): string {
  return join(agentDir(), SETTINGS_FILE);
}

function readFile(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(settingsFilePath(), "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeFile(values: Record<string, unknown>): void {
  const dir = agentDir();
  mkdirSync(dir, { recursive: true });
  // 文件里可能有 PAT：收紧权限到 0600
  writeFileSync(settingsFilePath(), `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  reloadFileConfig();
}

/** 校验并归一化一个值；不合法返回 error 文案 */
export function validate(meta: FieldMeta, raw: unknown): { value?: number | boolean; error?: string } {
  if (meta.type === "bool") {
    if (typeof raw === "boolean") return { value: raw };
    if (raw === "true" || raw === "1") return { value: true };
    if (raw === "false" || raw === "0" || raw === "") return { value: false };
    return { error: `${meta.label}：需要 true/false` };
  }
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return { error: `${meta.label}：需要整数` };
  if (meta.min !== undefined && n < meta.min) return { error: `${meta.label}：最小 ${meta.min}` };
  if (meta.max !== undefined && n > meta.max) return { error: `${meta.label}：最大 ${meta.max}` };
  return { value: n };
}

/** 写一个界面键；成功返回 null，失败返回错误文案。即时保存模型 */
export function setValue(key: string, raw: unknown): string | null {
  const meta = FIELDS.find((f) => f.key === key);
  if (!meta) return `未知设置项 ${key}`;
  const { value, error } = validate(meta, raw);
  if (error) return error;
  const values = readFile();
  values[key] = value;
  writeFile(values);
  return null;
}

export function setPat(token: string | null | undefined): void {
  const values = readFile();
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (trimmed === "") delete values.personalAccessToken;
  else values.personalAccessToken = trimmed;
  writeFile(values);
}

/** 恢复默认：只清界面管理的键，PAT 与文件里其它手工键（gateway 等）保留 */
export function resetDefaults(): void {
  const values = readFile();
  for (const meta of FIELDS) delete values[meta.key];
  writeFile(values);
}

/** web card / TUI 共用的渲染快照。notice 是上一次操作的回执文案 */
export function snapshot(notice?: string): Record<string, unknown> {
  const file = readFile();
  const rows = FIELDS.map((meta) => {
    const effective = (CONFIG as Record<string, unknown>)[meta.key];
    const envLocked = (process.env[meta.envVar] ?? "").trim() !== "";
    return {
      key: meta.key,
      label: meta.label,
      group: meta.group,
      type: meta.type,
      unit: meta.unit ?? "count",
      advanced: meta.advanced === true,
      hint: meta.hint ?? null,
      value: effective,
      defaultValue: meta.defaultValue,
      min: meta.min ?? null,
      max: meta.max ?? null,
      changed: file[meta.key] !== undefined,
      envLocked,
    };
  });
  const groups: Array<{ name: string; rows: unknown[] }> = [];
  for (const row of rows) {
    let g = groups.find((x) => x.name === (row as { group: string }).group);
    if (g === undefined) (g = { name: (row as { group: string }).group, rows: [] }), groups.push(g);
    (g.rows as unknown[]).push(Object.fromEntries(Object.entries(row).filter(([k]) => k !== "group")));
  }
  return {
    title: "千问办公 · 设置",
    groups,
    pat: { set: file.personalAccessToken !== undefined || (process.env.QWENWORK_PAT ?? "").trim() !== "" },
    file: settingsFilePath(),
    notice: notice ?? null,
    actions: [
      { id: "refresh", label: "刷新目录" },
      { id: "clearT2", label: "清除T2缓存" },
      { id: "reset", label: "恢复默认", danger: true },
    ],
  };
}
