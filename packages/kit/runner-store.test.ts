// The step that lets our own runner keep the Bedrock it installed, run as the stamped workflow has it, on a made-up store.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NATIVE_TSC } from '../contract/contract.api.ts';
import { kitFiles } from './index.ts';

const REF = 'a'.repeat(40);
const params = { name: 'shop', role: 'client', liveHosts: [], trunks: ['main'], owners: [], protectedPaths: [], skills: [] } as const;
const workflow = kitFiles(params, REF).find((f) => f.path === '.github/workflows/verify.yml')?.body ?? '';
/** The script of the one step that holds this text, without its YAML indent. */
function script(holds: string): string {
  const step = workflow.split(/^ {6}(?=- )/m).filter((s) => s.includes(holds) && s.includes('run: |'));
  assert.equal(step.length, 1, holds);
  return (step[0]?.split('run: |\n')[1] ?? '').split('\n').filter((l) => l.startsWith(' '.repeat(10))).map((l) => l.slice(10)).join('\n');
}
const FIND = script('/var/cache/siso-bedrock/'), KEEP = script('.new.XXXXXX');
const day = 86_400;

interface Runner { store: string; run: (code: string, path?: string) => string; kept: () => string[]; plant: (name: string, daysOld: number) => void }
function runner(t: TestContext): Runner {
  const dir = mkdtempSync(join(tmpdir(), 'siso runner store-')), work = join(dir, 'work'), store = join(dir, 'store', 'bedrock');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(work, '.bedrock/.git/info'), { recursive: true });
  for (const file of [NATIVE_TSC, 'node_modules/.bin/sg']) {
    mkdirSync(dirname(join(work, '.bedrock', file)), { recursive: true });
    writeFileSync(join(work, '.bedrock', file), '#!/bin/sh\n', { mode: 0o755 });
  }
  writeFileSync(join(work, '.bedrock/.git/HEAD'), 'ref: refs/heads/main\n');
  const env = { PATH: process.env['PATH'], HOME: dir, SISO_RUNNER_STORE: join(dir, 'store'), GITHUB_OUTPUT: join(dir, 'out') };
  return {
    store,
    run: (code, path) => {
      const r = spawnSync('bash', ['-e', '-c', code], { cwd: work, encoding: 'utf8', env: { ...env, PATH: path ? `${path}:${env.PATH ?? ''}` : env.PATH } });
      assert.equal(r.status, 0, `a check must not fail over its store: ${r.stderr}`);
      return r.stdout;
    },
    kept: () => readdirSync(store).toSorted(),
    plant: (name, daysOld) => {
      mkdirSync(join(store, name), { recursive: true });
      const at = Date.now() / 1000 - daysOld * day;
      utimesSync(join(store, name), at, at);
    },
  };
}

test('the next check finds what this one installed, and the copy is whole and clean', (t) => {
  const r = runner(t), out = join(r.store, '../../out');
  r.run(FIND);
  assert.match(readFileSync(out, 'utf8'), /hit=false/);
  assert.match(r.run(KEEP), /kept for the next check/);
  assert.deepEqual(r.kept(), [REF]);
  assert.equal(readFileSync(join(r.store, REF, '.git/info/exclude'), 'utf8'), '.ready\n', 'our mark is not a change to Bedrock');
  utimesSync(join(r.store, REF), 1, 1);
  rmSync(join(r.store, '../../work/.bedrock'), { recursive: true });
  r.run(FIND);
  assert.match(readFileSync(out, 'utf8'), /hit=true/);
  assert.equal(existsSync(join(r.store, '../../.gitconfig')), false, 'a store of our own adds no line to the machine\'s git settings');
  r.plant('b', 2);
  assert.equal(r.run('ls -t "$SISO_RUNNER_STORE/bedrock"').split('\n')[0], REF, 'a copy that was used counts as new');
});

test('only what nobody used for a day goes, never the four used last, and half copies go too', (t) => {
  const r = runner(t);
  for (const [i, name] of ['b', 'c', 'd', 'e', 'f'].entries()) r.plant(name, i + 2);
  r.plant('.new.dead', 2);
  r.plant('.new.busy', 0);
  r.run(KEEP);
  assert.deepEqual(r.kept(), ['.new.busy', REF, 'b', 'c', 'd'].toSorted());
  rmSync(join(r.store, REF), { recursive: true });
  for (const name of ['g', 'h', 'i', 'j']) r.plant(name, 0.5);
  r.run(KEEP);
  assert.deepEqual(r.kept(), ['.new.busy', REF, 'g', 'h', 'i', 'j'].toSorted(), 'a fifth that was used today may still be in use');
});

test('a full disk, a faster check or a store we may not write to leaves the check green and the store as it was', (t) => {
  const r = runner(t), bin = join(r.store, '../../bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cp'), '#!/bin/sh\necho "No space left on device" >&2; exit 1\n', { mode: 0o755 });
  assert.match(r.run(KEEP, bin), /::notice::/);
  assert.deepEqual(r.kept(), []);
  // Another check finishes its copy between our look and our move.
  writeFileSync(join(bin, 'cp'), `#!/bin/sh\n/bin/cp "$@" || exit 1\nmkdir -p "${r.store}/${REF}/theirs"\n`, { mode: 0o755 });
  assert.match(r.run(KEEP, bin), /::notice::/);
  assert.deepEqual([r.kept(), readdirSync(join(r.store, REF))], [[REF], ['theirs']]);
  rmSync(join(r.store, REF), { recursive: true });
  rmSync(r.store, { recursive: true });
  writeFileSync(r.store, 'not a folder'); // unlike a mode, this stops root too
  assert.equal(r.run(KEEP), '');
});

test("only GitHub's own machines send Bedrock's packages to its cache, and every machine without them installs them", () => {
  const steps = workflow.split(/^ {6}(?=- )/m), when = (holds: string): string => /if: (.+)/.exec(steps.find((s) => s.includes(holds)) ?? '')?.[1] ?? '';
  assert.equal(when('id: bedrock_cache'), "steps.bedrock_store.outputs.hit != 'true' && runner.environment == 'github-hosted'");
  assert.equal(when('cd .bedrock && npm ci'), "steps.bedrock_store.outputs.hit != 'true' && steps.bedrock_cache.outputs.cache-hit != 'true'");
});
