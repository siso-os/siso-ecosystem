// src/prompt-os-hub-assets.ts — Inline CSS and client-side mashup script for the self-contained Prompts OS Hub.

export const STANDALONE_THEME_CSS = `
:root {
  --background: #0d1016; --foreground: #edf1f7; --muted: #171c26; --muted-foreground: #96a0b5;
  --card: #131822; --card-foreground: #edf1f7; --secondary: #1c2331; --secondary-foreground: #dbe3f0;
  --border: #263042; --primary: #f59e0b; --primary-foreground: #111318; --accent: #38bdf8;
  --success: #22c55e; --warning: #f59e0b; --destructive: #ef4444; --code-background: #0b0e14;
  --radius: 10px;
  --font-sans: "Bricolage Grotesque", "Satoshi", "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", "Fira Code", ui-monospace, monospace;
}
html, body { background: var(--background); color: var(--foreground); padding: 20px; }`

export const HUB_BASE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: var(--font-sans, sans-serif); color: var(--foreground); line-height: 1.45; font-size: 13.5px; }
.wrap { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 600px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.stat { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 11px 13px; display: flex; flex-direction: column; \
gap: 2px; }
.stat-k { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted-foreground); }
.stat-v { font-size: 20px; font-weight: 700; font-family: var(--font-mono, monospace); color: var(--foreground); }
.stat-sub { font-size: 11px; color: var(--muted-foreground); }
.tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
.tab { border: 1px solid var(--border); background: var(--secondary); color: var(--secondary-foreground); border-radius: 7px; padding: 6px 12px; font-size: \
12px; font-weight: 600; cursor: pointer; font-family: inherit; }
.tab.active { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); }
.hidden { display: none !important; }
.panel { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; display: flex; flex-direction: column; gap: \
10px; }
.panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.panel-title { font-size: 14px; font-weight: 700; margin: 0; letter-spacing: -0.01em; }
.muted { color: var(--muted-foreground); font-size: 12px; }
.pills { display: flex; flex-wrap: wrap; gap: 5px; }
.pill { border: 1px solid var(--border); background: var(--secondary); color: var(--secondary-foreground); border-radius: 999px; padding: 3px 9px; \
font-size: 11.5px; cursor: pointer; font-family: inherit; }
.pill:hover { border-color: var(--primary); }
.pill.active { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); font-weight: 600; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
.card { background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius); padding: 9px 10px; display: flex; flex-direction: column; \
gap: 5px; cursor: pointer; }
.card:hover { border-color: var(--accent); }
.card.selected { border-color: var(--primary); box-shadow: 0 0 0 1px var(--primary); }
.card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.card-title { font-weight: 650; font-size: 13px; color: var(--foreground); }
.badge { display: inline-block; font-family: var(--font-mono, monospace); font-size: 10.5px; padding: 2px 6px; border-radius: 5px; border: 1px solid \
var(--border); background: var(--card); color: var(--muted-foreground); white-space: nowrap; }
.badge.theo { border-color: var(--primary); color: var(--primary); }
.badge.proven { border-color: var(--success); color: var(--success); }
.badge.measured { border-color: var(--accent); color: var(--accent); }
.brick-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.btag { font-family: var(--font-mono, monospace); font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--card); color: \
var(--muted-foreground); border: 1px solid var(--border); }
.composer-inputs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
@media (max-width: 600px) { .composer-inputs { grid-template-columns: 1fr; } }
.field { display: flex; flex-direction: column; gap: 4px; }
.field label { font-size: 11px; color: var(--muted-foreground); font-weight: 600; }
.field input { background: var(--code-background); border: 1px solid var(--border); color: var(--foreground); border-radius: 6px; padding: 7px 9px; \
font-size: 12px; font-family: var(--font-mono, monospace); width: 100%; }
.slots { display: flex; flex-direction: column; gap: 8px; }
.slot-row { display: flex; flex-direction: column; gap: 4px; }
.slot-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted-foreground); font-weight: 700; }
.out-box { background: var(--code-background); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; font-family: var(--font-mono, \
monospace); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow: auto; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.btn { background: var(--primary); color: var(--primary-foreground); border: none; border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: 650; \
cursor: pointer; font-family: inherit; }
.btn.ghost { background: var(--secondary); color: var(--secondary-foreground); border: 1px solid var(--border); }
.meter { font-family: var(--font-mono, monospace); font-size: 11px; color: var(--muted-foreground); }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted-foreground); }
td.mono { font-family: var(--font-mono, monospace); font-size: 11.5px; }
.cov-bar { height: 8px; border-radius: 999px; background: var(--secondary); border: 1px solid var(--border); overflow: hidden; }
.cov-fill { height: 100%; background: linear-gradient(90deg, var(--primary), var(--success)); }
.split-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
@media (max-width: 640px) { .split-2 { grid-template-columns: 1fr; } }
.subcard { background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius); padding: 9px 10px; display: flex; flex-direction: \
column; gap: 6px; }`

export const HUB_CLIENT_SCRIPT = `
const ROLES = [
  ['objective', 'Objective'], ['evidence', 'Evidence First'], ['topology', 'Execution Topology'],
  ['gate', 'Verification & Falsifier Gate'], ['contract', 'Output & Autonomy Contract'],
];
const BT = String.fromCharCode(96);
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const brickMap = new Map(DATA.bricks.map(b => [b.id, b]));
const missionMap = new Map(DATA.missions.map(m => [m.id, m]));
const lbMap = new Map(DATA.leaderboard.map(r => [r.id, r]));
let activeDomain = 'all', selectedMissions = new Set(['theo-10wh-runtime-perf']), extraBricks = new Set(), droppedBricks = new Set();

