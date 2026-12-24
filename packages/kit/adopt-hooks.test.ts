// Every graft's printed CI hook, run in a client repo the way its CI would.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { addGraftModule, GRAFT_LOCK, GRAFTABLE_MODULES } from './adopt.ts';

function lockedFiles(dir: string, id: string): Readonly<Record<string, unknown>> {
  const lock = parseJson(readFileSync(join(dir, GRAFT_LOCK), 'utf8'));
  const mod = isRecord(lock) && isRecord(lock['modules']) ? lock['modules'][id] : undefined;
  return isRecord(mod) && isRecord(mod['files']) ? mod['files'] : {};
}

/** Run a printed `ciHook` the way a client's CI would: a shell in the client repo, with no trace of the outer test run. */
function runHook(dir: string, ciHook: string): { readonly status: number | null; readonly ran: number; readonly passed: number; readonly out: string } {
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const run = spawnSync('sh', ['-c', ciHook], { cwd: dir, env, encoding: 'utf8' });
  const count = (what: string): number => Number(new RegExp(`^\\S+ ${what} (\\d+)$`, 'm').exec(run.stdout)?.[1] ?? 0);
  return { status: run.status, ran: count('tests'), passed: count('pass'), out: run.stdout + run.stderr };
}

for (const spec of GRAFTABLE_MODULES) {
  test(`grafted ${spec.id} runs its own tests in the client repo, and is red once they are gone`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'adopt-hook-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { filesWritten, ciHook } = addGraftModule(spec.id, dir);
    assert.deepEqual(Object.keys(lockedFiles(dir, spec.id)), filesWritten, 'the lock must hold a hash for every file it wrote');
    for (const rel of filesWritten) assert.doesNotMatch(readFileSync(join(dir, rel), 'utf8'), /\bsiso\b/i, `${rel} must be white-label clean`);
    const hook = runHook(dir, ciHook);
    assert.equal(hook.status, 0, hook.out);
    assert.ok(hook.ran > 0, `ciHook ran no tests: ${hook.out}`);
    assert.equal(hook.passed, hook.ran, hook.out);
    for (const rel of filesWritten.filter((f) => f.endsWith('.test.ts'))) rmSync(join(dir, rel));
    assert.notEqual(runHook(dir, ciHook).status, 0, 'a deleted test file must turn the hook red');
  });
}
