// 千问办公设置页的 pi-web web card（ADR 0008）：右侧面板 tab 里的 HTML 表单。
// 沙箱 frame、无网络、无 import —— 必须保持单文件自含；语法不新于 Safari 16.2。
// 数据与写盘都在扩展侧（src/settings.ts），本文件只画 props 并把操作 send 回去。

export default function configCard(initial) {
  let card = initial;
  let last = null;
  let resetArmed = false;

  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };

  const fmt = (unit, v) => {
    if (typeof v !== "number") return String(v);
    if (unit !== "ms") return String(v);
    if (v >= 60000 && v % 60000 === 0) return `${v / 60000} 分钟`;
    if (v >= 1000 && v % 1000 === 0) return `${v / 1000} 秒`;
    return `${v} ms`;
  };

  const fieldRow = (root, r) => {
    const row = h("div", "qw-row");
    const label = h("label", "qw-label");
    label.append(r.label);
    if (r.hint) label.append(h("span", "qw-hint", `（${r.hint}）`));
    if (r.changed) label.append(h("span", "qw-changed", "已改"));
    if (r.envLocked) label.append(h("span", "qw-env", "被环境变量占用"));
    row.append(label);

    if (r.type === "bool") {
      const cb = h("input", "qw-toggle");
      cb.type = "checkbox";
      cb.checked = r.value === true;
      cb.disabled = r.envLocked;
      cb.addEventListener("change", () => card.send({ type: "set", key: r.key, value: cb.checked }));
      row.append(cb);
    } else {
      const box = h("div", "qw-num");
      const input = h("input");
      input.type = "number";
      input.value = String(r.value);
      if (r.min !== null) input.min = String(r.min);
      if (r.max !== null) input.max = String(r.max);
      input.disabled = r.envLocked;
      const commit = () => {
        if (input.value !== String(r.value)) card.send({ type: "set", key: r.key, value: input.value });
      };
      input.addEventListener("change", commit);
      input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
      box.append(input, h("span", "qw-unit", fmt(r.unit, r.value) === String(r.value) ? "" : `= ${fmt(r.unit, r.value)}`));
      row.append(box);
    }
    root.append(row);
  };

  const render = (props) => {
    if (!props || props === last) return;
    last = props;
    const el = card.el;
    el.replaceChildren();
    el.className = "qw";

    const head = h("div", "qw-head");
    head.append(h("h3", "qw-title", props.title), h("div", "qw-actions"));
    const actions = head.querySelector(".qw-actions");
    for (const a of props.actions) {
      const btn = h("button", a.danger ? "qw-btn qw-danger" : "qw-btn", a.danger && resetArmed ? "再点一次确认" : a.label);
      btn.addEventListener("click", () => {
        if (a.id === "reset" && !resetArmed) { resetArmed = true; last = null; render(props); return; }
        if (a.id === "reset") resetArmed = false;
        card.send({ type: "action", action: a.id });
      });
      actions.append(btn);
    }
    el.append(head);

    for (const g of props.groups) {
      const box = h("section", "qw-group");
      box.append(h("div", "qw-group-title", g.name));
      for (const r of g.rows.filter((x) => !x.advanced)) fieldRow(box, r);
      const adv = g.rows.filter((x) => x.advanced);
      if (adv.length) {
        const d = h("details");
        d.append(h("summary", "qw-group-title", "高级"));
        for (const r of adv) fieldRow(d, r);
        box.append(d);
      }
      el.append(box);
    }

    const pat = h("section", "qw-group");
    pat.append(h("div", "qw-group-title", "凭据"));
    const prow = h("div", "qw-row");
    prow.append(h("label", "qw-label", props.pat.set ? "PAT 已设置（不回显）" : "PAT 未设置"));
    const inp = h("input", "qw-pat");
    inp.type = "password";
    inp.placeholder = props.pat.set ? "粘贴新值以更换…" : "粘贴 PAT…";
    const save = h("button", "qw-btn", "保存");
    save.addEventListener("click", () => { if (inp.value) card.send({ type: "pat", value: inp.value }); });
    const clear = h("button", "qw-btn", "清除");
    clear.addEventListener("click", () => card.send({ type: "pat", value: "" }));
    prow.append(inp, save, clear);
    pat.append(prow);
    el.append(pat);

    if (props.notice) el.append(h("div", "qw-notice", props.notice));
    el.append(h("div", "qw-file", `配置文件 ${props.file} · 改存即生效`));

    const style = h("style");
    style.textContent = `
.qw { font: 13px/1.5 var(--font-ui, system-ui); color: var(--text); padding: 8px 4px; display: flex; flex-direction: column; gap: 14px; }
.qw-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.qw-title { margin: 0; font-size: 15px; }
.qw-actions { display: flex; gap: 6px; }
.qw-btn { border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel, transparent); color: var(--text); padding: 4px 10px; cursor: pointer; font: inherit; }
.qw-btn:hover { background: var(--bg-hover); }
.qw-danger { color: var(--danger, var(--text)); }
.qw-group-title { font-size: 11px; color: var(--text-muted); margin-bottom: 6px; }
.qw-row { display: flex; align-items: center; gap: 10px; padding: 4px 0; }
.qw-label { flex: 1; min-width: 120px; }
.qw-hint { color: var(--text-muted); font-size: 11px; }
.qw-changed { color: var(--success, var(--accent)); font-size: 11px; margin-left: 6px; }
.qw-env { color: var(--warning, var(--text)); font-size: 11px; margin-left: 6px; }
.qw-num { display: flex; align-items: center; gap: 6px; }
.qw-num input, .qw-pat { width: 110px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-input, var(--bg-panel)); color: var(--text); padding: 4px 8px; font: inherit; }
.qw-pat { width: 220px; }
.qw-unit { color: var(--text-muted); font-size: 11px; }
.qw-toggle { width: 18px; height: 18px; accent-color: var(--accent); }
.qw-notice { padding: 6px 10px; border-radius: 8px; background: var(--bg-hover); }
.qw-file { color: var(--text-muted); font-size: 11px; }
summary { cursor: pointer; }`;
    el.append(style);
  };

  render(card.props);
  return {
    // pi-web 每次重绘传回的是整个 card（props 已刷新），不是裸 props —— 官方 board 示例同形
    update(next) { card = next; render(next.props); },
    dispose() {},
  };
}