function effectiveBrickIds() {
  const ordered = [];
  const push = id => { if (!droppedBricks.has(id) && brickMap.has(id) && !ordered.includes(id)) ordered.push(id); };
  for (const mid of selectedMissions) { const m = missionMap.get(mid); if (m) m.bricks.forEach(push); }
  for (const bid of extraBricks) push(bid);
  const kept = [];
  for (const bid of ordered) {
    const b = brickMap.get(bid);
    for (let i = kept.length - 1; i >= 0; i--) {
      const prev = brickMap.get(kept[i]);
      if ((b.conflictsWith || []).includes(prev.id) || (prev.conflictsWith || []).includes(bid)) kept.splice(i, 1);
    }
    kept.push(bid);
  }
  return kept;
}
function renderDomainPills() {
  const el = document.getElementById('domain-pills'); el.innerHTML = '';
  for (const d of ['all', ...DATA.domains]) {
    const btn = document.createElement('button'); btn.type = 'button';
    btn.className = 'pill' + (activeDomain === d ? ' active' : ''); btn.textContent = d;
    btn.onclick = () => { activeDomain = d; renderDomainPills(); renderMissions(); }; el.appendChild(btn);
  }
}
function renderMissions() {
  const el = document.getElementById('mission-grid'); el.innerHTML = '';
  const list = DATA.missions.filter(m => activeDomain === 'all' || m.domains.includes(activeDomain) || m.domain === activeDomain);
  for (const m of list) {
    const card = document.createElement('div'), lb = lbMap.get(m.id);
    card.className = 'card' + (selectedMissions.has(m.id) ? ' selected' : '');
    card.onclick = () => { selectedMissions.has(m.id) ? selectedMissions.delete(m.id) : selectedMissions.add(m.id); renderMissions(); renderBrickSlots(); \
renderComposed(); };
    const srcCls = m.source.startsWith('theo') ? 'badge theo' : 'badge';
    const stCls = lb && lb.status !== 'untested' ? 'badge ' + lb.status : 'badge';
    card.innerHTML = '<div class="card-top"><div class="card-title">' + m.title + '</div><div style="display:flex;gap:4px"><span class="' + srcCls + '">' + \
(m.source.startsWith('theo') ? 'theo' : m.source) + '</span><span class="' + stCls + '">' + (lb ? lb.status : 'untested') + '</span></div></div><div \
class="muted">' + m.summary + '</div><div class="brick-tags">' + m.bricks.map(b => '<span class="btag">' + b + '</span>').join('') + '</div>';
    el.appendChild(card);
  }
}
function renderBrickSlots() {
  const el = document.getElementById('brick-slots'), active = new Set(effectiveBrickIds()); el.innerHTML = '';
  for (const [role, label] of ROLES) {
    const row = document.createElement('div'); row.className = 'slot-row';
    const lbl = document.createElement('div'); lbl.className = 'slot-label'; lbl.textContent = label;
    const pills = document.createElement('div'); pills.className = 'pills';
    for (const b of DATA.bricks.filter(x => x.role === role)) {
      const btn = document.createElement('button'), isOn = active.has(b.id);
      btn.type = 'button'; btn.className = 'pill' + (isOn ? ' active' : ''); btn.textContent = b.title; btn.title = b.id + ': ' + b.summary;
      btn.onclick = () => { if (isOn) { extraBricks.delete(b.id); droppedBricks.add(b.id); } else { droppedBricks.delete(b.id); extraBricks.add(b.id); } \
renderBrickSlots(); renderComposed(); };
      pills.appendChild(btn);
    }
    row.appendChild(lbl); row.appendChild(pills); el.appendChild(row);
  }
}
function renderComposed() {
  const repo = document.getElementById('in-repo').value.trim(), goal = document.getElementById('in-goal').value.trim();
  const walls = document.getElementById('in-walls').value.split(',').map(s => s.trim()).filter(Boolean);
  const mids = [...selectedMissions], ms = mids.map(id => missionMap.get(id)).filter(Boolean);
  const bids = effectiveBrickIds(), bs = bids.map(id => brickMap.get(id)).filter(Boolean);
  const label = ms.map(m => m.prLabel).join(' + ');
  const title = goal ? (ms.length ? ms.map(m => m.title).join(' + ') + ' — ' + goal : goal) : (ms.length ? ms.map(m => m.title).join(' + ') : 'Custom \
Super-Task');
  const out = ['# Super-Task Brief: ' + title], meta = [];
  if (repo) meta.push('Repo: ' + BT + repo + BT);
  meta.push('Effort: ' + BT + 'medium' + BT);
  if (label) meta.push('PR Label: ' + BT + label + BT);
  out.push(meta.join(' · '));
  if (goal) out.push('', '**Mission Goal:** ' + goal);
  if (walls.length) { out.push('', '## Hard Walls'); walls.forEach(w => out.push('- ' + w)); }
  for (const [role, lbl] of ROLES) {
    const grp = bs.filter(b => b.role === role); if (!grp.length) continue;
    out.push('', '## ' + lbl); grp.forEach(b => out.push('- **' + b.title + '** (' + BT + b.id + BT + '): ' + b.instruction));
  }
  const pb = [...new Set(ms.flatMap(m => m.playbook))];
  if (pb.length) { out.push('', '## Domain Playbook'); pb.forEach(p => out.push('- ' + p)); }
  const text = out.join('\\n');
  document.getElementById('composed-out').textContent = text;
  document.getElementById('budget-meter').textContent = text.length + ' / 3600 chars · ~' + Math.ceil(text.length / 4) + ' tok';
  const cli = ['siso-prompt compose'];
  if (mids.length) cli.push('--mission ' + mids.join(','));
  if (extraBricks.size) cli.push('--bricks ' + [...extraBricks].join(','));
  if (droppedBricks.size) cli.push('--drop ' + [...droppedBricks].join(','));
  if (repo) cli.push('--repo ' + repo);
  if (goal) cli.push('--goal "' + goal.replaceAll('"', '\\\\"') + '"');
  document.getElementById('in-cli').value = cli.join(' ');
  document.getElementById('sel-summary').textContent = mids.length + ' mission(s) · ' + bids.length + ' bricks armed';
  document.getElementById('tab-composer').textContent = '3. Live Mashup Composer (' + bids.length + ' bricks)';
}
function renderUsage() {
  const u = DATA.usage; if (!u) return;
  const rEl = document.getElementById('usage-repos'); rEl.innerHTML = '';
  const ch = [['CLI', u.byChannel.cli], ['MCP', u.byChannel.mcp], ...u.byRepo.slice(0, 5).map(r => [r.repo, r.count])];
  ch.forEach(([k, v]) => { const s = document.createElement('span'); s.className = 'badge'; s.textContent = k + ': ' + v; rEl.appendChild(s); });
  const bEl = document.getElementById('usage-bricks'); bEl.innerHTML = '';
  const bricks = u.byBrick.slice(0, 6);
  if (!bricks.length) bEl.innerHTML = '<span class="muted">No compose invocations logged yet.</span>';
  else bricks.forEach(b => { const s = document.createElement('span'); s.className = 'btag'; s.textContent = b.id + ' ×' + b.count; bEl.appendChild(s); });
  const hEl = document.getElementById('usage-history');
  hEl.textContent = u.history ? 'History scan: ' + u.history.transcriptMatches + ' / ' + u.history.filesScanned + ' transcripts matched (prompts-os=' + \
u.history.bySignal.promptsOs + ', siso-prompt=' + u.history.bySignal.sisoPrompt + ', spell_exec=' + u.history.bySignal.spellExecCompose + ')' : '';
  const body = document.getElementById('usage-body'); body.innerHTML = '';
  for (const m of u.missions) {
    const tr = document.createElement('tr');
    const st = m.status !== 'untested' ? m.status : (m.spawned ? 'measured' : '');
    const invTxt = m.invocations ? (m.invocations + ' (' + m.cliInvocations + 'c/' + m.mcpInvocations + 'm)') : '0';
    const runTxt = m.runs ? (m.runs + ' · ' + Math.round(m.winRate * 100) + '%') : '—';
    tr.innerHTML = '<td><strong>' + esc(m.title) + '</strong><div class="muted">' + esc(m.id) + '</div></td><td><span class="badge ' + st + '">' + \
esc(m.status) + '</span></td><td class="mono">' + invTxt + '</td><td class="mono">' + m.historyMentions + '</td><td class="mono">' + runTxt + '</td><td \
class="mono">' + m.prsMerged + '</td><td class="mono">' + esc(m.latestDelta || '—') + '</td>';
    body.appendChild(tr);
  }
}
function renderLeaderboard() {
  const el = document.getElementById('lb-body'); el.innerHTML = '';
  for (const r of DATA.leaderboard.slice(0, 16)) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><strong>' + r.title + '</strong><div class="muted">' + r.id + '</div></td><td><span class="badge ' + (r.status !== 'untested' ? \
r.status : '') + '">' + r.status + '</span></td><td class="mono">' + r.runs + '</td><td class="mono">' + (r.runs ? Math.round(r.winRate * 100) + '%' : '—') \
+ '</td><td class="mono">' + r.prsMerged + '</td><td class="mono">' + (r.latestDelta || '—') + '</td>';
    el.appendChild(tr);
  }
}
function setTab(name) {
  ['usage', 'missions', 'composer', 'leaderboard'].forEach(t => document.getElementById('view-' + t).classList.toggle('hidden', t !== name));
  document.querySelectorAll('.tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === name));
}
document.querySelectorAll('.tab').forEach(btn => { btn.onclick = () => setTab(btn.dataset.tab); });
document.getElementById('btn-go-compose').onclick = () => setTab('composer');
['in-repo', 'in-goal', 'in-walls'].forEach(id => document.getElementById(id).addEventListener('input', renderComposed));
document.getElementById('btn-reset').onclick = () => { selectedMissions = new Set(['theo-10wh-runtime-perf']); extraBricks.clear(); droppedBricks.clear(); \
renderMissions(); renderBrickSlots(); renderComposed(); };
document.getElementById('btn-copy').onclick = async () => { try { await navigator.clipboard.writeText(document.getElementById('composed-out').textContent); \
document.getElementById('btn-copy').textContent = 'Copied'; setTimeout(() => { document.getElementById('btn-copy').textContent = 'Copy Super-Prompt'; }, \
1200); } catch {} };
renderDomainPills(); renderMissions(); renderBrickSlots(); renderComposed(); renderUsage(); renderLeaderboard();`
