// A repo that has an AGENTS.md before the kit comes in keeps it: its own words first, the kit's section below, held to the byte.
//   TZ=UTC node --test packages/kit/guide.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { init, kitFindings, readLock, sync } from './kit.ts';
import { checkLaws } from './laws.ts';

const params = { name: 'guide', role: 'client', liveHosts: [], trunks: [], owners: [] } as const;
const MINE = '# Quay\n\nBoats, by the hour. Your code goes in `own/`.\n';
const guide = (dir: string): string => readFileSync(join(dir, 'AGENTS.md'), 'utf8');
function withGuide(t: TestContext, text = MINE): string {
  const dir = makeTmp(t, 'guide');
  put(dir, { 'AGENTS.md': text });
  init(dir, params, { git: false });
  return dir;
}
const told = (dir: string): string => {
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  return kitFindings(dir, lock).map((f) => `${f.message} ${f.fix}`).join('\n');
};
const found = (dir: string): (string | number)[][] => {
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  return kitFindings(dir, lock).map((f) => [f.rule, f.file, f.line]);
};

test('the repo\'s own guide stays first, the kit\'s section stands below, and both fit the limit', (t) => {
  const dir = withGuide(t), text = guide(dir);
  assert.ok(text.startsWith(`${MINE}\n<!-- siso-kit`), text.slice(0, 200));
  assert.match(text, /## Bedrock's Agent Kit\n[\s\S]*npm run verify[\s\S]*<!-- siso-kit: end -->\n$/);
  assert.deepEqual([found(dir), checkLaws(dir)], [[], []]);
  put(dir, { 'AGENTS.md': text.replace('Boats', 'Bikes') });
  assert.deepEqual(found(dir), [], 'the repo writes its own part');
  assert.deepEqual(sync(dir).updated, []);
  assert.match(guide(dir), /^# Quay\n\nBikes/);
});

test('a changed, doubled or missing section is found where it is, and sync puts it back without touching the rest', (t) => {
  const dir = withGuide(t), text = guide(dir), rule = text.split('\n').findIndex((l) => l.includes('A skip is red')) + 1;
  put(dir, { 'AGENTS.md': text.replace('A skip is red', 'A skip is fine') });
  assert.deepEqual(found(dir), [['kit/drift', 'AGENTS.md', rule]]);
  assert.match(told(dir), /^AGENTS\.md differs from .* sync \. --force to restore it\.$/);
  assert.deepEqual(sync(dir).kept, ['AGENTS.md'], 'an edited section waits for --force, like any kit file');
  assert.deepEqual([sync(dir, true).updated, guide(dir)], [['AGENTS.md'], text]);
  put(dir, { 'AGENTS.md': `${text}\n${text.slice(text.indexOf('<!--')).replace('A skip is red', 'A skip is fine')}` });
  assert.deepEqual(found(dir).map(([r]) => r), ['kit/drift']);
  put(dir, { 'AGENTS.md': MINE });
  assert.deepEqual(found(dir).map(([r]) => r), ['kit/missing']);
  assert.match(told(dir), /^the kit's section of AGENTS\.md is kit-owned and missing\. run node \.agents\/siso-kit\.ts sync \.$/);
  sync(dir);
  assert.equal(guide(dir), text);
  put(dir, { 'AGENTS.md': text.slice(text.indexOf('<!-- siso-kit')) });
  assert.deepEqual(found(dir), [], 'a repo that drops its own words still has the kit\'s');
});

test('a repo without a guide, or with an empty one, gets the kit\'s whole page as before', (t) => {
  const dir = withGuide(t, '\n');
  assert.ok(guide(dir).startsWith('# guide\n\nStamped by siso-kit'));
  assert.deepEqual(found(dir), []);
});
