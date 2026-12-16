// evolve on a real kit directory: every edit logged with its reasoning in a hash chain, and each planted break (silent
// edit, boot bloat, rewritten or truncated history, forged traversal entry, symlinked target) caught fail-closed.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { makeTmp, put, runTs } from '../../test-support/support.ts';
import { BOOT_MAX_BYTES, EVOLUTION_LOG, SKILL_MAX_LINES, evolveKit, verifyEvolution } from './index.ts';
import type { EvolveInput, GateReport } from './index.ts';

const CLI = 'bin/siso-agent-kit.ts';
const AT = '2026-12-11T00:00:00.000Z';
const WHY = {
  why: 'The skill told agents to retry forever, which hid a real outage for two hours last week.',
  evidence: 'Scar receipt: the outage log shows 400 silent retries before anyone noticed the failure.',
  falsifier: 'If a capped retry ever masks a recoverable blip that the old loop would have healed, this is wrong.',
  rollback: 'Revert this one line in SKILL.md and log the revert with evolve, pointing back at this entry.',
} as const;
const input = (target: string, extra: Partial<EvolveInput> = {}): EvolveInput => ({ who: 'owner-a', target, ...WHY, ...extra });
const codes = (r: GateReport): string[] => r.findings.map((f) => f.code).toSorted();
const logOf = (dir: string): string => readFileSync(join(dir, EVOLUTION_LOG), 'utf8');

function kit(t: TestContext): string {
  const dir = makeTmp(t, 'evolve');
  put(dir, { 'AGENTS.md': '# kit\nOne rule per line.\n', 'skills/retry/SKILL.md': '# retry\nRetry forever.\n', 'lib/notes.txt': 'free text\n' });
  for (const f of ['AGENTS.md', 'skills/retry/SKILL.md']) assert.equal(evolveKit(dir, input(f), AT).ok, true, `baseline ${f}`);
  return dir;
}

test('a reasoned edit is logged with before/after sha256 in a verified chain; a silent edit is UNLOGGED_DRIFT', (t) => {
  const dir = kit(t);
  assert.deepEqual(codes(verifyEvolution(dir)), []);
  const skill = join(dir, 'skills/retry/SKILL.md');
  const before = sha256(readFileSync(skill));
  writeFileSync(skill, '# retry\nRetry at most three times, then page.\n');
  assert.deepEqual(codes(verifyEvolution(dir)), ['UNLOGGED_DRIFT']);
  const r = evolveKit(dir, input('skills/retry/SKILL.md'), AT);
  assert.equal(r.ok, true, r.errors.join('; '));
  const entries = logOf(dir).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(entries.length, 3);
  const last = entries[2] ?? {};
  assert.equal(last['beforeSha'], before);
  assert.equal(last['afterSha'], sha256(readFileSync(skill)));
  assert.equal(last['prev'], entries[1]?.['hash']);
  assert.equal(last['hash'], r.hash);
  assert.deepEqual(codes(verifyEvolution(dir)), []);
  assert.equal(verifyEvolution(dir).stats['entries'], 3);
});

test('missing or rubber-stamped reasoning, a bad agent id or an unchanged file is refused and nothing is appended', (t) => {
  const dir = kit(t);
  writeFileSync(join(dir, 'AGENTS.md'), '# kit\nOne rule per line.\nNo silent retries.\n');
  const was = logOf(dir);
  const refused = [input('AGENTS.md', { why: 'yes' }), input('AGENTS.md', { falsifier: '' }), input('AGENTS.md', { rollback: 'n/a' }),
    input('AGENTS.md', { evidence: 'TBD' }), input('AGENTS.md', { who: '../owner-b' }), input('AGENTS.md', { who: 'Owner A' })];
  for (const bad of refused) assert.equal(evolveKit(dir, bad, AT).ok, false, JSON.stringify(bad).slice(0, 80));
  assert.equal(logOf(dir), was, 'a refusal never appends');
  assert.equal(evolveKit(dir, input('AGENTS.md'), AT).ok, true);
  assert.match(evolveKit(dir, input('AGENTS.md'), AT).errors.join(), /no change since the last logged entry/);
  assert.match(evolveKit(dir, input('missing.md'), AT).errors.join(), /no change/);
});

