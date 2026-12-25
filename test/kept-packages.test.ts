// The packages every job of verify.yml restores: one key for all, made by the step the workflow writes, and saved on main alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ROOT } from '../test-support/harness.ts';
import { makeTmp } from '../test-support/support.ts';

const wf = readFileSync(join(ROOT, '.github/workflows/verify.yml'), 'utf8');
const LOCK = readFileSync(join(ROOT, 'package-lock.json'), 'utf8');
const step = wf.slice(wf.indexOf('      - &nm-key\n')).split('\n').slice(3);
const script = step.slice(0, step.findIndex((l) => !l.startsWith('          '))).map((l) => l.slice(10)).join('\n');

/** What the step says for a repo with this lockfile; null when it is red. */
function keyOf(t: TestContext, lock: string): string | null {
  const dir = makeTmp(t, 'siso-nm-key-');
  writeFileSync(join(dir, 'package-lock.json'), lock);
  const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: join(dir, 'said') } });
  return r.status === 0 ? /^key=([0-9a-f]{64})\n$/.exec(readFileSync(join(dir, 'said'), 'utf8'))?.[1] ?? null : null;
}

test('a release keeps the key; any other change of the lockfile makes a new one, and no lockfile is red', (t) => {
  const version = /^ {2}"version": "([^"]+)"/m.exec(LOCK)?.[1] ?? '', key = keyOf(t, LOCK);
  assert.ok(key !== null && version !== '');
  const released = LOCK.replaceAll(new RegExp(`^( {2}| {6})"version": "${version}"`, 'gm'), '$1"version": "99.0.0"');
  assert.equal(released.split('99.0.0').length, 3, 'a release writes the version in two places');
  assert.equal(keyOf(t, released), key);
  const dep = /"node_modules\/[^"]+": \{\n {6}"version": "[^"]+"/.exec(LOCK)?.[0] ?? '', sum = /"integrity": "[^"]+"/.exec(LOCK)?.[0] ?? '';
  for (const [from, to] of [[dep, dep.replace(/"[^"]+"$/, '"99.0.0"')], [sum, '"integrity": "sha512-x"']] as const) {
    const changed = keyOf(t, LOCK.replace(from, to));
    assert.ok(from !== '' && changed !== null && changed !== key, to);
  }
  assert.equal(keyOf(t, '{'), null);
});

test('every job asks for the packages by that key, and only a push to main saves them', () => {
  const saves = wf.split(/\n(?= {6}- )/).filter((s) => /^ +path: node_modules$/m.test(s));
  assert.equal(saves.length, 2);
  for (const s of saves) assert.match(s, /key: nm-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-24\.22\.3-\$\{\{ steps\.nm_key\.outputs\.key \}\}$/m);
  const saving = saves.filter((s) => !s.includes('uses: actions/cache/restore@'));
  assert.equal(saving.length, 1);
  assert.match(saving[0] ?? '', /^ +- if: github\.event_name == 'push'$/m);
  assert.equal(wf.split('- *nm-cache\n').length, wf.split('- *nm-key\n      - *nm-cache\n').length, 'the key is made before it is used');
});
