// index.html: standalone (no JS, no network, no deps). Architecture SVG from the same graph as ARCHITECTURE.mmd, then
// the five live cockpit sections. Every value is HTML-escaped; every missing input says "not provided".
import { textOf } from '../../../contract/contract.api.ts';
import { isMissing, type Missing } from './cockpit.ts';
import { mermaid, unitsOf, type Model } from './model.ts';

const h = (s: unknown): string => textOf(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dash = (v: unknown): string => textOf(v, '—') || '—';
interface Raw { html: string }
type Cell = string | number | null | Raw;
const raw = (html: string): Raw => ({ html });
const isRaw = (c: Cell): c is Raw => typeof c === 'object' && c !== null;
const tbl = (head: string[], rows: Cell[][]): string => {
  const ths = head.map((x) => `<th>${h(x)}</th>`).join('');
  const trs = rows.map((r) => `<tr>${r.map((c) => `<td>${isRaw(c) ? c.html : h(dash(c))}</td>`).join('')}</tr>`).join('');
  return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
};
const pill = (text: string, cls: 'ok' | 'bad' | 'warn' | 'na'): Raw => raw(`<span class="pill ${cls}">${h(text)}</span>`);
const none = (m: Missing, what: string): string => `<p class="muted"><code>${h(m.missing)}</code> not provided: ${h(what)}.</p>`;
const section = (id: string, title: string, body: string): string => `<section id="${id}"><h2>${h(title)}</h2>${body}</section>`;

function svg(m: Model): string {
  const units = unitsOf(m);
  const cols = [...m.scan.layers.order, '-'].filter((c) => units.some((u) => (c === '-' ? !u.layer : u.layer === c)));
  const W = 160; const H = 30; const GX = 40; const GY = 22; const X0 = 30; const Y0 = 44;
  const rowOf = new Map(m.scan.modules.map((x, i) => [x.id, i]));
  const pos = new Map(units.map((u) => [
    u.key,
    { x: X0 + Math.max(0, cols.indexOf(u.layer ?? '-')) * (W + GX), y: Y0 + (rowOf.get(u.module) ?? 0) * (H + GY) },
  ]));
  const width = X0 * 2 + Math.max(1, cols.length) * (W + GX) - GX;
  const height = Y0 + Math.max(1, m.scan.modules.length) * (H + GY);
  const mkMarker = (id: string, fill: string): string =>
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">` +
    `<path d="M0 0L10 5L0 10z" fill="${fill}"/></marker>`;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ` +
      `width="${width}" height="${height}" role="img" aria-label="Architecture dependency graph">`,
    `<defs>${mkMarker('a', '#6e7681')}${mkMarker('b', '#f85149')}</defs>`,
  ];
  for (const [i, c] of cols.entries()) {
    const label = h(c === '-' ? 'no layer' : c);
    out.push(`<text x="${X0 + i * (W + GX) + W / 2}" y="24" text-anchor="middle" class="col">${label}</text>`);
  }
  for (const e of m.graph.unitEdges) {
    const a = pos.get(e.from); const b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + W; const y1 = a.y + H / 2; const x2 = b.x; const y2 = b.y + H / 2;
    const dx = Math.max(40, Math.abs(x2 - x1) / 2);
    const title = `${h(e.from)} → ${h(e.to)} (${e.count} import${e.count === 1 ? '' : 's'}${e.bad ? ', VIOLATION' : ''})`;
    const stroke = e.bad ? '#f85149' : '#6e7681';
    const dashAttr = e.bad ? ' stroke-dasharray="5 3"' : '';
    out.push(
      `<path d="M${x1} ${y1}C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}" fill="none" stroke="${stroke}" ` +
      `stroke-width="${e.bad ? 2 : 1.2}"${dashAttr} marker-end="url(#${e.bad ? 'b' : 'a'})"><title>${title}</title></path>`,
    );
  }
  for (const u of units) {
    const p = pos.get(u.key);
    if (!p) continue;
    const label = h(u.module.length > 25 ? `…${u.module.slice(-24)}` : u.module);
    out.push(
      `<g><rect x="${p.x}" y="${p.y}" width="${W}" height="${H}" rx="5" class="node"/>` +
      `<text x="${p.x + 8}" y="${p.y + 19}" class="nodet">${label}</text>` +
      `<title>${h(u.key)} · ${u.files} file(s)</title></g>`,
    );
  }
  out.push('</svg>');
  return out.join('');
}

const CSS = [
  ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0d1117;color:#e6edf3;font:14px/1.5 ui-sans-serif,system-ui,sans-serif}',
  'header{padding:28px 32px;border-bottom:1px solid #21262d;display:flex;gap:24px;align-items:center;flex-wrap:wrap}h1{margin:0;font-size:22px}',
  'nav{padding:10px 32px;border-bottom:1px solid #21262d;display:flex;gap:16px;flex-wrap:wrap}nav a{color:#9ecbff;text-decoration:none}',
  'h2{font-size:16px;margin:0 0 12px;color:#9ecbff}main{padding:24px 32px;display:grid;gap:20px}' +
    'section{background:#161b22;border:1px solid #21262d;border-radius:10px;padding:18px 20px;overflow:auto}',
  '.muted{color:#8b949e}table{border-collapse:collapse;width:100%;font-size:13px}' +
    'th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #21262d;vertical-align:top}th{color:#8b949e;font-weight:600;white-space:nowrap}',
  '.pill{padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}' +
    '.ok{background:#12361f;color:#56d364}.bad{background:#4b1b1b;color:#ff7b72}.warn{background:#4a3a0c;color:#e3b341}.na{background:#21262d;color:#8b949e}',
  '.bar{display:inline-block;height:8px;background:#21262d;border-radius:4px;width:90px;vertical-align:middle}' +
    '.bar>i{display:block;height:8px;background:#56d364;border-radius:4px}',
  '.node{fill:#1c2430;stroke:#30415a}.nodet{fill:#e6edf3;font-size:11px}.col{fill:#8b949e;font-size:12px;font-weight:600}' +
    'pre{background:#0d1117;padding:12px;border-radius:8px;overflow:auto;font-size:12px}code{font-family:ui-monospace,monospace}',
].join('\n');

const statusPill = (s: string): Raw => pill(s, s === 'ADOPT' ? 'ok' : s === 'REJECT' ? 'bad' : s === 'CANDIDATE' ? 'warn' : 'na');

function maturity(m: Model): string {
  const v = m.cockpit.maturity;
  if (isMissing(v)) return section('sec-maturity', '1 · 14-Dimension Maturity & Checklist', none(v, 'the stack selector'));
  const avg = `${dash(v.averagePct)}${v.averagePct === null ? '' : '%'}`;
  const head =
    `<p class="muted">${h(v.formula)}. Average over scored dimensions: <b>${avg}</b>. ` +
    'A dimension with nothing adopted scores 0, not "n/a".</p>';
  const rows: Cell[][] = v.dims.map((d) => [
    d.id, d.name, raw((d.maturityPct === null ? '—' : `<span class="bar"><i style="width:${d.maturityPct}%"></i></span> ${d.maturityPct}%`)),
    `${d.counts['ADOPT'] ?? 0} / ${d.counts['CANDIDATE'] ?? 0} / ${d.counts['RADAR'] ?? 0} / ${d.counts['REJECT'] ?? 0}`,
    raw(d.checks.map((c) => `<span title="${h(c.label)}: ${h(c.detail)}">${pill(c.ok ? '✓' : '✗', c.ok ? 'ok' : 'bad').html}</span>`).join(' ')),
    raw(d.choices.map((c) => `${statusPill(c.status).html} ${h(c.pick)}`).join('<br>')),
  ]);
  const cols = [
    'ID', 'Dimension', 'Maturity', 'ADOPT / CANDIDATE / RADAR / REJECT',
    'Checklist (hover): adopted · graded · falsifiers · reject evidence', 'Choices',
  ];
  return section('sec-maturity', '1 · 14-Dimension Maturity & Checklist', `${head}${tbl(cols, rows)}`);
}

function benchmarks(m: Model): string {
  const v = m.cockpit.benchmarks;
  if (isMissing(v)) return section('sec-benchmarks', '2 · Physical-Floor Measured Benchmarks', none(v, 'the radar'));
  const floors = tbl(
    ['Bottleneck', 'Physical floor', 'Floor ms', 'Measured ms', 'ratio = measured / floor', 'Receipt'],
    v.floors.map((f) => [f.bottleneck, f.physicalFloor, f.floorMs, f.measuredMs, f.ratio === null ? '—' : `${f.ratio}x`, f.receipt]),
  );
  const receipts = tbl(
    ['Receipt', 'Claim', 'Grade', 'Multiplier (x on metric)', 'Machine', 'n', 'Verdict'],
    v.receipts.map((r) => [r.id, r.claim, pill(r.grade, r.grade === 'MEASURED' ? 'ok' : 'warn'), r.multiplier || '—', r.machine, r.n, r.verdict]),
  );
  const c = v.candidates;
  const statusSummary = Object.entries(c.byStatus).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${n} ${k}`).join(', ');
  const intro =
    `<p class="muted">Promotion rule: ${h(v.rule)}. ${c.total} candidates (${statusSummary}); ` +
    `${c.unbenchmarked.length} have no receipt yet: ${h(c.unbenchmarked.join(', ') || 'none')}.</p>`;
  return section('sec-benchmarks', '2 · Physical-Floor Measured Benchmarks', `${intro}${floors}<h3 class="muted">Receipts</h3>${receipts}`);
}