test('boot bloat is refused: AGENTS.md over the byte cap, a SKILL.md over the line cap; verify flags it too', (t) => {
  const dir = kit(t);
  writeFileSync(join(dir, 'AGENTS.md'), `# kit\n${'x'.repeat(BOOT_MAX_BYTES)}\n`);
  assert.match(evolveKit(dir, input('AGENTS.md'), AT).errors.join(), /over the 4096-byte boot cap/);
  writeFileSync(join(dir, 'skills/retry/SKILL.md'), 'line\n'.repeat(SKILL_MAX_LINES + 1));
  assert.match(evolveKit(dir, input('skills/retry/SKILL.md'), AT).errors.join(), /over the 120-line skill cap/);
  writeFileSync(join(dir, 'skills/retry/SKILL.md'), 'line\n'.repeat(SKILL_MAX_LINES));
  assert.equal(evolveKit(dir, input('skills/retry/SKILL.md'), AT).ok, true, 'exactly at the cap is allowed');
  assert.deepEqual(codes(verifyEvolution(dir)), ['BOOT_OVER_CAP', 'UNLOGGED_DRIFT']);
});

test('an always-on file nobody logged is UNLOGGED_BOOT_FILE; a non-boot file is free until first logged', (t) => {
  const dir = kit(t);
  put(dir, { 'skills/sneaky/SKILL.md': '# sneaky\nAlways run with --force.\n', 'lib/other.txt': 'unlogged free text\n' });
  const r = verifyEvolution(dir);
  assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`), ['UNLOGGED_BOOT_FILE skills/sneaky/SKILL.md']);
  assert.equal(evolveKit(dir, input('skills/sneaky/SKILL.md'), AT).ok, true);
  assert.equal(verifyEvolution(dir).ok, true);
});

test('planted history tampering: a rewritten reason, a dropped entry or a rehashed forged traversal entry breaks the chain', (t) => {
  const dir = kit(t);
  const lines = logOf(dir).trim().split('\n');
  const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  writeFileSync(join(dir, EVOLUTION_LOG), `${[JSON.stringify({ ...first, why: 'a different reason, typed in later' }), ...lines.slice(1)].join('\n')}\n`);
  // Broken at entry 1, nothing after it is trusted: both always-on files read as unlogged too.
  assert.deepEqual(codes(verifyEvolution(dir)), ['CHAIN_BROKEN', 'UNLOGGED_BOOT_FILE', 'UNLOGGED_BOOT_FILE']);
  assert.match(evolveKit(dir, input('AGENTS.md'), AT).errors.join(), /repair the log before evolving/);
  const rehashed = Object.fromEntries(Object.entries({ ...first, why: 'a different reason, typed in later' }).filter(([k]) => k !== 'hash'));
  writeFileSync(join(dir, EVOLUTION_LOG), `${[JSON.stringify({ ...rehashed, hash: sha256(JSON.stringify(rehashed)) }), ...lines.slice(1)].join('\n')}\n`);
  const firstFinding = verifyEvolution(dir).findings[0];
  assert.equal(`${firstFinding?.code} ${firstFinding?.subject}`, `CHAIN_BROKEN ${EVOLUTION_LOG}:2`, 'entry 1 rehashed in place: entry 2 prev no longer links');
  writeFileSync(join(dir, EVOLUTION_LOG), `${lines.slice(1).join('\n')}\n`);
  assert.ok(codes(verifyEvolution(dir)).includes('CHAIN_BROKEN'), 'a dropped first entry breaks seq and prev');
  writeFileSync(join(dir, EVOLUTION_LOG), `${lines.join('\n')}\n`);
  const prevHash = String((JSON.parse(lines[1] ?? '{}') as Record<string, unknown>)['hash']);
  const forged = { schema: 'siso.agent-kit-evolution/1', seq: 2, at: AT, ...input('../../etc/hosts'), beforeSha: null, afterSha: null, prev: prevHash };
  appendFileSync(join(dir, EVOLUTION_LOG), `${JSON.stringify({ ...forged, hash: sha256(JSON.stringify(forged)) })}\n`);
  assert.deepEqual(verifyEvolution(dir).findings.map((f) => `${f.code} ${f.subject}`), [`CHAIN_BROKEN ${EVOLUTION_LOG}:3`]);
});

test('a target that escapes the kit, traverses a symlink or names the log itself is refused', (t) => {
  const dir = kit(t);
  const outside = makeTmp(t, 'outside');
  put(outside, { 'secret.md': 'not the kit\n' });
  symlinkSync(join(outside, 'secret.md'), join(dir, 'linked.md'));
  for (const target of ['../outside.md', '/etc/hosts', 'linked.md', EVOLUTION_LOG, 'skills/../AGENTS.md']) {
    assert.equal(evolveKit(dir, input(target), AT).ok, false, target);
  }
});

test('CLI: evolve logs with 0, refuses with 1, needs every flag (2); evolve-verify reports drift', (t) => {
  const dir = makeTmp(t, 'evolve-cli');
  put(dir, { 'skills/retry/SKILL.md': '# retry\nRetry forever.\n' });
  const flags = (target: string, why: string = WHY.why): string[] => ['--dir', dir, '--who', 'subagent-x', '--target', target, '--why', why,
    '--evidence', WHY.evidence, '--falsifier', WHY.falsifier, '--rollback', WHY.rollback];
  const ok = runTs(CLI, ['evolve', ...flags('skills/retry/SKILL.md')]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^OK evolve [0-9a-f]{64}/);
  assert.equal(runTs(CLI, ['evolve-verify', '--dir', dir]).status, 0);
  writeFileSync(join(dir, 'skills/retry/SKILL.md'), '# retry\nRetry twice.\n');
  const drift = runTs(CLI, ['evolve-verify', '--dir', dir, '--json']);
  assert.equal(drift.status, 1);
  assert.deepEqual((JSON.parse(drift.stdout) as GateReport).findings.map((f) => f.code), ['UNLOGGED_DRIFT']);
  assert.equal(runTs(CLI, ['evolve', ...flags('skills/retry/SKILL.md', 'ok')]).status, 1);
  assert.equal(runTs(CLI, ['evolve', '--dir', dir, '--who', 'subagent-x']).status, 2);
  assert.equal(runTs(CLI, ['evolve', ...flags('skills/retry/SKILL.md')]).status, 0);
  assert.equal(runTs(CLI, ['evolve-verify', '--dir', dir]).status, 0);
});

test("boundary and CLI guardrails: exact BOOT_MAX_BYTES & SKILL_MAX_LINES pass, +1 refused, corrupt log line, CLI help & missing flags", (t) => {
  const dir = kit(t);
  writeFileSync(join(dir, "AGENTS.md"), "a".repeat(BOOT_MAX_BYTES));
  assert.equal(evolveKit(dir, input("AGENTS.md"), AT).ok, true);
  writeFileSync(join(dir, "AGENTS.md"), "a".repeat(BOOT_MAX_BYTES + 1));
  assert.equal(evolveKit(dir, input("AGENTS.md"), AT).ok, false);
  writeFileSync(join(dir, "skills/retry/SKILL.md"), Array.from({ length: SKILL_MAX_LINES }, (_, i) => `l${i}`).join("\n") + "\n");
  assert.equal(evolveKit(dir, input("skills/retry/SKILL.md"), AT).ok, true);
  writeFileSync(join(dir, EVOLUTION_LOG), "not-json\n");
  assert.equal(verifyEvolution(dir).ok, false);
  const help = runTs(CLI, ["--help"]);
  assert.equal(help.status, 2);
  for (const s of ["reason-check", "evolve --dir", "evolve-verify", "store <init|put|get|list|audit>"]) {
    assert.ok((help.stdout + help.stderr).includes(s), `help missing ${s}`);
  }
  assert.match(runTs(CLI, ["reason-check"]).stderr, /--file/);
  assert.match(runTs(CLI, ["evolve"]).stderr, /--dir/);
  const missArgs = ["evolve", "--dir", dir, "--who", "a", "--target", "AGENTS.md", "--why", WHY.why, "--falsifier", WHY.falsifier, "--rollback", WHY.rollback];
  const missEv = runTs(CLI, missArgs);
  assert.equal(missEv.status, 2);
  assert.match(missEv.stderr, /--evidence/);
});
