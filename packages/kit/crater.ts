// Verify the candidate kit against disposable consumers, including a generated app, before tagging.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';
import { addGraftModule, upgradeGraftModules } from './adopt.ts';
import { init, KIT_ROOT, kitFiles, kitFindings, readLock } from './kit.ts';

export interface CraterCheck { readonly id: string; readonly ok: boolean; readonly detail: string }
export interface CraterResult { readonly ok: boolean; readonly checks: readonly CraterCheck[] }

const PARAMS = { name: 'crater-canary', role: 'client', liveHosts: [], trunks: ['main'], owners: [] } as const;

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Runs only the starter-birth archetype against `kitRoot` (used by targeted verification probes). */
export function runStarterBirthCheck(kitRoot = KIT_ROOT): CraterCheck {
  return withTempDir('siso-crater-birth-', (dir) => {
    const id = 'starter-birth';
    const run = (bin: string, ...args: string[]) => spawnSync(process.execPath, [join(kitRoot, 'bin', bin), ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 120_000,
    });
    const birth = run('siso-new.ts', PARAMS.name, '--pack', 'universal-starter', '--out-dir', dir);
    if (birth.status !== 0) return { id, ok: false, detail: birth.stderr.slice(0, 300) };
    const result = run('siso-kit.ts', 'verify', dir);
    return { id, ok: result.status === 0, detail: (result.stdout || result.stderr).trim().slice(0, 300) };
  });
}

/** Runs all five zero-break consumer archetypes against the live kit; any failure must block release tagging. */
export function runCrater(kitRoot = KIT_ROOT): CraterResult {
  const checks: CraterCheck[] = [];

  // 1. Greenfield stamp + W7 secret-free verify.yml + 0 kitFindings
  checks.push(withTempDir('siso-crater-green-', (dir) => {
    init(dir, PARAMS, { git: true });
    const lock = readLock(dir);
    if (typeof lock === 'string') return { id: 'greenfield-stamp', ok: false, detail: lock };
    const wf = kitFiles(PARAMS, lock.bedrockRef).find((s) => s.path === '.github/workflows/verify.yml');
    if (!wf) return { id: 'greenfield-stamp', ok: false, detail: 'verify.yml missing from kitFiles' };
    if (/\$\{\{\s*secrets\./.test(wf.body)) return { id: 'greenfield-stamp', ok: false, detail: 'W7 fail: verify.yml references secrets.*' };
    const findings = kitFindings(dir, lock);
    const detail = findings.length === 0 ? '0 findings, W7 clean' : findings.map((f) => f.rule).join(', ');
    return { id: 'greenfield-stamp', ok: findings.length === 0, detail };
  }));

  // 2. Brownfield adopt --upgrade preserves local edits byte-for-byte
  checks.push(withTempDir('siso-crater-brown-', (dir) => {
    addGraftModule('vaccines', dir, kitRoot);
    const target = join(dir, 'ops/graft/vaccines/vaccine.ts');
    const edited = `${readFileSync(target, 'utf8')}\n// consumer-local-edit\n`;
    writeFileSync(target, edited);
    const up = upgradeGraftModules(dir, kitRoot);
    const preserved = readFileSync(target, 'utf8') === edited;
    const ok = preserved && up.conflicts.length === 1 && up.unchanged.length === 0;
    const detail = ok
      ? 'local edit preserved, 1 conflict reported'
      : `preserved=${String(preserved)} conflicts=${String(up.conflicts.length)}`;
    return { id: 'brownfield-adopt-preserve', ok, detail };
  }));

  // 3. Dual-lock (kit.lock + agent-kit.lock) passes core doctor AND rejects tampering
  checks.push(withTempDir('siso-crater-dual-', (dir) => {
    init(dir, PARAMS, { git: true });
    const lock = readLock(dir);
    if (typeof lock === 'string') return { id: 'dual-lock-plane', ok: false, detail: lock };
    const skillPath = '.claude/skills/canary/SKILL.md';
    const body = '# canary skill\n';
    mkdirSync(join(dir, '.claude/skills/canary'), { recursive: true });
    writeFileSync(join(dir, skillPath), body);
    writeFileSync(join(dir, 'agent-kit.lock'), `${JSON.stringify({ schema: 'siso.agent-kit-lock/1', files: { [skillPath]: sha256(body) } })}\n`);
    const clean = kitFindings(dir, lock);
    writeFileSync(join(dir, skillPath), '# tampered\n');
    const tampered = kitFindings(dir, lock);
    const ok = clean.length === 0 && tampered.some((f) => f.rule === 'kit/agent-plane-drift');
    const detail = ok
      ? 'clean=0, tampered caught'
      : `clean=${String(clean.length)} tampered=${tampered.map((f) => f.rule).join(',')}`;
    return { id: 'dual-lock-plane', ok, detail };
  }));

  // 4. siso-kit-sync-safe dry-run succeeds cleanly without .siso/kit-root.local unlisted error
  checks.push(withTempDir('siso-crater-sync-', (dir) => {
    init(dir, PARAMS, { git: true });
    spawnSync('git', ['-C', dir, 'config', 'user.name', 'crater'], { encoding: 'utf8' });
    spawnSync('git', ['-C', dir, 'config', 'user.email', 'crater@localhost.invalid'], { encoding: 'utf8' });
    spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
    spawnSync('git', ['-C', dir, 'commit', '-q', '-m', 'init'], { encoding: 'utf8' });
    const r = spawnSync(process.execPath, [join(kitRoot, 'bin/siso-kit-sync-safe.ts'), dir, '--kit', kitRoot, '--json'], { encoding: 'utf8' });
    const ok = r.status === 0;
    return { id: 'sync-safe-clean', ok, detail: ok ? 'dry-run exit 0, 0 unlisted errors' : (r.stdout || r.stderr).slice(0, 140) };
  }));

  // Exercise the candidate directly, including its own doctor and strict test runner, even before the kit is committed.
  checks.push(runStarterBirthCheck(kitRoot));

  return { ok: checks.every((c) => c.ok), checks };
}
