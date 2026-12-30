/**
 * 设置页数据层（pi-web web card 与 CLI TUI 共用）。
 *
 * 只管界面上暴露的键；gateway / baseSuffix / deviceType / catalogTtlMs /
 * protocolOverride / 设备码超时与轮询 / personalAccessToken 属于联调与无 UI 场景配置，
 * 不进 UI，在 qwenwork.json 里直接编辑。
 * 写文件保留未知键（含 PAT 与上面那些），保存即 reloadFileConfig 生效。
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, agentDir, reloadFileConfig } from "./config.ts";

export const SETTINGS_FILE = "qwenwork.json";

export interface FieldMeta {
  key: string;
  label: string;
  group: string;
  type: "int" | "bool";
  defaultValue: number | boolean;
  min?: number;
  max?: number;
  envVar: string;
  hint?: string;
}

/** 界面字段清单（分组按出现顺序呈现：工具 → 限流与缓存 → 隐私 → 调试）。时间值一律裸 ms，单位写进 label */
export const FIELDS: FieldMeta[] = [
  { key: "webSearch", label: "联网搜索工具", group: "工具", type: "bool", defaultValue: false, envVar: "QWENWORK_WEB_SEARCH", hint: "向 pi 注册 web_search 工具" },
  { key: "webSearchMinIntervalMs", label: "搜索最小间隔（ms）", group: "工具", type: "int", defaultValue: 0, min: 0, max: 60_000, envVar: "QWENWORK_SEARCH_MIN_INTERVAL_MS", hint: "0=不隔；常撞 429 再调" },
  { key: "rateLimitMaxRetries", label: "429 重试次数", group: "限流与缓存", type: "int", defaultValue: 3, min: 0, max: 10, envVar: "QWENWORK_RATE_LIMIT_RETRIES", hint: "0=关" },
  { key: "rateLimitMaxWaitMs", label: "单次退避封顶（ms）", group: "限流与缓存", type: "int", defaultValue: 60_000, min: 1_000, max: 600_000, envVar: "QWENWORK_RATE_LIMIT_MAX_WAIT_MS" },
  { key: "requestTimeoutMs", label: "请求超时（ms）", group: "限流与缓存", type: "int", defaultValue: 30_000, min: 1_000, max: 600_000, envVar: "QWENWORK_TIMEOUT_MS" },
  { key: "maxCachedSessions", label: "会话缓存上限", group: "限流与缓存", type: "int", defaultValue: 64, min: 1, max: 10_000, envVar: "QWENWORK_MAX_CACHED_SESSIONS" },
  { key: "titleSync", label: "同步会话标题", group: "隐私", type: "bool", defaultValue: false, envVar: "QWENWORK_TITLE_SYNC", hint: "千问账单页面按标题区分显示" },
  { key: "debug", label: "诊断日志", group: "调试", type: "bool", defaultValue: false, envVar: "QWENWORK_DEBUG", hint: "向 stderr 输出诊断信息" },
];

export function settingsFilePath(): string {
  return join(agentDir(), SETTINGS_FILE);
}

