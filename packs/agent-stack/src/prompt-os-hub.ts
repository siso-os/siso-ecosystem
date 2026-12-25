// src/prompt-os-hub.ts — Self-contained interactive Prompts OS Hub HTML renderer.
import { HUB_BASE_CSS, HUB_CLIENT_SCRIPT, STANDALONE_THEME_CSS } from './prompt-os-hub-assets.ts'
import type { LeaderboardRow, PromptUsageReport, PromptsCatalog } from './prompt-os.ts'

export interface HubRenderOptions {
  readonly embedded?: boolean
  readonly title?: string | undefined
  readonly usage?: PromptUsageReport
}

const esc = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function fallbackUsage(catalog: PromptsCatalog, leaderboard: { missions: LeaderboardRow[]; totalReceipts: number }): PromptUsageReport {
  const lbById = new Map(leaderboard.missions.map((r) => [r.id, r]))
  const missions = catalog.missions.map((m) => {
    const r = lbById.get(m.id)
    const runs = r?.runs ?? 0
    return {
      id: m.id, title: m.title, domain: m.domain, source: m.source,
      invocations: 0, cliInvocations: 0, mcpInvocations: 0, historyMentions: 0,
      runs, wins: r?.wins ?? 0, winRate: r?.winRate ?? 0, prsMerged: r?.prsMerged ?? 0,
      baselineRuns: r?.baselineRuns ?? 0, status: r?.status ?? 'untested', spawned: runs > 0,
      latestDelta: r?.latestDelta ?? null, lastUsedAt: null,
    }
  })
  const spawned = missions.filter((m) => m.spawned).length
  const totalPrs = missions.reduce((s, m) => s + m.prsMerged, 0)
  const totalWins = missions.reduce((s, m) => s + m.wins, 0)
  return {
    schema: 'siso.prompt-usage-report/1', totalInvocations: 0, totalCharsComposed: 0,
    byChannel: { cli: 0, mcp: 0 }, byMission: [], byBrick: [], byRepo: [], history: null,
    coverage: {
      totalMissions: catalog.missions.length, spawnedMissions: spawned, unspawnedMissions: catalog.missions.length - spawned,
      provenMissions: missions.filter((m) => m.status === 'proven').length,
      measuredMissions: missions.filter((m) => m.status === 'measured').length,
      untestedMissions: missions.filter((m) => m.status === 'untested').length,
      coverageLabel: `${spawned} of ${catalog.missions.length} missions`,
      totalReceipts: leaderboard.totalReceipts, totalPrsShipped: totalPrs,
      overallWinRate: leaderboard.totalReceipts ? Number((totalWins / leaderboard.totalReceipts).toFixed(3)) : 0,
    },
    missions, untestedMissionIds: missions.filter((m) => m.status === 'untested').map((m) => m.id), recent: [],
  }
}

