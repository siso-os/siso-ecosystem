import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/harness.ts';
import { oldTools } from './old-tools.ts';

test('a box whose image has another list says so in one line; the same list, no list and no image say nothing', (t) => {
  const root = makeTmp(t, 'old-tools'), kept = join(root, 'list');
  assert.equal(oldTools(root, kept), null);
  writeFileSync(kept, 'aaaa\n');
  assert.equal(oldTools(root, kept), null, 'a repo without a list');
  mkdirSync(join(root, '.github'));
  const list = (id: string): void => { writeFileSync(join(root, '.github', 'ci-tools.sh'), `[ "$1" = id ] && echo ${id}\n`); };
  list('aaaa');
  assert.equal(oldTools(root, kept), null);
  list('bbbb');
  const line = oldTools(root, kept) ?? '';
  assert.match(line, /^this box has the tools of list aaaa, and this commit's \.github\/ci-tools\.sh is bbbb: .*siso-ci-box bake/);
  assert.doesNotMatch(line, /\n/);
  list('');
  assert.match(oldTools(root, kept) ?? '', / is unreadable: /);
});
