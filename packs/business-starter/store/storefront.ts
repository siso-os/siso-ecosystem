// SISO Software Store ("SISO Blocks") Static Business-Owner Storefront Generator.
// Zero external deps, zero CDNs/fonts, dual light+dark mode, interactive modules/2 cart + licence transparency.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../../packages/contract/contract.api.ts';
import { loadCatalog, resolveCatalogPath, type StoreBlock } from './store.ts';

export interface RejectedItem {
  readonly id?: string;
  readonly name?: string;
  readonly upstream?: string;
  readonly license?: string;
  readonly why?: string;
  readonly reason?: string;
}

export interface StorefrontDoc {
  readonly blocks: readonly StoreBlock[];
  readonly rejected?: readonly RejectedItem[];
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderStorefrontHtml(doc: StorefrontDoc): string {
  const categories = [...new Set(doc.blocks.map((b) => b.category))].toSorted();
  const payload = JSON.stringify(doc.blocks.map((b) => ({
    id: b.id, version: b.version, name: b.name, summary: b.summary, tier: b.tier, category: b.category,
    status: b.status, placement: b.residency.placement, capabilities: b.capabilities,
    touchesMoney: b.moneyContract.touchesMoney, exitDrillCompliant: b.exitDrillCompliant,
    upstream: b.upstreamOss
      ? `${b.upstreamOss.repo} (${b.upstreamOss.license} · ${b.upstreamOss.licenseVerdict})`
      : 'Native SISO',
    rank: b.roi90?.rank ?? 99, score: b.roi90?.score ?? 0,
    headline: b.storefront?.headline ?? b.name, outcome: b.storefront?.outcome ?? b.summary,
  }))).replace(/</g, '\\u003c');

  const rejectedHtml = (doc.rejected ?? []).map((r) => `
    <div class="rej-card">
      <strong>${esc(r.name ?? r.id ?? 'Rejected')}</strong>
      <span class="pill warn">${esc(r.license ?? 'Blocked')}</span>
      <p>${esc(r.why ?? r.reason ?? 'Blocked by SISO Licence Gate.')}</p>
    </div>`).join('\n');

  const catButtons = ['all', ...categories].map((c) =>
    `<button class="cat-btn${c === 'all' ? ' active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('');

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SISO Software Store — Verified SISO Blocks</title>
<style>
:root[data-theme="dark"]{
  --bg:#0d1016;--surface:#151b26;--border:#263042;--fg:#eef2f8;--muted:#9aa7bd;
  --accent:#4ea1ff;--good:#34d399;--warn:#f59e0b;--bad:#f87171;
}
:root[data-theme="light"]{
  --bg:#f6f7fb;--surface:#ffffff;--border:#d8dfeb;--fg:#111827;--muted:#4b5563;
  --accent:#1d4ed8;--good:#047857;--warn:#b45309;--bad:#b91c1c;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}
header{
  padding:28px 24px 16px;border-bottom:1px solid var(--border);
  display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;align-items:center;
}
header>*{min-width:0;max-width:100%}
h1{margin:0;font-size:24px;letter-spacing:-0.02em}p.sub{margin:4px 0 0;color:var(--muted)}
.controls{display:flex;gap:10px;align-items:center;flex-wrap:wrap;min-width:0;max-width:100%}
input[type="search"]{
  background:var(--surface);color:var(--fg);border:1px solid var(--border);
  border-radius:8px;padding:8px 12px;min-width:0;width:min(280px,100%);min-height:44px;font:inherit;
}
button{
  cursor:pointer;border:1px solid var(--border);background:var(--surface);
  color:var(--fg);border-radius:8px;padding:8px 14px;font:inherit;
  min-height:44px;min-width:44px;display:inline-flex;align-items:center;justify-content:center;
  max-width:100%;overflow-wrap:anywhere;text-align:center;
}
button.active,button.primary{background:var(--accent);color:#fff;border-color:var(--accent)}
main{max-width:1280px;margin:0 auto;padding:20px 24px;display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px}
main>*{min-width:0;max-width:100%}
.cats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;min-width:0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(270px,100%),1fr));gap:14px;min-width:0}
.card{
  background:var(--surface);border:1px solid var(--border);border-radius:12px;
  padding:16px;display:flex;flex-direction:column;gap:8px;min-width:0;overflow-wrap:anywhere;
}
.card h3{margin:0;font-size:16px}.meta{display:flex;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0}
.pill{padding:2px 8px;border-radius:999px;border:1px solid var(--border);color:var(--muted);max-width:100%;overflow-wrap:anywhere}
.pill.native{color:var(--good);border-color:var(--good)}
.pill.adapter{color:var(--accent);border-color:var(--accent)}
.pill.warn{color:var(--warn);border-color:var(--warn)}
.cart{
  background:var(--surface);border:1px solid var(--border);border-radius:12px;
  padding:16px;position:sticky;top:16px;height:fit-content;min-width:0;max-width:100%;
}
pre{
  background:var(--bg);border:1px solid var(--border);border-radius:8px;
  padding:10px;overflow:auto;font-size:12px;max-height:240px;max-width:100%;overflow-wrap:normal;
}
.rej-wrap{margin-top:28px;border-top:1px solid var(--border);padding-top:18px;min-width:0}
.rej-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(240px,100%),1fr));gap:12px;min-width:0}
.rej-card{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:13px;min-width:0;overflow-wrap:anywhere}
@media(max-width:920px){
  main{grid-template-columns:minmax(0,1fr)}
  .cart{position:static}
}
@media(max-width:640px){
  header,main{padding-left:16px;padding-right:16px}
  .controls{width:100%}
  input[type="search"]{width:100%;flex:1 1 100%;font-size:16px}
  #themeBtn{width:100%}
}
</style>
</head>
<body>
<header>
  <div>
    <h1>SISO Software Store — SISO Blocks</h1>
    <p class="sub">Pick verified native organs &amp; unmodified OSS adapters. Zero forks, integer-cent ledger sync, client-owned sovereignty.</p>
  </div>
  <div class="controls">
    <input id="q" type="search" placeholder="Search CRM, WhatsApp, ledger..." aria-label="Search blocks" />
    <button id="themeBtn" type="button">Toggle Light / Dark</button>
  </div>
</header>
<main>
  <section>
    <div class="cats" id="cats">${catButtons}</div>
    <div class="grid" id="grid"></div>
    <div class="rej-wrap">
      <h2>Refused by SISO Licence Gate (Zero Trap Licences / Zero Forks)</h2>
      <div class="rej-grid">${rejectedHtml}</div>
    </div>
  </section>
  <aside class="cart">
    <h2>Your Business OS Bundle</h2>
    <p class="sub">Selected: <strong id="count">0</strong> block(s) · Mode: <code>twin</code> (flip to <code>live</code> on launch)</p>
    <div id="picked" class="cats"></div>
    <h3>1. Hire Commands</h3>
    <pre id="cmds"># Click "Add to Business OS" on any block</pre>
    <h3>2. App Genome (siso.modules/2)</h3>
    <pre id="json">{ "schema": "siso.modules/2", "modules": [] }</pre>
  </aside>
</main>
<script>
const BLOCKS = ${payload};
let activeCat = 'all';
const cart = new Set(['ledger', 'support-inbox']);
const grid = document.getElementById('grid');
const q = document.getElementById('q');
const cmds = document.getElementById('cmds');
const jsonOut = document.getElementById('json');
const count = document.getElementById('count');
const picked = document.getElementById('picked');
document.getElementById('themeBtn').onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
};
document.getElementById('cats').onclick = (e) => {
  const btn = e.target.closest('button[data-cat]');
  if (!btn) return;
  activeCat = btn.dataset.cat;
  document.querySelectorAll('.cat-btn').forEach((b) => b.classList.toggle('active', b === btn));
  render();
};
q.oninput = render;
function renderCart() {
  const items = BLOCKS.filter((b) => cart.has(b.id));
  count.textContent = String(items.length);
  picked.innerHTML = items.map((b) => '<span class="pill">' + b.id + '</span>').join('');
  cmds.textContent = items.length
    ? items.map((b) => 'siso store hire ' + b.id + ' --mode twin --genome .').join('\\n')
    : '# Select blocks to generate hire commands';
  const doc = {
    schema: 'siso.modules/2',
    modules: items.map((b) => ({
      schema: 'siso.modules/2', id: b.id, block: b.id + '@' + b.version, tier: b.tier, mode: 'twin',
      placement: b.placement, capabilities: b.capabilities,
      touchesMoney: b.touchesMoney, exitDrillCompliant: b.exitDrillCompliant,
    })),
  };
  jsonOut.textContent = JSON.stringify(doc, null, 2);
}
function render() {
  const term = q.value.trim().toLowerCase();
  const list = BLOCKS.filter((b) => (activeCat === 'all' || b.category === activeCat) &&
    (!term || (b.id + ' ' + b.name + ' ' + b.summary + ' ' + b.upstream).toLowerCase().includes(term)));
  grid.innerHTML = '';
  for (const b of list) {
    const el = document.createElement('article');
    el.className = 'card';
    const inCart = cart.has(b.id);
    const meta = '<div class="meta"><span class="pill ' + b.tier + '">' + b.tier + '</span>'
      + '<span class="pill">ROI #' + b.rank + ' (' + b.score + ')</span>'
      + '<span class="pill">' + b.category + '</span></div>';
    el.innerHTML = meta
      + '<h3>' + b.name + '</h3><p style="margin:0;color:var(--muted);font-size:13px">' + b.outcome + '</p>'
      + '<div class="meta"><span class="pill">' + b.upstream + '</span></div>';
    const btn = document.createElement('button');
    btn.className = inCart ? 'primary' : '';
    btn.textContent = inCart ? 'Added (Remove)' : 'Add to Business OS';
    btn.onclick = () => { if (cart.has(b.id)) cart.delete(b.id); else cart.add(b.id); render(); renderCart(); };
    el.appendChild(btn);
    grid.appendChild(el);
  }
}
render(); renderCart();
</script>
</body>
</html>
`;
}

export function loadStorefrontDoc(catalogPath: string): StorefrontDoc {
  const catalog = loadCatalog(catalogPath);
  const raw = parseJson(readFileSync(catalogPath, 'utf8'));
  const rejected: RejectedItem[] = [];
  if (isRecord(raw) && Array.isArray(raw['rejected'])) {
    for (const item of raw['rejected']) {
      if (!isRecord(item)) continue;
      rejected.push({
        ...(typeof item['id'] === 'string' ? { id: item['id'] } : {}),
        ...(typeof item['name'] === 'string' ? { name: item['name'] } : {}),
        ...(typeof item['upstream'] === 'string' ? { upstream: item['upstream'] } : {}),
        ...(typeof item['license'] === 'string' ? { license: item['license'] } : {}),
        ...(typeof item['why'] === 'string' ? { why: item['why'] } : {}),
        ...(typeof item['reason'] === 'string' ? { reason: item['reason'] } : {}),
      });
    }
  }
  return { blocks: catalog.blocks, rejected };
}

if (import.meta.main) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const catalogPath = resolveCatalogPath(repoRoot, process.argv[2]);
  if (!catalogPath) {
    process.stderr.write('storefront: catalog not found\n');
    process.exitCode = 2;
  } else {
    const outPath = resolve(process.argv[3] ?? join(repoRoot, '.out', 'storefront.html'));
    mkdirSync(dirname(outPath), { recursive: true });
    const doc = loadStorefrontDoc(catalogPath);
    const html = renderStorefrontHtml(doc);
    writeFileSync(outPath, html);
    process.stdout.write(`storefront: rendered ${doc.blocks.length} blocks -> ${outPath} (${Buffer.byteLength(html)} bytes)\n`);
  }
}
