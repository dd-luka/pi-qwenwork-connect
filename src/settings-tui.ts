/**
 * 设置页的 TUI 组件：pi CLI 里的主形态，也是 pi-web web card 加载失败的兜底。
 * 键位：↑/↓ 移动 · Enter 编辑/执行 · 数字输入 · Esc 取消编辑或关闭。
 */

import { snapshot } from "./settings.ts";

type Row =
  | { kind: "field"; key: string; label: string; type: "int" | "bool"; rawValue: number | boolean; display: string; changed: boolean; envLocked: boolean; hint: string | null }
  | { kind: "pat"; label: string; set: boolean }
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
  onPat(): void;
  onClose(): void;
  requestRender(): void;
}

const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", backspace: "\x7f" };

/** 单位换算：ms 值按秒/分钟显示，和 web card 同一口径 */
function displayValue(unit: string, v: unknown): string {
  if (typeof v !== "number") return String(v);
  if (unit !== "ms") return String(v);
  if (v >= 60_000 && v % 60_000 === 0) return `${v / 60_000} 分钟`;
  if (v >= 1_000 && v % 1_000 === 0) return `${v / 1_000} 秒`;
  return `${v} ms`;
}

interface SnapRow {
  key: string;
  label: string;
  type: "int" | "bool";
  unit: string;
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
      pat: { set: boolean };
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
          display: displayValue(r.unit, r.value),
          changed: r.changed,
          envLocked: r.envLocked,
          hint: r.hint,
        });
      }
    }
    rows.push({ kind: "pat", label: "PAT（免浏览器登录）", set: snap.pat.set });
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
      } else if (row.kind === "pat") return this.deps.onPat();
      else return this.deps.onAction(row.id);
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
        const shown = editing ? `[${this.editing!.text}▌]` : row.type === "bool" ? (row.rawValue ? "开" : "关") : row.display;
        const flags = [
          row.changed && !editing ? theme.fg("success", "已改") : null,
          row.envLocked ? theme.fg("warning", "被环境变量占用") : null,
        ].filter(Boolean);
        lines.push(`${mark}${row.label}  ${shown} ${flags.join(" ")}${row.hint !== null && !editing ? theme.fg("dim", `（${row.hint}）`) : ""}`);
      } else if (row.kind === "pat") {
        lines.push(`${mark}${row.label}  ${theme.fg(row.set ? "success" : "muted", row.set ? "已设置 ●●●●" : "未设置")}`);
      } else {
        lines.push(`${mark}${theme.fg(row.danger === true ? "error" : "accent", row.label)}`);
      }
    });
    if (this.notice !== null) lines.push("", this.notice);
    lines.push("", theme.fg("dim", "↑↓ 选择 · enter 编辑/执行 · esc 关闭 · gateway 等联调项请直接编辑配置文件"));
    return lines;
  }

  invalidate(): void {}
}