function assumptions(m: Model): string {
  const v = m.cockpit.assumptions;
  if (isMissing(v)) return section('sec-assumptions', '3 · Assumption Battleground', none(v, 'the assumption register'));
  const cls = (s: string): 'ok' | 'bad' | 'warn' | 'na' => (s === 'SURVIVED' ? 'ok' : s === 'FALSIFIED' ? 'bad' : s === 'CONTESTED' ? 'warn' : 'na');
  const statusCounts = Object.entries(v.byStatus).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${n} ${h(k)}`).join(' · ');
  const intro = `<p class="muted">${statusCounts}. An expired row (reviewBy before ${h(v.today)}) is UNMEASURED until re-run.</p>`;
  const table = tbl(
    ['ID', 'Claim', 'Status', 'Grade', 'Review by', 'Measured now', 'Next'],
    v.rows.map((r) => [r.id, r.claim, pill(r.expired ? 'EXPIRED' : r.status, r.expired ? 'bad' : cls(r.status)), r.grade, r.reviewBy, r.measured, r.next]),
  );
  return section('sec-assumptions', '3 · Assumption Battleground', `${intro}${table}`);
}

function god(m: Model): string {
  const v = m.cockpit.god;
  if (isMissing(v)) return section('sec-god-questions', '4 · God Questions Observatory', none(v, 'the registry'));
  const rows: Cell[][] = v.questions.map((q) => [
    q.id, q.title, q.state, q.falsifiers.length,
    q.reviewDueAt ? (q.overdue ? pill(`${q.reviewDueAt} OVERDUE`, 'bad') : q.reviewDueAt) : pill('no date', 'warn'),
    q.file,
  ]);
  const errs = v.errors.length ? ` Errors: ${h(v.errors.join('; '))}.` : '';
  const skip = v.skipped.length ? ` Skipped (no GQ id): ${h(v.skipped.join(', '))}.` : '';
  const intro = `<p class="muted">${v.questions.length} questions in <code>GOD-QUESTIONS/registry/</code>, the only registry. ` +
    `Doctrine: ${v.doctrine ? 'present' : 'missing'}.${errs}${skip}</p>`;
  return section('sec-god-questions', '4 · God Questions Observatory', `${intro}${tbl(['ID', 'Title', 'State', 'Falsifiers', 'Review due', 'Source'], rows)}`);
}

function features(m: Model): string {
  const v = m.cockpit.features;
  if (isMissing(v)) return section('sec-features', '5 · Feature & Receipt Matrix', none(v, 'the feature map'));
  const rows: Cell[][] = v.rows.map((r) => [
    r.feature.id, r.feature.kind, r.feature.title,
    pill(r.state, r.state === 'proven' ? 'ok' : r.state === 'stale' ? 'warn' : 'bad'),
    r.receipt ? `${r.receipt.runs.length} run(s) · ${r.receipt.planted.killed.length}/${r.receipt.planted.mutants.length} planted killed` : '—',
    r.receipt ? `${r.receipt.inputs.files} files · ${r.receipt.inputs.sha256.slice(0, 12)}` : '—',
    r.why ?? '',
  ]);
  const orphans = v.orphanReceipts.length ? ` Orphan receipts: ${h(v.orphanReceipts.join(', '))}.` : '';
  const intro = `<p class="muted"><b>${v.proven}/${v.rows.length}</b> proven. One receipt file per feature in <code>.siso/receipts/features/</code>, ` +
    `never committed; "proven" is derived from the receipt, never written into the feature map.${orphans}</p>`;
  const table = tbl(['Feature', 'Kind', 'Title', 'State', 'Runs', 'Inputs', 'Why not proven'], rows);
  return section('sec-features', '5 · Feature & Receipt Matrix', `${intro}${table}`);
}

export function renderHtml(m: Model): string {
  const wall = m.walls === 0 ? pill('walls clean', 'ok') : pill(`${m.walls} wall violation(s)`, 'bad');
  const s: string[] = [];
  s.push(
    `<section id="sec-architecture"><h2>Live architecture (from imports and layers.json)</h2>${svg(m)}` +
    `<p class="muted">Layers from <code>${h(m.scan.layers.source ?? 'built-in default')}</code>. Dashed red edges are cycles or layer inversions.</p>` +
    `<details><summary>Mermaid source (ARCHITECTURE.mmd)</summary><pre>${h(mermaid(m))}</pre></details></section>`,
  );
  const walls: Cell[][] = [
    ...m.graph.cycles.map((c): Cell[] => [
      c.kind === 'module-cycle' ? 'circular dependency (modules)' : 'circular dependency (files)',
      c.path.join(' → '),
      '',
    ]),
    ...m.graph.inversions.map((v): Cell[] => ['layer inversion', `${v.file}:${v.line}`, `${v.reason} → ${v.to}`]),
  ];
  s.push(section('sec-walls', 'Architecture walls', walls.length ? tbl(['Violation', 'Where', 'Detail'], walls) : '<p>None found.</p>'));
  const modRows: Cell[][] = m.rows.map((r) => [
    r.module, r.layer ?? '—', r.files, r.testFiles, r.loc, r.publicExports ?? '0 (no entry)', r.endpoints,
    r.walls ? pill(String(r.walls), 'bad') : pill('0', 'ok'), r.bigFiles,
  ]);
  const modCols = ['Module', 'Layer', 'Files', 'Tests', 'LOC', 'Public exports', 'Endpoints', 'Walls', 'Files > 300 LOC'];
  s.push(section('sec-modules', 'Module truth table', `${tbl(modCols, modRows)}<p class="muted">— means no data, not zero.</p>`));
  s.push(maturity(m), benchmarks(m), assumptions(m), god(m), features(m));
  const nav = [
    ['sec-architecture', 'Architecture'], ['sec-walls', 'Walls'], ['sec-modules', 'Modules'], ['sec-maturity', 'Maturity'],
    ['sec-benchmarks', 'Benchmarks'], ['sec-assumptions', 'Assumptions'], ['sec-god-questions', 'God Questions'], ['sec-features', 'Features'],
  ];
  const head = '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>SISO Labs · Living Architecture</title><style>${CSS}</style></head>`;
  const subtitle = `Built on demand by ${h(m.generator)} from the tree. Never committed, never hand-edited. Reference date ${h(m.today)}.`;
  return `<!doctype html>
<html lang="en">${head}
<body><header><div><h1>SISO Labs · Living Architecture</h1><div class="muted">${subtitle}</div></div>${wall.html}
<span class="muted">${m.scan.modules.length} modules · ${m.scan.files.length} files · ${m.scan.edges.length} imports</span></header>
<nav>${nav.map(([id, t]) => `<a href="#${id}">${h(t)}</a>`).join('')}</nav>
<main>${s.join('\n')}</main></body></html>
`;
}
