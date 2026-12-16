// Self-application: the repo's own INVARIANTS.json + mutants.json, run by siso-ach-mutate against this very tree.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const CLI = join(here, '../bin/siso-ach-mutate.ts');

// Stratified cross-module slice (>=12 real non-equivalent mutants across core modules) keeps `npm test` / pass^3 fast
// (~3s instead of ~65s x 3 = 195s); the full 152/152 mutant sweep still runs once in mutants-ledger.json (and via SISO_FULL_SELF_MUTANTS=1).
const FAST_SLICE = [
  'M-C01', 'M-C02', 'M-C03', 'M-C04', 'M-D04', 'M-D05', 'M-F01',
  'M-F02', 'M-F03', 'M-G01', 'M-G02', 'M-S01', 'M-V05',
];

describe('self-application: last-architecture kills its own planted mutants', { timeout: 600_000 }, () => {
  it('>= 12 real, non-equivalent mutants over contract, dst and flywheel are all KILLED on an assertion', { timeout: 590_000 }, () => {
    const iso = mkdtempSync(join(tmpdir(), 'siso-self-')); // isolated TMPDIR: parallel files also mutate
    const rawJobs = Number(process.env['SISO_MUTATE_JOBS']);
    const jobs = String(Number.isInteger(rawJobs) && rawJobs > 0 ? rawJobs : Math.min(8, availableParallelism()));
    const full = process.env['SISO_FULL_SELF_MUTANTS'] === '1';
    const onlyArgs = full ? [] : ['--only', FAST_SLICE.join(',')];
    const args = [CLI, '--repo', root, '--invariants', join(root, 'INVARIANTS.json'), '--mutants', join(root, 'mutants.json'), ...onlyArgs, '--out', '-', '--json', '--jobs', jobs];
    const compileCache = process.env['NODE_COMPILE_CACHE'] || join(tmpdir(), 'siso-node-compile-cache');
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: iso, NODE_COMPILE_CACHE: compileCache };
    delete env['NODE_DISABLE_COMPILE_CACHE'];
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 580_000, env });
    const left = readdirSync(iso);
    rmSync(iso, { recursive: true, force: true });
    const l = JSON.parse(r.stdout) as { K: string[]; survived: string[]; error: string[]; equivalent: string[]; rejected: string[]; uncovered: string[]; mutants: { id: string; module: string; status: string }[] };
    const registry = (JSON.parse(readFileSync(join(root, 'mutants.json'), 'utf8')) as { mutants: unknown[] }).mutants;
    const expected = full ? registry.length : FAST_SLICE.length;
    console.log(`self-mutants: K=${l.K.length}/${expected} (${full ? 'full' : 'slice'}) ${l.K.join(',')}`);
    assert.equal(r.status, 0, `survived ${l.survived.join(',')} error ${l.error.join(',')}`);
    assert.ok(l.K.length >= 12);
    assert.equal(l.K.length, expected, 'every selected mutant is killed');
    assert.deepEqual([l.survived, l.error, l.equivalent, l.rejected, full ? l.uncovered : []], [[], [], [], [], []]);
    const modules = new Set(l.mutants.map((m) => m.module));
    for (const m of ['contract', 'dst', 'flywheel']) assert.ok(modules.has(m), `a planted mutant over ${m}`);
    assert.deepEqual(left, [], 'temp copy left behind');
  });
});
