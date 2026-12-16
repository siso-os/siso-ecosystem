// A self-contained dark-mode HTML report: a 7-axis radar of the layer scores, one bar per signal grouped by layer,
// the active ceilings and the top fixes. No scripts, fonts or network: one file that opens anywhere.
import type { CapResult, FixItem, GradeReport, Hit, LayerResult, SignalResult } from './types.ts';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function color(score: number): string {
  return score >= 0.9 ? '#3fb950' : score >= 0.7 ? '#d29922' : score >= 0.5 ? '#db6d28' : '#f85149';
}

function point(i: number, n: number, r: number, c: number): string {
  const a = (Math.PI * 2 * i) / n - Math.PI / 2;
  return `${(c + r * Math.cos(a)).toFixed(1)},${(c + r * Math.sin(a)).toFixed(1)}`;
}

function radar(layers: readonly LayerResult[]): string {
  const c = 170;
  const R = 120;
  const n = layers.length;
  const rings = [0.25, 0.5, 0.75, 1].map((k) => `<polygon points="${layers.map((_, i) => point(i, n, R * k, c)).join(' ')}" class="ring"/>`).join('');
  const axes = layers.map((l, i) => `<line x1="${c}" y1="${c}" x2="${point(i, n, R, c).split(',')[0] ?? ''}" y2="${point(i, n, R,
    c).split(',')[1] ?? ''}" class="ring"/><text x="${point(i, n, R + 26, c).split(',')[0] ?? ''}" y="${point(i, n, R + 26,
      c).split(',')[1] ?? ''}" class="ax">L${l.layer} ${l.score.toFixed(0)}</text>`).join('');
  const shape = `<polygon points="${layers.map((l, i) => point(i, n, (R * l.score) / 100, c)).join(' ')}" class="shape"/>`;
  return `<svg viewBox="0 0 340 340" width="340" height="340" role="img" aria-label="layer radar">${rings}${axes}${shape}</svg>`;
}

function signalRow(s: SignalResult): string {
  const w = s.applicable ? Math.round(s.score * 100) : 0;
  const label = s.applicable ? (s.score * 100).toFixed(0) : 'n/a';
  const where = s.hits.slice(0, 3).map((h) => esc(h.line > 0 ? `${h.file}:${h.line}` : h.file)).join(', ');
  const bar = `<span class="bar"><i style="width:${w}%;background:${color(s.score)}"></i></span>`;
  const detail = `<div class="d">${esc(s.value)}${where === '' ? '' : ` — ${where}`}</div>`;
  return `<div class="sig${s.applicable ? '' : ' na'}"><span class="id">${s.id}</span>`
    + `<span class="t" title="${esc(s.target)}">${esc(s.title)}</span>${bar}<span class="v">${label}</span>${detail}</div>`;
}

const CSS = `body{background:#0d1117;color:#c9d1d9;font:14px/1.45 ui-sans-serif,system-ui,sans-serif;margin:0;padding:24px 32px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;color:#e6edf3}.big{font-size:44px;font-weight:700}
.grade{display:inline-block;margin-left:14px;padding:2px 12px;border-radius:8px;background:#21262d;font-size:28px;font-weight:700}
.top{display:flex;gap:40px;align-items:center;flex-wrap:wrap}.ring{fill:none;stroke:#30363d}.shape{fill:#388bfd55;stroke:#58a6ff;stroke-width:2}
.ax{fill:#8b949e;font-size:11px;text-anchor:middle;dominant-baseline:middle}
.lay{display:grid;grid-template-columns:repeat(auto-fill,minmax(520px,1fr));gap:18px}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:12px 14px}
.sig{display:grid;grid-template-columns:52px 1fr 140px 36px;gap:8px;align-items:center;padding:3px 0}
.sig .d{grid-column:2/5;color:#8b949e;font-size:12px;margin-top:-2px}.na{opacity:.45}.id{color:#8b949e;font-family:ui-monospace,monospace;font-size:12px}
.bar{background:#21262d;border-radius:4px;height:9px;overflow:hidden}.bar i{display:block;height:100%}.v{text-align:right;font-variant-numeric:tabular-nums}
table{border-collapse:collapse;width:100%}td{padding:5px 8px;border-top:1px solid #30363d;vertical-align:top}.cap{color:#f85149}.muted{color:#8b949e}`;

function hitList(hits: readonly Hit[], n: number): string {
  return esc(hits.slice(0, n).map((h) => `${h.file}:${h.line}`).join(', '));
}

function layerCard(r: GradeReport, l: LayerResult): string {
  const head = `L${l.layer} · ${esc(l.name)} <span class="muted">${l.score.toFixed(2)} (${l.applicable}/${l.total} applicable)</span>`;
  return `<div class="card"><h2>${head}</h2>${r.signals.filter((s) => s.layer === l.layer).map(signalRow).join('')}</div>`;
}

function capRow(c: CapResult): string {
  return `<tr><td class="cap">${c.ceiling}</td><td>${esc(c.id)}: ${esc(c.reason)}<div class="muted">${c.count} found: ${hitList(c.hits, 5)}</div></td></tr>`;
}

function fixRow(x: FixItem, i: number): string {
  const where = x.hits.length > 0 ? ` — ${hitList(x.hits, 3)}` : '';
  return `<tr><td>${i + 1}</td><td>+${x.gain.toFixed(2)}</td><td><b>${esc(x.id)}</b> ${esc(x.title)}`
    + `<div class="muted">${esc(x.fix)}${where}</div></td></tr>`;
}

export function renderHtml(r: GradeReport): string {
  const layerCards = r.layers.map((l) => layerCard(r, l)).join('');
  const caps = r.caps.length === 0 ? '<p class="muted">No hard ceiling is active.</p>' : `<table>${r.caps.map(capRow).join('')}</table>`;
  const fixes = `<table>${r.topFixes.map(fixRow).join('')}</table>`;
  const counts = `${r.counts['applicable'] ?? 0}/${r.counts['signals'] ?? 0} signals applicable · ${r.counts['tsFiles'] ?? 0} TS files`
    + ` · ${r.counts['prodLoc'] ?? 0} prod LOC`;
  const head = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Grade-100 · ${esc(r.repo)}</title><style>${CSS}</style></head><body>`;
  return `${head}
<h1>Grade-100 · ${esc(r.repo)}</h1><div class="top"><div><span class="big">${r.overall.toFixed(2)}</span><span class="grade">${esc(r.grade)}</span>
<div class="muted">raw ${r.raw.toFixed(2)} · ${counts}</div></div>${radar(r.layers)}</div>
<h2>Hard ceilings</h2>${caps}<h2>Top 10 fixes</h2>${fixes}<h2>All 100 signals</h2><div class="lay">${layerCards}</div></body></html>
`;
}
