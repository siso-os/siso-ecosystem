// SPDX-License-Identifier: MIT
// Catches: a kept pass that answers for another input, rule or toolchain, one that is torn or red, and one that nobody signed. It needs no
// recorder, so it runs on every machine.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sha256 } from './inputs.ts';
import type { Input } from './inputs.ts';
import { keep, keptIn, recordOf, stands, toolchainOf } from './kept.ts';
import type { By, Kept } from './kept.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-kept-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const BY: By = { rule: sha256('rule'), toolchain: sha256('toolchain') }, INPUTS: readonly Input[] = [['O', '/a'], ['O', '/b']];
const now = recordOf(true, INPUTS, ['one', 'two']);
const kept = (by?: By): Kept => {
  keep(dir, 'k', INPUTS, ['one', 'two'], by);
  const read = keptIn(dir, 'k');
  assert.ok(read !== null);
  return read;
};

test('a kept pass stands for the same input, rule and toolchain, and for no other', () => {
  const pass = kept(BY);
  assert.deepEqual([pass.rule, pass.toolchain], [BY.rule, BY.toolchain]);
  assert.equal(stands(pass, now, BY), true);
  assert.equal(stands(pass, recordOf(true, INPUTS, ['one', 'three']), BY), false, 'an input changed');
  assert.equal(stands(pass, now, { ...BY, rule: sha256('another rule') }), false);
  assert.equal(stands(pass, now, { ...BY, toolchain: sha256('another toolchain') }), false);
});

test('a pass that is red, was not all read, looked at nothing or was signed by nobody stands for nothing, though all else is the same', () => {
  const pass = kept(BY), red = recordOf(false, INPUTS, ['one', 'two']);
  assert.equal(stands({ ...pass, record: red }, red, BY), false, 'red');
  for (const states of [[null, 'two'], ['one', null]]) {
    const torn = recordOf(true, INPUTS, states);
    assert.equal(stands({ ...pass, record: torn }, torn, BY), false, JSON.stringify(states));
  }
  assert.equal(stands({ ...pass, inputs: [], record: '01' }, '01', BY), false, 'looked at nothing');
  assert.equal(stands(kept(), now, { rule: '', toolchain: '' }), false, 'nobody');
  writeFileSync(join(dir, 'k.json'), JSON.stringify({ inputs: INPUTS, record: now, rule: 1 }));
  const odd = keptIn(dir, 'k');
  assert.deepEqual([odd?.rule, odd?.toolchain], ['', '']);
});

test('the toolchain is this node and the recorder, byte for byte', () => {
  const recorder = join(dir, 'recorder');
  writeFileSync(recorder, 'one');
  const one = toolchainOf(recorder);
  assert.equal(one, sha256(JSON.stringify([process.version, process.arch, sha256('one')])));
  writeFileSync(recorder, 'two');
  assert.notEqual(toolchainOf(recorder), one);
});
