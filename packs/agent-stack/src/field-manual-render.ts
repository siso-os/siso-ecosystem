// Renders the field manual from the discovered machine and ecosystem. Pure apart from discovery reads.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ROOT } from './brand.ts'
import type { CAST_ABI_SCHEMA } from './forge/forge-abi.ts'
import { assertNoLeaks } from './leak.ts'
import { discoverEcosystem, discoverMachineCapabilities, type EcosystemSnapshot, type MachineSnapshot } from './field-manual-scan.ts'

export interface FieldManualOptions {
  readonly homeDir?: string
  readonly projectsDir?: string
  readonly stackRoot?: string
  readonly outPath?: string | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly includeTimestamp?: boolean
  readonly extraScanRoots?: readonly string[]
}

export interface FieldManualResult {
  readonly schema: typeof CAST_ABI_SCHEMA
  readonly ok: boolean
  readonly exitCode: number
  readonly scriptId: 'siso-field-manual'
  readonly outPath: string
  readonly bytes: number
  readonly sha256: string
  readonly written: boolean
  readonly dryRun: boolean
  readonly markdown: string
  readonly machine: MachineSnapshot
  readonly ecosystem: EcosystemSnapshot
  readonly wallMs: number
  readonly tokens: 0
  readonly costUsd: 0
}

