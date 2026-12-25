// src/forge/from-ci.ts — Meta-generator: parse .github/workflows/*.yml -> self-testing $0 local preflight button.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { checkUnsafeToken, DEFAULT_SAFE_BINS, EXIT_FAIL, EXIT_USAGE, FORGE_SCHEMA, type InputSchemaMap } from './forge-abi.ts'
import { splitSafeCommand } from './emitters.ts'
import { forgeNew, type ForgeReceipt } from './meta-generators.ts'
import { must } from '../must.ts'

const FAST_CI_CHECK_RE = new RegExp(
    String.raw`^(?:npm\s+(?:test|run\s+(?:check|test|lint|typecheck|build|verify|spells:\w+|bullshit|doc[\w:-]*|gate[\w:-]*))|npx\s+(?:tsc|` +
    String.raw`oxlint|biome|eslint)\b|node\s+(?:--test|--check|bin\/)|tsc\b|oxlint\b|biome\b|eslint\b|pytest\b|` +
    String.raw`python3\s+(?:-B\s+)?-m\s+(?:unittest|pytest)\b|ruff\b|mypy\b|cargo\s+(?:check|test|clippy)\b|go\s+(?:test|vet)\b|` +
    String.raw`git\s+diff\s+--check)`, 'i')

function extractCiChecks(repoDir: string): { workflow: string; cmd: string; args: string[]; raw: string }[] {
  const wfDir = join(resolve(repoDir), '.github', 'workflows')
  if (!existsSync(wfDir)) return []
  const files = readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f)).toSorted()
  const out: { workflow: string; cmd: string; args: string[]; raw: string }[] = []
  const seen = new Set<string>()

  const pushCandidate = (workflow: string, line: string) => {
    for (const part of line.split(/\s*&&\s*/)) {
      const trimmed = part.trim()
      if (!trimmed || trimmed.startsWith('#') || !FAST_CI_CHECK_RE.test(trimmed)) continue
      const parsed = splitSafeCommand(trimmed)
      if ('reject' in parsed) continue
      const [cmd, ...args] = parsed.argv
      if (!cmd || !DEFAULT_SAFE_BINS.has(cmd)) continue
      if (args.some((a) => checkUnsafeToken(a, { allowAbsolute: false }) !== null)) continue
      const key = `${cmd}\0${args.join('\0')}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ workflow, cmd, args, raw: trimmed })
    }
  }

  for (const wf of files) {
    const lines = readFileSync(join(wfDir, wf), 'utf8').replace(/\r\n/g, '\n').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i] ?? '')
      if (!m) continue
      const baseIndent = (m[1] ?? '').length, rhs = (m[2] ?? '').trim()
      if (rhs === '|' || rhs === '|-' || rhs === '>' || rhs === '>-') {
        while (i + 1 < lines.length) {
          const next = lines[i + 1] ?? ''
          if (next.trim() === '') { i++; continue }
          if ((must(/^(\s*)/.exec(next))[1] ?? '').length <= baseIndent) break
          pushCandidate(wf, next.trim()); i++
        }
      } else if (rhs) pushCandidate(wf, rhs.replace(/^["']|["']$/g, ''))
    }
  }
  return out
}

export function forgeFromCi(opts: { repoDir: string; id?: string | undefined; outDir: string; force?: boolean }): ForgeReceipt {
  const t0 = performance.now()
  const repoRoot = resolve(opts.repoDir)
  const slug = basename(repoRoot).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'repo'
  const id = opts.id || `${slug}-ci-preflight`
  const fail = (exitCode: number, reason: string): ForgeReceipt => ({
    schema: FORGE_SCHEMA, ok: false, exitCode, mode: 'from-ci', id, registered: false, reason, wallMs: Number((performance.now() - t0).toFixed(3)), tokens: 0,
      costUsd: 0,
  })
  if (!existsSync(repoRoot)) return fail(EXIT_USAGE, `repo directory missing: ${repoRoot}`)
  const checks = extractCiChecks(repoRoot)
  if (checks.length === 0) return fail(EXIT_FAIL, `no deterministic CI checks extracted from ${join(repoRoot, '.github', 'workflows')}`)

  const handlerSource = `
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
interface HandlerContext { cwd: string; env: NodeJS.ProcessEnv; dryRun: boolean; deopt: (reason: string, tier?: 'T1-ritual' | 'T2-high') => never; }
const CI_CHECKS = ${JSON.stringify(checks)} as const;
export function execute(inputs: Record<string, unknown>, ctx: HandlerContext) {
  const repoDir = resolve(ctx.cwd, String(inputs.repo ?? '.'));
  if (!existsSync(repoDir)) ctx.deopt(\`repo directory does not exist: \${repoDir}\`);
  if (ctx.dryRun) return { ok: true, exitCode: 0, data: { repo: repoDir, plannedChecks: CI_CHECKS } };
  const results: { workflow: string; cmd: string; args: readonly string[]; ok: boolean; exitCode: number; wallMs: number; stderr?: string }[] = [];
  for (const c of CI_CHECKS) {
    const st = performance.now();
    try {
      execFileSync(c.cmd, [...c.args], { cwd: repoDir, env: ctx.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
      results.push({ workflow: c.workflow, cmd: c.cmd, args: c.args, ok: true, exitCode: 0, wallMs: +(performance.now() - st).toFixed(3) });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: string; message?: string };
      results.push({ workflow: c.workflow, cmd: c.cmd, args: c.args, ok: false, exitCode: e.status ?? 1, wallMs: +(performance.now() - st).toFixed(3), \
stderr: String(e.stderr ?? e.message ?? '').slice(0, 240) });
    }
  }
  const failedCount = results.filter((r) => !r.ok).length;
  return { ok: failedCount === 0, exitCode: failedCount === 0 ? 0 : 1, data: { repo: repoDir, totalChecks: results.length, passedCount: results.length - \
failedCount, failedCount, checks: results } };
}
export function selfTest(runWith: (inputs: Record<string, unknown>, cwd?: string, dryRun?: boolean) => { ok: boolean; exitCode: number; payload: \
Record<string, unknown> }) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-preflight-selftest-'));
  try {
    const dry = runWith({ repo: dir }, dir, true);
    const happyPathOk = dry.ok && dry.exitCode === 0 && Array.isArray(dry.payload.plannedChecks) && dry.payload.plannedChecks.length === CI_CHECKS.length;
    writeFileSync(join(dir, 'package.json'), '{broken json', 'utf8');
    mkdirSync(join(dir, 'test'), { recursive: true });
    const pyDefect = 'import unittest\\nclass T(unittest.TestCase):\\n def test_x(self): self.fail("planted")\\n';
    writeFileSync(join(dir, 'test_planted.py'), pyDefect, 'utf8');
    writeFileSync(join(dir, 'test', 'test_planted.py'), pyDefect, 'utf8');
    writeFileSync(join(dir, 'planted.test.mjs'), 'throw new Error("planted");\\n', 'utf8');
    const defect = runWith({ repo: dir }, dir, false);
    const missing = runWith({ repo: join(dir, 'missing-repo') }, dir, false);
    const plantedDefectCaught = !defect.ok && defect.exitCode === 1 && !missing.ok && missing.exitCode === 75;
    return { ok: happyPathOk && plantedDefectCaught, happyPathOk, plantedDefectCaught, detail: \`happy=\${happyPathOk}, defect=\${plantedDefectCaught}\` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
`
  const inputs: InputSchemaMap = { repo: { type: 'path', default: '.', allowAbsolute: true,
    description: 'Repository directory to run local CI preflight against' } }
  const receipt = forgeNew({
    id, title: `CI Preflight Button (${slug})`,
    description: `Local $0 CI preflight extracted from ${checks.length} deterministic check(s) in .github/workflows.`,
    inputs, handlerSource, outDir: opts.outDir, binaries: checks.map((c) => c.cmd),
    triggers: [`ci preflight ${slug}`, 'local ci check', 'preflight workflow'],
    savedTokensEst: 2200, savedWallMsEst: 12000, force: opts.force, sourceMode: 'from-ci',
    extraMeta: { ciChecksCount: checks.length, workflows: [...new Set(checks.map((c) => c.workflow))] },
  })
  return { ...receipt, wallMs: Number((performance.now() - t0).toFixed(3)), details: { extractedChecks: checks } }
}