/** 文件不存在视为空配置；存在但读不了或不是合法 JSON 必须抛错，不能当空配置写回覆盖 */
function readFile(): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(settingsFilePath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("根节点不是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function readFileOrEmpty(): Record<string, unknown> {
  try {
    return readFile();
  } catch {
    return {};
  }
}

function writeFile(values: Record<string, unknown>): void {
  const dir = agentDir();
  mkdirSync(dir, { recursive: true });
  // 文件里可能有 PAT：收紧权限到 0600（已有文件也要 chmod，mode 只在新建时生效）
  writeFileSync(settingsFilePath(), `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  chmodSync(settingsFilePath(), 0o600);
  reloadFileConfig();
}

const corruptFileMessage = (): string => `配置文件 ${settingsFilePath()} 不是合法 JSON，未写入`;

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
  let values: Record<string, unknown>;
  try {
    values = readFile();
  } catch {
    return corruptFileMessage();
  }
  values[key] = value;
  writeFile(values);
  return null;
}

/** 恢复默认：只清界面管理的键，PAT 与文件里其它手工键（gateway 等）保留 */
export function resetDefaults(): string | null {
  let values: Record<string, unknown>;
  try {
    values = readFile();
  } catch {
    return corruptFileMessage();
  }
  for (const meta of FIELDS) delete values[meta.key];
  writeFile(values);
  return null;
}

/** web card / TUI 共用的渲染快照。notice 是上一次操作的回执文案 */
export function snapshot(notice?: string): Record<string, unknown> {
  const file = readFileOrEmpty();
  const rows = FIELDS.map((meta) => {
    const effective = (CONFIG as Record<string, unknown>)[meta.key];
    const envLocked = (process.env[meta.envVar] ?? "").trim() !== "";
    return {
      key: meta.key,
      label: meta.label,
      group: meta.group,
      type: meta.type,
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
    file: settingsFilePath(),
    notice: notice ?? null,
    actions: [
      { id: "refresh", label: "刷新目录" },
      { id: "clearT2", label: "清除T2缓存" },
      { id: "reset", label: "恢复默认", danger: true },
    ],
  };
}

/* ===== TUI 面板（原 settings-tui.ts）：pi CLI 主形态，也是 web card 失败的兜底 =====
 * 键位：↑/↓ 移动 · Enter 编辑/执行 · 数字输入 · Esc 取消编辑或关闭。
 */

type Row =
  | { kind: "field"; key: string; label: string; type: "int" | "bool"; rawValue: number | boolean; changed: boolean; envLocked: boolean; hint: string | null }
  | { kind: "button"; id: string; label: string; danger?: boolean };

interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface SettingsTuiDeps {
  theme: ThemeLike;
  /** 返回 null=成功，字符串=错误回执 */
  onSet(key: string, raw: unknown): string | null;
  onAction(id: string): void;
  onClose(): void;
  requestRender(): void;
}

const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", backspace: "\x7f" };

interface SnapRow {
  key: string;
  label: string;
  type: "int" | "bool";
  hint: string | null;
  value: number | boolean;
  changed: boolean;
  envLocked: boolean;
}

export class SettingsPanel {
  private cursor = 0;
  private editing: { key: string; text: string } | null = null;
  private notice: string | null = null;
  private readonly deps: SettingsTuiDeps;

  constructor(deps: SettingsTuiDeps) {
    this.deps = deps;
  }

  private rows(): Row[] {
    const snap = snapshot() as unknown as {
      groups: Array<{ rows: SnapRow[] }>;
      actions: Array<{ id: string; label: string; danger?: boolean }>;
    };
    const rows: Row[] = [];
    for (const g of snap.groups) {
      for (const r of g.rows) {
        rows.push({
          kind: "field",
          key: r.key,
          label: r.label,
          type: r.type,
          rawValue: r.value,
          changed: r.changed,
          envLocked: r.envLocked,
          hint: r.hint,
        });
      }
    }
    for (const a of snap.actions) rows.push({ kind: "button", id: a.id, label: a.label, danger: a.danger === true });
    return rows;
  }

  handleInput(data: string): void {
    if (this.editing !== null) {
      if (data === KEY.enter) {
        this.notice = this.deps.onSet(this.editing.key, this.editing.text) ?? "已保存";
        this.editing = null;
      } else if (data === KEY.esc) this.editing = null;
      else if (data === KEY.backspace || data === "\b") this.editing = { ...this.editing, text: this.editing.text.slice(0, -1) };
      else if (data.length === 1 && data >= "0" && data <= "9") this.editing = { ...this.editing, text: this.editing.text + data };
      return this.deps.requestRender();
    }
    const rows = this.rows();
    if (data === KEY.esc || data === "q") return this.deps.onClose();
    if (data === KEY.down) this.cursor = Math.min(this.cursor + 1, rows.length - 1);
    else if (data === KEY.up) this.cursor = Math.max(this.cursor - 1, 0);
    else if (data === KEY.enter || data === " ") {
      const row = rows[this.cursor]!;
      if (row.kind === "field") {
        if (row.type === "bool") this.notice = this.deps.onSet(row.key, !row.rawValue) ?? "已保存";
        else this.editing = { key: row.key, text: String(row.rawValue) };
      } else return this.deps.onAction(row.id);
    } else return;
    this.deps.requestRender();
  }

  render(): string[] {
    const { theme } = this.deps;
    const rows = this.rows();
    const lines = [theme.bold("千问办公 · 设置"), ""];
    rows.forEach((row, i) => {
      const mark = i === this.cursor ? theme.fg("accent", "▸ ") : "  ";
      if (row.kind === "field") {
        const editing = this.editing?.key === row.key;
        const shown = editing ? `[${this.editing!.text}▌]` : row.type === "bool" ? (row.rawValue ? "开" : "关") : String(row.rawValue);
        const flags = [
          row.changed && !editing ? theme.fg("success", "已改") : null,
          row.envLocked ? theme.fg("warning", "环境变量锁") : null,
        ].filter(Boolean);
        lines.push(`${mark}${row.label}  ${shown} ${flags.join(" ")}${row.hint !== null && !editing ? theme.fg("dim", `（${row.hint}）`) : ""}`);
      } else {
        lines.push(`${mark}${theme.fg(row.danger === true ? "error" : "accent", row.label)}`);
      }
    });
    if (this.notice !== null) lines.push("", this.notice);
    lines.push("", theme.fg("dim", "↑↓ 选择 · enter 编辑 · esc 关闭 · 联调项改 qwenwork.json"));
    return lines;
  }

  invalidate(): void {}
}