export function renderPromptsHubHtml(
  catalog: PromptsCatalog,
  leaderboard: { missions: LeaderboardRow[]; bricks: LeaderboardRow[]; totalReceipts: number },
  opts: HubRenderOptions = {},
): string {
  const embedded = Boolean(opts.embedded)
  const title = opts.title ?? 'SISO Prompts OS — Composable Super-Prompt Hub'
  const usage = opts.usage ?? fallbackUsage(catalog, leaderboard)
  const cov = usage.coverage
  const payload = JSON.stringify({
    domains: catalog.domains,
    missions: catalog.missions,
    bricks: catalog.bricks,
    leaderboard: leaderboard.missions,
    totalReceipts: leaderboard.totalReceipts,
    usage,
  }).replaceAll('</script>', '<\\/script>')

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<style>
${embedded ? '' : STANDALONE_THEME_CSS}
${HUB_BASE_CSS}
</style>
</head>
<body>
<div class="wrap">
  <div class="stats">
    <div class="stat">
      <div class="stat-k">Mission Coverage</div>
      <div class="stat-v" id="st-coverage">${cov.spawnedMissions}/${cov.totalMissions}</div>
      <div class="stat-sub">${cov.provenMissions} proven · ${cov.measuredMissions} measured · ${cov.untestedMissions} untested</div>
    </div>
    <div class="stat">
      <div class="stat-k">Live Invocations</div>
      <div class="stat-v" id="st-invocations">${usage.totalInvocations}</div>
      <div class="stat-sub">CLI ${usage.byChannel.cli} · MCP ${usage.byChannel.mcp}</div>
    </div>
    <div class="stat">
      <div class="stat-k">Shipped PRs</div>
      <div class="stat-v" id="st-prs">${cov.totalPrsShipped}</div>
      <div class="stat-sub">${cov.totalReceipts} receipts · ${Math.round(cov.overallWinRate * 100)}% win</div>
    </div>
    <div class="stat">
      <div class="stat-k">Catalog Size</div>
      <div class="stat-v" id="st-missions">${catalog.missions.length} / ${catalog.bricks.length}</div>
      <div class="stat-sub">missions / bricks · ${catalog.domains.length} domains</div>
    </div>
  </div>

  <div class="tabs" role="tablist">
    <button class="tab active" data-tab="usage" type="button">1. Live Usage &amp; Mission Proof (${cov.spawnedMissions}/${cov.totalMissions})</button>
    <button class="tab" data-tab="missions" type="button">2. Super-Missions (${catalog.missions.length})</button>
    <button class="tab" data-tab="composer" id="tab-composer" type="button">3. Live Mashup Composer</button>
    <button class="tab" data-tab="leaderboard" type="button">4. Proof Leaderboard (${leaderboard.totalReceipts})</button>
  </div>

  <div class="panel" id="view-usage">
    <div class="panel-head">
      <h2 class="panel-title">Live Usage &amp; Mission Proof (${esc(cov.coverageLabel)} spawned)</h2>
      <span class="muted">Live CLI/MCP log: <code>siso-prompt usage --json</code></span>
    </div>
    <div class="cov-bar"><div class="cov-fill" id="cov-fill" style="width:${Math
      .round((cov.spawnedMissions / Math.max(1, cov.totalMissions)) * 100)}%"></div></div>
    <div class="split-2">
      <div class="subcard"><div class="slot-label">Channels &amp; Top Repos</div><div id="usage-repos" class="pills"></div></div>
      <div class="subcard"><div class="slot-label">Top Composed Bricks</div><div id="usage-bricks" class="pills"></div></div>
    </div>
    <div id="usage-history" class="muted"></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Mission</th><th>Tier</th><th>Invocations</th><th>History</th><th>Runs / Win</th><th>PRs</th><th>Latest Proof Delta</th></tr></thead>
        <tbody id="usage-body"></tbody>
      </table>
    </div>
  </div>

  <div class="panel hidden" id="view-missions">
    <div class="panel-head">
      <h2 class="panel-title">Domain Super-Missions (click 1 or mash multiple)</h2>
      <div class="toolbar">
        <span class="muted" id="sel-summary">1 selected</span>
        <button class="btn" id="btn-go-compose" type="button">Compose Selected →</button>
      </div>
    </div>
    <div class="pills" id="domain-pills"></div>
    <div class="grid" id="mission-grid"></div>
  </div>

  <div class="panel hidden" id="view-composer">
    <div class="panel-head">
      <h2 class="panel-title">Live Mashup Composer (5-Slot Brick Mixer)</h2>
      <div class="toolbar">
        <span class="meter" id="budget-meter">0 / 3600 chars · ~0 tok</span>
        <button class="btn ghost" id="btn-reset" type="button">Reset</button>
        <button class="btn" id="btn-copy" type="button">Copy Super-Prompt</button>
      </div>
    </div>
    <div class="composer-inputs">
      <div class="field"><label for="in-repo">Target Repo / Scope</label><input id="in-repo" value="acme-app" placeholder="e.g. acme-app or \
siso-agent-stack" /></div>
      <div class="field"><label for="in-goal">Concrete Mission Goal (optional)</label><input id="in-goal" placeholder="e.g. Cut startup latency and verify \
on DEV" /></div>
      <div class="field"><label for="in-walls">Hard Walls (comma-separated)</label><input id="in-walls" value="DEV only (prod frozen), Heavy runs \
off-laptop" /></div>
      <div class="field"><label for="in-cli">Equivalent CLI Command</label><input id="in-cli" readonly /></div>
    </div>
    <div class="slots" id="brick-slots"></div>
    <div class="out-box" id="composed-out"></div>
  </div>

  <div class="panel hidden" id="view-leaderboard">
    <div class="panel-head">
      <h2 class="panel-title">Eval &amp; Proof Leaderboard (siso how 13)</h2>
      <span class="muted">Log runs: <code>siso-prompt receipt --mission &lt;id&gt; --outcome win --delta "..." --baseline</code></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Mission</th><th>Status</th><th>Runs</th><th>Win Rate</th><th>PRs</th><th>Latest Delta</th></tr></thead>
        <tbody id="lb-body"></tbody>
      </table>
    </div>
  </div>
</div>
<script>
const DATA = ${payload};
${HUB_CLIENT_SCRIPT}
</script>
</body>
</html>`
}