export function renderFieldManual(opts: FieldManualOptions = {}): {
  markdown: string
  machine: MachineSnapshot
  ecosystem: EcosystemSnapshot
  bytes: number
  sha256: string
} {
  const homeDir = opts.homeDir ?? homedir()
  const projectsDir = opts.projectsDir ?? join(homeDir, 'Projects')
  const stackRoot = opts.stackRoot ?? ROOT
  const machine = discoverMachineCapabilities(homeDir, opts.env ?? process.env)
  const ecosystem = discoverEcosystem(homeDir, projectsDir, stackRoot, opts.extraScanRoots ?? [])

  const stamp = opts.includeTimestamp === false ? 'deterministic' : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const pgExport = machine.pgBin ? `PG_BIN=${machine.pgBin} ` : ''
  const lines: string[] = [
    '# SISO Supercharged Agent Field Manual',
    '',
    `> Auto-generated on-demand reference (${stamp}) · Regenerate: \`siso-field-manual\` · Not preloaded into agent context.`,
    '',
    '## 1. First-Principles Operating Loop',
    '',
    '- **Observe live state first:** inspect git status/branch, open PRs, runner status, disk space, and failing logs before theorizing.',
    "- Don't sit idle. Never merge on red; if main is red, fix main first. Green means GitHub's required checks passed on the exact head. A downed CI box, " +
      "queued runner or missing `PATH` entry is a problem to solve, not a reason to stop.",
    '- **Prove locally on your own device:** run the repo\'s local verifier/tests on bare metal or your local VM before concluding anything about CI.',
    '- **Fix root causes, not symptoms:** if trunk is red for every PR, heal trunk first. If a runner VM is thrashing/starved, diagnose ' +
      'CPU/RAM/disk/concurrency instead of blindly retrying.',
    '- **Pause ONLY on the 4 UADP walls:** (1) money/billing, (2) a physical, credential, or secret step, (3) an outward message or public publish sent as ' +
      'the owner, or (4) irreversible deletion or crossing a client wall (frozen LIVE targets & secret/privacy walls). Decide all reversible engineering ' +
        'tradeoffs end-to-end (fewer repos -> open-core/private split -> lower net LOC -> 1-command rollback -> fewer deps -> cheaper verify) and never end ' +
          'in a question unless ⛔.',
    '',
    '## 2. This Machine — Live Local CI Capabilities',
    '',
    `- **Host:** \`${machine.os}/${machine.arch}\` · ${machine.cpuCores} CPU cores · ${machine.ramGiB} GiB RAM · Node \`${machine.nodeVersion}\``,
  ]

  if (machine.diskFreeGiB !== null) {
    const warn = machine.diskLow ? ' — **WARNING: below 40 GiB floor (local CI workers may refuse jobs with `disk-full`)**' : ' (healthy >= 40 GiB)'
    lines.push(`- **Free disk:** ${machine.diskFreeGiB} GiB${warn}`)
  }
  lines.push(`- **PostgreSQL 16+ (\`PG_BIN\`):** ${machine.pgBin ? `\`${machine.pgBin}\` (export \`PG_BIN=${machine.pgBin}\` for local DB tests)`
    : 'not detected in standard paths — check Homebrew or Linux VM'}`)
  lines.push(`- **Detected tools:** ${machine.tools.length ? machine.tools.map((t) => `\`${t}\``).join(', ') : 'none'}`)
  if (machine.missingTools.length) lines.push(`- **Not on PATH:** ${machine.missingTools.map((t) => `\`${t}\``).join(', ')}`)
  if (machine.kitPins.length) lines.push(`- **Cached Bedrock kit pins (\`~/.cache/siso-kit\`):** ${machine.kitPins.map((p) => `\`${p.slice(0, 12)}\``)
    .join(', ')}`)
  if (machine.agentKitReleases.length) lines.push(`- **Agent-kit releases (\`~/.local/share/siso/agent-kit/releases\`):** ${machine.agentKitReleases.slice(-5)
    .map((p) => `\`${p.slice(0, 12)}\``).join(', ')}`)
  if (machine.limaVms.length) lines.push(`- **Local Lima VMs:** ${machine.limaVms.map((v) => `\`${v}\``)
    .join(', ')} (\`limactl list\`, \`limactl shell --workdir / <vm> ...\`)`)
  if (machine.localSisoBins.length) lines.push(`- **Installed SISO CLIs (\`~/.local/bin\`):** ${machine.localSisoBins.map((b) => `\`${b}\``).join(', ')}`)

  lines.push('', '## 3. Ecosystem & Bedrock Map', '')
  if (ecosystem.bedrock) {
    lines.push(`- **Bedrock (\`siso-ecosystem\`):** \`${ecosystem.bedrock.path}\`${ecosystem.bedrock.version ? ` (v${ecosystem.bedrock.version})`
      : ''} — deterministic pass/fail gates, kit doctor, ast-grep, strict-test-assert, speed-audit, mutation gate.`)
    lines.push('  - Fix loop: `npm run check:fast -- <files>` -> commit -> `node bin/siso.ts ship` -> push. Latency audit: `node bin/siso.ts speed-audit`. ' +
      'Client kit sync: `node .agents/siso-kit.ts doctor .` / `sync .`.')
  } else {
    lines.push('- **Bedrock (`siso-ecosystem`):** deterministic pass/fail gates, kit doctor, strict-test-assert, speed-audit. Run `TZ=UTC npm run verify` in ' +
      'any stamped repo.')
  }
  lines.push(`- **Agent Stack (\`siso-agent-stack\`):** \`${ecosystem.agentStack.path}\`${ecosystem.agentStack.version ? ` (v${ecosystem.agentStack.version})`
    : ''} — judgment layer, skills (${ecosystem.agentStack.skills.length}), spells (${ecosystem.agentStack.spellCount}), T0 cantrips, ` +
    `familiar, profile sync.`)
  if (ecosystem.agentStack.bins.length) lines.push(`  - CLIs: ${ecosystem.agentStack.bins.map((b) => `\`${b}\``).join(', ')}`)
  if (ecosystem.agentStack.skills.length) lines.push(`  - Core skills: ${ecosystem.agentStack.skills.map((s) => `\`${s}\``).join(', ')}`)
  if (ecosystem.sisoOs) {
    lines.push(`- **SISO OS (\`siso-os\`):** \`${ecosystem.sisoOs
      .path}\` — machine/factory control plane, \`siso-orient\`, \`siso-map --brief\`, \`siso-find\`, \`quiet-pass\`, \`factory pr\`, \`siso-codegraph\`, \
\`tf\`.`)
    if (ecosystem.sisoOs.capabilities.length) {
      lines.push('  - Canonical narrow-waist owners (`capabilities.json` — reuse, never reinvent):')
      for (const c of ecosystem.sisoOs.capabilities.slice(0, 14)) lines.push(`    - \`${c.id}\` -> \`${c.owner}\``)
    }
  }

  lines.push(
    '',
    '## 4. Run CI Locally on Any Device',
    '',
    'Verify locally on the device you run on while remote CI is down or queued. A local pass is evidence, not green: merge only when GitHub\'s required ' +
      'checks pass on the exact head.',
    '',
    '- **Any SISO-kit stamped repo:** `TZ=UTC quiet-pass -- npm run verify` (typecheck + kit doctor + gates + ast-grep + strict-test-assert).',
    '- **Repos with clean-checkout PR verifier (`ops/ci/local-verify.ts`):** `node ops/ci/local-verify.ts --verify-only` (or post local commit status ' +
      'without `--verify-only`; checks `siso-disk capacity` first).',
    `- **Repos with local warm-CI launcher (\`ops/warm-ci/<launcher>\`):**`,
    `  - Focused check: \`${pgExport}ops/warm-ci/<launcher> --mode focus\``,
    `  - Full local PR suite (speculative merge vs \`origin/main\`): \`${pgExport}ops/warm-ci/<launcher> --mode pr\``,
    `  - Direct affected-module verifier: \`${pgExport}TZ=UTC node ops/ci-v3/verify-all.ts --mode pr-fast --base origin/main\``,
    '- **SISO OS repo:** `bin/ci-run --changed` (or `bin/ci-run --inventory`).',
    '- **Bedrock (`siso-ecosystem`):** `npm run check:fast -- <files>` or `TZ=UTC npm run verify`.',
    '- **Agent Stack (`siso-agent-stack`):** `npm test && npm run check && npm run spells:verify`.',
  )
  if (ecosystem.localCiRepos.length) {
    lines.push('', '### Discovered Local Repos & CI Commands')
    for (const r of ecosystem.localCiRepos.slice(0, 14)) {
      lines.push(`- \`${r.name}\` (\`${r.path}\`): ${r.commands.map((c) => `\`${c}\``).join(' · ')}`)
    }
  }

  lines.push(
    '',
    '## 5. Scenario Playbooks (How to Act When Shit Breaks)',
    '',
    '### A. Remote CI Box Down, Offline, Thrashing, or Queued > 5 min',
    '1. **Never sit idle polling.** Check runner state: `gh api repos/<owner>/<repo>/actions/runners` and workflow variables `gh variable list -R ' +
      '<owner>/<repo>`.',
    '2. **Check local VM / keeper on build hosts:** `limactl list`, `limactl shell --workdir / <vm> uptime`, `siso-warm-ci-ctl`. Look for CPU starvation ' +
      '(too many concurrent runners on a small VM), missing runner labels (variable pointing at a label with 0 online runners), or OOM/poweroff.',
    '3. **Verify locally RIGHT NOW** using Section 4 on your current device so you hold a real green/red receipt immediately.',
    '4. **Fix reversible infra bugs and keep working:** never merge on red; stay inside $0/zero-spend and frozen-LIVE walls.',
    '',
    '### B. Your PR Fails Because `main` Trunk Is Already Red',
    '1. Never stop with "unrelated failure on main." Check `gh pr list` for an existing trunk-heal PR.',
    '2. Verify and land the trunk-heal PR first (or open a surgical fix for the exact `oxlint`/`knip`/test regression on `main`).',
    '3. Rebase/merge `origin/main` into your branch, re-verify locally, and land once the required checks are green on the exact head.',
    '',
    '### C. Missing Binary, Keg-Only Postgres, or Missing Kit Cache Pin',
    '1. Check Homebrew keg-only paths (`/opt/homebrew/opt/postgresql@16/bin`), `~/.local/bin`, and `~/.cache/siso-kit`.',
    '2. If local warm CI asks for a clean SISO CI checkout at `<pin>`, seed it from your local Bedrock repo: `git clone --no-checkout ' +
      '~/Projects/siso-ecosystem ~/.cache/siso-kit/<pin> && git -C ~/.cache/siso-kit/<pin> checkout --detach <pin>`.',
    '3. Run `siso-bin-sync --apply` if canonical Agent Stack shims are missing from `~/.local/bin`.',
    '',
    '### D. Disk Space Low (< 40 GiB) or Local CI Reports `disk-full`',
    '1. Inspect `df -h /` and `du -sh ~/tmp/* ~/.cache/* | sort -rh | head -n 20`.',
    '2. Clean only clearly abandoned temp/mutant scratch dirs you own — never touch active worktrees, vaults, or another agent\'s live directory.',
    '',
    '### E. Slow / Timing-Out Tests or Starved VM',
    '1. Read the verify digest for `timeout, budget=...` vs real assertion failure.',
    '2. If fast checks (`typecheck`/`knip`/`gates`) hit timeout budgets on a runner, check VM load average and runner concurrency first.',
    '3. For real slow tests, run `node bin/siso.ts speed-audit` (or narrow `--mode focus`), kill the structural physics bottleneck, and re-measure.',
    '',
    '### F. Multiple Agents Active / Shared Checkout / Partial Blocker',
    '1. Check `lease_list` / `lease_check` and `siso-overlap` before editing shared repos. Commit only your own paths; never force-push, `reset --hard`, ' +
      '`stash`, or kill another agent\'s process.',
    '2. When one sub-task blocks on a hard wall, finish every other unblocked reversible step first and leave exact evidence + next command.',
    '',
    '### G. Repo-Wide Jam ("Steamroll & Unfuck" Protocol)',
    '1. Triage the real bottleneck in 60 seconds: runners (`gh api .../runners`), trunk (`gh run list --branch main`), open PRs (`gh pr list`), disk (`df ' +
      '-h`).',
    '2. Fix trunk + runner/VM starvation FIRST (one trunk break poisons every PR).',
    '3. Verify highest-leverage unblocker PRs locally (lint/knip fixes, PG16/tmpfs OOM/flake fixes, CI speed fixes), land green ones, and fix real code ' +
      'regressions on the rest.',
    '',
  )

  const markdown = lines.join('\n')
  assertNoLeaks('supercharged-field-manual', markdown)
  return {
    markdown,
    machine,
    ecosystem,
    bytes: Buffer.byteLength(markdown, 'utf8'),
    sha256: createHash('sha256').update(markdown, 'utf8').digest('hex'),
  }
}
