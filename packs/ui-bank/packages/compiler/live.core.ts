// The script that makes a preview page answer: filters filter, a record opens, a form checks itself, a decision counts.
// It reads only the data-* hooks the organs already write, keeps the organs' own rules and messages, and never calls a server.
// `compileScreenToHtml(…, { live: true })` adds it. Without that a page has no script, which is what the crucible judges.
import { MIN_REASON } from "../organs/core/organs.api.ts";

export const LIVE_CSS = `.ui-toast { position: fixed; left: 50%; bottom: 20px; z-index: 60; max-width: calc(100vw - 32px); \
padding: var(--ui-space-2) var(--ui-space-4); transform: translateX(-50%); border-radius: min(var(--ui-radius-control), 14px); \
background: var(--ui-ink); color: var(--ui-canvas); font-weight: 500; animation: ui-toast var(--ui-duration) var(--ui-easing); }
@keyframes ui-toast { from { opacity: 0; transform: translate(-50%, 8px); } }
.ui-sent { display: grid; justify-items: start; gap: var(--ui-space-3); padding: var(--ui-space-4) 0; }
`;

export const LIVE_JS = `(() => {
  const root = document.querySelector("[data-organ]");
  if (!root) return;
  const all = (s, r = root) => [...r.querySelectorAll(s)], one = (s, r = root) => r.querySelector(s);
  const press = (b, on) => b.setAttribute("aria-pressed", on ? "true" : "false");
  let toast, timer;
  const say = (text) => {
    toast?.remove();
    toast = Object.assign(document.createElement("div"), { className: "ui-toast", textContent: text });
    toast.setAttribute("role", "status");
    document.body.append(toast);
    clearTimeout(timer);
    timer = setTimeout(() => toast.remove(), 2600);
  };
  const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const when = (k) => { const [y, m, d] = k.split("-"); return (d ? Number(d) + " " : "") + (m ? MONTHS[m - 1] + " " : "") + y; };
  // money stays whole minor units; only its words are made here, the way the first figure on the page has them
  const wording = (sample, digits) => {
    const sym = sample.replace(/[-\\d,.]/g, ""), before = !/[A-Z]{3}/.test(sym);
    return (n) => {
      const s = String(n < 0n ? -n : n).padStart(digits + 1, "0"), cut = s.length - digits;
      const body = s.slice(0, cut).replace(/\\B(?=(\\d{3})+$)/g, ",") + (digits ? "." + s.slice(cut) : "");
      return (n < 0n ? "-" : "") + (before ? sym + body : body + sym);
    };
  };
  const bar = (c, label, n, most) => { c.dataset.label = label; const a = n < 0n ? -n : n; c.style.setProperty("--bar", (most ? Number((a * 100n + most / \
2n) / most) : 0) + "%"); return c; };
  const td = (text, cls) => { const c = document.createElement("td"), v = document.createElement("span"); v.className = "ui-num " + (cls || ""); \
v.textContent = text; c.append(v); return c; };

  const ledger = () => {
    const rows = all("[data-entries] tbody tr"), pills = all("[data-status-pill]"), clear = one("[data-status-clear]"), body = one("[data-rollup] tbody");
    const money = wording(one("[data-total=inflow] [data-minor]").textContent, Number(root.dataset.digits)), tone = (n) => "ui-tone-" + (n > 0n ? \
"positive" : n < 0n ? "negative" : "muted");
    const on = new Set();
    let period = one("[data-period][aria-pressed=true]").dataset.period;
    const draw = () => {
      const seen = new Map(), sum = { inflow: 0n, outflow: 0n, net: 0n, count: 0 };
      for (const r of rows) {
        r.hidden = on.size > 0 && !on.has(r.dataset.status);
        if (r.hidden) continue;
        const n = BigInt(r.dataset.minor), key = r.dataset.date.slice(0, { day: 10, month: 7, year: 4 }[period]), b = seen.get(key) || { inflow: 0n, \
outflow: 0n, net: 0n, count: 0 };
        for (const t of [b, sum]) { t[n < 0n ? "outflow" : "inflow"] += n; t.net += n; t.count += 1; }
        seen.set(key, b);
      }
      const most = [...seen.values()].flatMap((b) => [b.inflow, -b.outflow]).reduce((a, b) => (b > a ? b : a), 0n);
      body.replaceChildren(...[...seen].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([key, b]) => {
        const tr = document.createElement("tr"), th = document.createElement("th");
        th.scope = "row"; th.textContent = when(key);
        tr.append(th, bar(td(money(b.inflow)), "In", b.inflow, most), bar(td(money(b.outflow)), "Out", b.outflow, most), td(money(b.net), tone(b.net)), \
td(String(b.count)));
        return tr;
      }));
      for (const k of ["inflow", "outflow", "net"]) { const v = one("[data-total=" + k + "] .ui-num"); v.textContent = money(sum[k]); v.dataset.minor = \
String(sum[k]); if (k === "net") v.className = "ui-num " + tone(sum.net); }
      one("[data-total=count] .ui-num").textContent = String(sum.count);
      pills.forEach((p) => press(p, on.has(p.dataset.statusPill)));
      press(clear, on.size === 0);
      all("[data-period]").forEach((p) => press(p, p.dataset.period === period));
    };
    root.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.period) period = b.dataset.period;
      else if (b.dataset.statusPill) { if (!on.delete(b.dataset.statusPill)) on.add(b.dataset.statusPill); }
      else if (b === clear) on.clear();
      else return;
      draw();
    });
    press(clear, true);
  };

  const table = () => {
    const body = one("tbody"), first = [...body.rows], cells = (r, key) => one('[data-field="' + key + '"]', r);
    let sort = [];
    const by = (a, b) => {
      for (const { key, dir } of sort) {
        const x = cells(a, key), y = cells(b, key), p = x.dataset.sortValue, q = y.dataset.sortValue;
        if (p === q) continue;
        const c = p === "" ? 1 : q === "" ? -1 : /^(int|money_minor)$/.test(x.dataset.kind) ? (BigInt(p) < BigInt(q) ? -1 : 1) : x.dataset.kind === \
"enum" ? x.dataset.values.split("|").indexOf(p) - x.dataset.values.split("|").indexOf(q) : (p.toLowerCase() === q.toLowerCase() ? p < q : p.toLowerCase() \
< q.toLowerCase()) ? -1 : 1;
        return dir === "asc" ? c : -c;
      }
      return first.indexOf(a) - first.indexOf(b);
    };
    const sums = all("[data-total-of]").map((c) => [c, wording(c.textContent, Number(c.dataset.digits))]);
    const draw = () => {
      const q = one("[data-search]").value.trim().toLowerCase(), picks = all("[data-filter]").filter((s) => s.value);
      let n = 0;
      for (const r of first.toSorted(by)) {
        r.hidden = !(!q || [...r.cells].some((c) => (c.dataset.plain + " " + c.textContent).toLowerCase().includes(q))) || !picks.every((s) => cells(r, \
s.dataset.filter).dataset.sortValue === s.value);
        if (!r.hidden) n += 1;
        body.append(r);
      }
      one("[data-empty]").hidden = n > 0;
      for (const [c, money] of sums) c.textContent = money(first.filter((r) => !r.hidden).reduce((t, r) => t + BigInt(cells(r, \
c.dataset.totalOf).dataset.sortValue || 0), 0n));
      if (one("[data-shown-count]")) { one("[data-shown-count]").textContent = String(n); one("[data-shown-word]").textContent = n === 1 ? "row" : "rows"; }
      for (const t of all("[data-tab-of]")) press(t, one('[data-filter="' + t.dataset.tabOf + '"]').value === t.dataset.tabValue);
      for (const th of all("th[data-key]")) { const k = sort.find((s) => s.key === th.dataset.key); th.setAttribute("aria-sort", k ? (k.dir === "asc" ? \
"ascending" : "descending") : "none"); }
    };
    root.addEventListener("input", draw);
    root.addEventListener("click", (e) => {
      const s = e.target.closest("[data-sort]"), x = e.target.closest("[data-export]"), t = e.target.closest("[data-tab-of]");
      if (t) { one('[data-filter="' + t.dataset.tabOf + '"]').value = t.dataset.tabValue; draw(); }
      if (s) {
        const key = s.dataset.sort, was = sort.find((k) => k.key === key), next = !was ? { key, dir: "asc" } : was.dir === "asc" ? { key, dir: "desc" } \
: null;
        sort = !e.shiftKey ? [next] : was ? sort.map((k) => (k === was ? next : k)) : [...sort, next];
        sort = sort.filter(Boolean);
        draw();
      }
      if (x) {
        // a cell a spreadsheet would run as a formula goes out as text
        const safe = (t) => '"' + (/^[=+@\\t]|^-(?!\\d)/.test(t) ? "'" + t : t).replace(/"/g, '""') + '"', seen = [...body.rows].filter((r) => !r.hidden);
        const csv = [all("th[data-key]").map((h) => safe(h.dataset.key)), ...seen.map((r) => [...r.cells].map((c) => safe(c.dataset.plain)))].map((l) => \
l.join(",")).join("\\r\\n");
        const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([csv], { type: "text/csv" })), download: \
x.dataset.filename });
        a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        say(x.dataset.filename + ", " + seen.length + (seen.length === 1 ? " row" : " rows"));
      }
    });
    root.addEventListener("dblclick", (e) => { if (e.target.closest("[data-editable=true]")) say("Editing in place comes with the React screen"); });
    body.addEventListener("keydown", (e) => {
      const c = e.target.closest("td"), go = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
      if (!c || !go) return;
      const rows = [...body.rows].filter((r) => !r.hidden), to = rows[rows.indexOf(c.parentElement) + go[0]]?.cells[c.cellIndex + go[1]];
      if (to) { e.preventDefault(); c.tabIndex = -1; to.tabIndex = 0; to.focus(); }
    });
  };

  const drawer = () => {
    const box = one("[data-drawer]"), scrim = one("[data-scrim]"), content = one("[data-drawer-content]");
    let from = null;
    const show = (on) => { box.hidden = scrim.hidden = !on; box.dataset.state = on ? "open" : "closed"; if (on) one("[data-close]").focus(); else \
from?.focus(); };
    const tab = (b) => {
      for (const t of all("[role=tab]", content)) { const is = t === b; t.setAttribute("aria-selected", String(is)); t.tabIndex = is ? 0 : -1; }
      for (const p of all("[role=tabpanel]", content)) p.hidden = p.dataset.panel !== b.dataset.tab;
    };
    root.addEventListener("click", (e) => {
      const open = e.target.closest("[data-open]"), t = e.target.closest("[role=tab]");
      if (open) {
        from = open;
        content.replaceChildren(one('template[data-detail-for="' + CSS.escape(open.dataset.open) + '"]').content.cloneNode(true));
        one("[data-drawer-title]").textContent = one(".ui-record-title", open).textContent;
        one("[data-drawer-tile]").textContent = one(".ui-tile", open).textContent;
        show(true);
      } else if (t) tab(t);
      else if (e.target === scrim || e.target.closest("[data-close]")) show(false);
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return show(false);
      const t = e.target.closest("[role=tab]"), step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (t && step) { const tabs = all("[role=tab]", content), to = tabs[(tabs.indexOf(t) + step + tabs.length) % tabs.length]; tab(to); to.focus(); }
      if (e.key !== "Tab") return;
      const stops = all("button:not([tabindex='-1']), a[href], input, select, textarea", box).filter((x) => x.offsetParent), end = e.shiftKey ? stops[0] \
: stops[stops.length - 1];
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? stops[stops.length - 1] : stops[0]).focus(); }
    });
  };

  const wizard = () => {
    const form = one("[data-wizard-form]"), steps = all("[data-step]"), marks = all("[data-step-ind]"), count = one("[data-step-count]");
    let at = 0;
    const wrong = (f) => {
      const d = f.dataset, v = f.value.trim(), name = d.label;
      if (v === "") return d.required ? name + " is required" : "";
      if (d.kind === "int" && !/^-?\\d{1,15}$/.test(v)) return name + " must be a whole number";
      if (d.kind === "money_minor" && !/^-?\\d{1,24}(\\.\\d{1,2})?$/.test(v.replace(/^[^\\d-]+/, "").replace(/,/g, ""))) return "not a money amount: " + v;
      if (d.kind === "date" && !/^\\d{4}-\\d\\d-\\d\\d$/.test(v)) return name + " must be a real date (YYYY-MM-DD)";
      if (d.format === "email" && !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v)) return name + " must be an email address";
      if (d.maxlength && v.length > Number(d.maxlength)) return name + " must be at most " + d.maxlength + " characters";
      if (d.kind === "int" || d.kind === "money_minor") {
        const n = Number(v.replace(/[^\\d.-]/g, "")) * (d.kind === "int" ? 1 : 100);
        if (d.min && n < Number(d.min)) return name + " is below the minimum";
        if (d.max && n > Number(d.max)) return name + " is above the maximum";
      }
      return "";
    };
    const check = (f) => { const t = wrong(f); one('[data-error-for="' + f.dataset.field + '"]').textContent = t; if (t) f.setAttribute("aria-invalid", \
"true"); else f.removeAttribute("aria-invalid"); return t; };
    const good = () => { const bad = all("[data-field]", steps[at]).filter((f) => check(f)); bad[0]?.focus(); return bad.length === 0; };
    const go = (n) => {
      at = n;
      steps.forEach((s, i) => { s.hidden = i !== at; });
      marks.forEach((m, i) => { if (i === at) m.setAttribute("aria-current", "step"); else m.removeAttribute("aria-current"); m.dataset.done = String(i < \
at); });
      count.textContent = "Step " + (at + 1) + " of " + steps.length;
      one("[data-back]").disabled = at === 0;
      one("[data-next]").hidden = at === steps.length - 1;
      one("[data-submit]").hidden = at !== steps.length - 1;
      one("[data-field]", steps[at])?.focus();
    };
    form.addEventListener("change", (e) => { if (e.target.dataset.field) check(e.target); });
    form.addEventListener("input", (e) => { if (e.target.getAttribute("aria-invalid")) check(e.target); });
    one("[data-back]").addEventListener("click", () => go(at - 1));
    one("[data-next]").addEventListener("click", () => { if (good()) go(at + 1); });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!good()) return;
      if (at < steps.length - 1) return go(at + 1);
      const sent = document.createElement("div"), h = document.createElement("h3"), p = document.createElement("p"), again = \
document.createElement("button");
      sent.className = "ui-sent"; sent.tabIndex = -1; h.textContent = "Sent"; p.textContent = "This is a preview, so it went nowhere. In your app it \
reaches your server once, however often it is pressed.";
      again.type = "button"; again.className = "ui-btn"; again.textContent = "Start again";
      again.addEventListener("click", () => { form.reset(); sent.remove(); form.hidden = false; go(0); });
      sent.append(h, p, again); form.hidden = true; marks.forEach((m) => { m.removeAttribute("aria-current"); m.dataset.done = "true"; }); \
form.after(sent); sent.focus();
    });
  };

  const approvals = () => {
    const desk = one(".ui-desk"), said = new Map(all("[data-pick]").map((a) => [a, one("[data-pick-state]", a).textContent]));
    if (one("[data-pick]")) desk.dataset.one = "";
    const pick = (a) => { for (const [x] of said) { if (x === a) x.setAttribute("aria-current", "true"); else x.removeAttribute("aria-current"); } for \
(const i of all("[data-item]")) i.toggleAttribute("data-picked", i.dataset.item === a.dataset.pick); };
    const tally = () => {
      for (const [a, was] of said) { const state = one('[data-item="' + CSS.escape(a.dataset.pick) + '"]').dataset.state, done = state !== "pending"; if \
(done) a.dataset.state = state; else delete a.dataset.state; one("[data-pick-state]", a).textContent = done ? state[0].toUpperCase() + state.slice(1) : \
was; }
      for (const k of ["pending", "approved", "rejected"]) one("[data-count=" + k + "]").textContent = String(all('[data-item][data-state="' + k + \
'"]').length); };
    root.addEventListener("click", (e) => {
      const go = e.target.closest("[data-pick]");
      if (go) { e.preventDefault(); return pick(go); }
      const b = e.target.closest("[data-decide], [data-undo]"), item = e.target.closest("[data-item]");
      if (!b || b.getAttribute("aria-disabled") === "true") return;
      const err = one("[data-error]", item), wrap = one("[data-reason-wrap]", item), final = item.dataset.reversibility === "one_way_door";
      err.textContent = "";
      if (b.hasAttribute("data-undo")) { item.dataset.state = "pending"; b.remove(); tally(); return one("[data-decide]", item).focus(); }
      if (b.dataset.decide === "approve" && final && !one("[data-confirm]", item).checked) { err.textContent = "This cannot be undone. Confirm to \
approve."; return one("[data-confirm]", item).focus(); }
      if (b.dataset.decide === "reject") {
        const why = one("[data-reason]", item);
        if (wrap.hidden) { wrap.hidden = false; return why.focus(); }
        if (why.value.trim().length < ${MIN_REASON}) { err.textContent = "A reason of at least ${MIN_REASON} characters is required to reject."; return \
why.focus(); }
      }
      wrap.hidden = true;
      item.dataset.state = b.dataset.decide === "approve" ? "approved" : "rejected";
      if (!final) { const undo = Object.assign(document.createElement("button"), { type: "button", className: "ui-btn", textContent: "Undo" }); \
undo.dataset.undo = ""; b.parentElement.append(undo); undo.focus(); }
      tally();
      say(item.dataset.state === "approved" ? "Approved" : "Rejected");
    });
  };

  const figures = () => root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-kpi]");
    if (!b) return;
    all("[data-kpi]").forEach((k) => press(k, k === b));
    all("[data-chart]").forEach((c) => { c.hidden = c.dataset.chart !== b.dataset.kpi; });
  });

  ({ "kpi-telemetry-strip": figures, "ledger-money-view": ledger, "record-table": table, "entity-detail-drawer": drawer, "form-wizard": wizard, \
"approval-queue": approvals })[root.dataset.organ]?.();
  root.addEventListener("click", (e) => { const a = e.target.closest("[data-action]"); if (a && a.getAttribute("aria-disabled") !== "true") \
say(a.textContent.trim() + ": your app does this part"); });
})();
`;
