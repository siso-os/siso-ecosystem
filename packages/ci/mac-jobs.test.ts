// GitHub's free plan runs five Macs at once for all of siso-os, and often starts none: on 28 and 29 Dec 2026 eleven runs were red for that alone.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const FLOWS = new URL('../../.github/workflows/', import.meta.url);
const ELSEWHEN = "github.event_name != 'push' && (github.event_name != 'pull_request' || startsWith(github.head_ref, 'release/'))";

/** The jobs of a workflow that ask for a Mac, or plan one, and do so for a push or an ordinary pull request. */
function waitsForAMac(flow: string): string[] {
  const text = flow.replaceAll(/(^|\s)#.*$/gm, '$1').replaceAll(/[ \t]+$/gm, '');
  const jobs = text.slice(text.indexOf('\njobs:\n') + 6).split(/\n(?= {2}[\w-]+:\n)/).filter((j) => /^ {2}[\w-]+:\n/.test(j) && /\bmacos-\d/.test(j));
  const byHand = !/^ {2}(?:push|pull_request|merge_group):/m.test(text.slice(0, text.indexOf('\njobs:\n')));
  return byHand ? [] : jobs.filter((j) => !j.includes(`\n    if: ${ELSEWHEN}\n`)).map((j) => /^ {2}([\w-]+):/.exec(j)?.[1] ?? '');
}

test('neither a pull request nor a push to main waits for a Mac', () => {
  const files = readdirSync(FLOWS).filter((f) => f.endsWith('.yml')), texts = files.map((f) => readFileSync(new URL(f, FLOWS), 'utf8'));
  assert.deepEqual(files.flatMap((f, i) => waitsForAMac(texts[i] ?? '').map((j) => `${f} ${j}`)), []);
  assert.ok(texts.filter((t) => t.includes(ELSEWHEN)).length >= 4, 'and the Macs are still asked for elsewhere');
});

test('PLANTED: a Mac job without the condition is named; one that only a person starts is not', () => {
  const flow = (on: string, cond: string): string => `on:\n  ${on}:\njobs:\n  linux:\n    runs-on: ubuntu-24.04\n  mac:\n${cond}    runs-on: macos-15\n`;
  assert.deepEqual(waitsForAMac(flow('push', '')), ['mac']);
  assert.deepEqual(waitsForAMac(flow('pull_request', "    if: github.event_name != 'pull_request'\n")), ['mac']);
  assert.deepEqual(waitsForAMac(flow('push', `    if: ${ELSEWHEN}\n`)), []);
  assert.deepEqual(waitsForAMac(flow('workflow_dispatch', '')), []);
});
