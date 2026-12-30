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

  const fieldRow = (root, r) => {
    const row = h("div", "qw-row");
    const label = h("label", "qw-label");
    label.append(r.label);
    if (r.hint) label.append(h("span", "qw-hint", `（${r.hint}）`));
    if (r.changed) label.append(h("span", "qw-changed", "已改"));
    if (r.envLocked) label.append(h("span", "qw-env", "环境变量锁"));
    row.append(label);

    if (r.type === "bool") {
      // 现代风开关：真 checkbox 隐在上层（保留键盘/焦点/禁用语义），旁边画滑块
      const sw = h("label", "qw-switchwrap");
      const cb = h("input", "qw-toggle");
      cb.type = "checkbox";
      cb.checked = r.value === true;
      cb.disabled = r.envLocked;
      cb.setAttribute("aria-label", r.label);
      cb.addEventListener("change", () => card.send({ type: "set", key: r.key, value: cb.checked }));
      sw.append(cb, h("span", "qw-switch"));
      row.append(sw);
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
      box.append(input);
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
.qw-num input { width: 110px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-input, var(--bg-panel)); color: var(--text); padding: 4px 8px; font: inherit; }
.qw-switchwrap { position: relative; display: inline-block; width: 38px; height: 22px; flex: none; }
.qw-toggle { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.qw-toggle:disabled { cursor: default; }
.qw-switch { position: absolute; inset: 0; display: block; border-radius: 11px; background: var(--border); transition: background .15s ease; pointer-events: none; }
.qw-switch::before { content: ""; position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.3); transition: transform .15s ease; }
.qw-toggle:checked + .qw-switch { background: var(--accent); }
.qw-toggle:checked + .qw-switch::before { transform: translateX(16px); }
.qw-toggle:focus-visible + .qw-switch { outline: 2px solid var(--accent); outline-offset: 2px; }
.qw-toggle:disabled + .qw-switch { opacity: .45; }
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
