import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, runTs } from '../test-support/support.ts';
import { DEFAULT_MAX_BYTES, extractFailureWindow, FAILURE_RE, MAX_LINE_BYTES, spillPathFor } from '../bin/siso-log-extract.ts';
import { capToolOutput, isSourceRead, runHook, type HookPayload } from '../.agents/hooks/tool-output-cap.ts';

// ---- a realistic noisy CI log: 4,200 lines, ~200 KB, three planted failures at lines 42, 1200 and 3800 ----------------
const PLANTED: Readonly<Record<number, string>> = {
  42: '  FAIL  packages/billing/invoice.test.ts > rounds minor units: AssertionError: expected 1999 to equal 2000',
  1200: 'Error: connect ECONNREFUSED 127.0.0.1:5432 at TCPConnectWrap.afterConnect (node:net:1611:16)',
  3800: 'Unhandled exception: TypeError: Cannot read properties of undefined (reading \'roomId\') at keeper.ts:88',
};
const TOTAL = 4200;
const noise = (i: number): string => {
  const mod = ['billing', 'keeper', 'relay', 'contract', 'platform', 'streaming', 'board'][i % 7];
  const ms = (i * 37) % 900;
  switch (i % 5) {
    case 0: return `10:${String(i % 60).padStart(2, '0')}Z PASS ${mod}/case-${i}.test.ts (${ms} ms)`;
    case 1: return `  fetching chunk ${i}/${TOTAL} ${'#'.repeat(i % 12)}${'.'.repeat(12 - (i % 12))} ${i % 100}%`;
    case 2: return `[${mod}] debug: cache hit ${(i * 2654435761 >>> 0).toString(16).padStart(8, '0')} ok ${ms}ms`;
    case 3: return `info | ${mod} | tick ${i} | rooms=${i % 40} queued=${i % 5} drift=0.00`;
    default: return `    at async ${mod}/${i}.ts:${i % 400}:${i % 70} (cached, ${ms} ms)`;
  }
};
const buildLog = (): string => {
  const lines: string[] = [];
  for (let i = 1; i <= TOTAL; i++) lines.push(PLANTED[i] ?? noise(i));
  return `${lines.join('\n')}\n`;
};
const lineOf = (log: string, n: number): string => log.split('\n')[n - 1] ?? '';
const keeps = (text: string, lines: readonly string[]): string[] => lines.filter((l) => !text.split('\n').includes(l));

test('fixture is a real-sized noisy log and the noise never trips the failure regex', () => {
  const log = buildLog();
  assert.ok(Buffer.byteLength(log) >= 190 * 1024 && Buffer.byteLength(log) <= 215 * 1024, `fixture is ${Buffer.byteLength(log)} B`);
  const hits = log.split('\n').map((l, i) => (FAILURE_RE.test(l) ? i + 1 : 0)).filter(Boolean);
  assert.deepEqual(hits, [42, 1200, 3800]);
});

test('extractFailureWindow: >= 10x smaller, <= 8 KB, all 3 failing lines verbatim, full log spilled intact', (t) => {
  const log = buildLog();
  const dir = makeTmp(t, 'logx');
  const spillPath = join(dir, 'spill', 'full.log');
  const r = extractFailureWindow(log, { spillPath });
  assert.equal(r.trimmed, true);
  assert.ok(r.outBytes <= 8192, `out ${r.outBytes} B`);
  assert.equal(r.outBytes, Buffer.byteLength(r.text));
  assert.ok(r.ratio >= 10, `ratio ${r.ratio.toFixed(1)}x`);
  assert.deepEqual(r.failureLines, [42, 1200, 3800]);
  assert.deepEqual(keeps(r.text, [42, 1200, 3800].map((n) => lineOf(log, n))), [], 'every failing line is kept verbatim');
  // ±3 lines of context around each failure
  for (const n of [42, 1200, 3800]) for (let d = -3; d <= 3; d++) assert.ok(r.text.split('\n').includes(lineOf(log, n + d)), `line ${n + d} (context of ${n})`);
  // first 10 lines and last 15 lines survive
  for (let n = 1; n <= 10; n++) assert.ok(r.text.split('\n').includes(lineOf(log, n)), `head line ${n}`);
  for (let n = TOTAL - 14; n <= TOTAL; n++) assert.ok(r.text.split('\n').includes(lineOf(log, n)), `tail line ${n}`);
  // the full log is on disk byte for byte, and the header names exactly where, with the line range
  assert.equal(readFileSync(spillPath, 'utf8'), log);
  assert.ok(r.text.split('\n')[0]?.includes(`full log: ${spillPath} (lines 1-${TOTAL})`), r.text.split('\n')[0]);
  assert.equal(r.spillPath, spillPath);
  // omission markers state which lines were dropped
  assert.match(r.text, /… \[\d+ line\(s\) omitted: 11-38\] …/);
});

test('planted-fault proof: the keep-check catches the two obvious wrong designs (head-only cut, regex that matches nothing)', () => {
  const log = buildLog();
  const failing = [42, 1200, 3800].map((n) => lineOf(log, n));
  const headCut = log.slice(0, 8192);
  assert.deepEqual(keeps(headCut, failing).length, 2, 'a plain 8 KB head cut loses failures 1200 and 3800');
  // a "mutant" window with only the head and tail (context/failure matching disabled) also loses them
  const lines = log.split('\n');
  const mutant = [...lines.slice(0, 10), ...lines.slice(-16)].join('\n');
  assert.ok(keeps(mutant, failing).length >= 2);
  // and the real extractor passes the same check
  assert.deepEqual(keeps(extractFailureWindow(log).text, failing), []);
});

test('overlapping failure windows are merged, not duplicated', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => noise(i + 1));
  lines[1000] = 'FAIL first';
  lines[1002] = 'FAIL second two lines later';
  lines[1003] = 'AssertionError: third right after';
  const r = extractFailureWindow(`${lines.join('\n')}\n`, { maxBytes: 4096 });
  const kept = r.text.split('\n');
  for (const l of ['FAIL first', 'FAIL second two lines later', 'AssertionError: third right after']) assert.equal(kept.filter((k) => k === l).length, 1);
  const bodyLines = kept.filter((l) => !l.startsWith('…') && !l.startsWith('[siso-log-extract'));
  assert.equal(new Set(bodyLines).size, bodyLines.length, 'no line appears twice');
  assert.equal(kept.filter((l) => l.startsWith('… [')).length, 2, 'head | window | tail leaves two gaps');
});

test('the cap holds under a failure flood, a giant line and a tiny cap; earliest failures win', () => {
  const flood = `${Array.from({ length: 5000 }, (_, i) => `FAIL case-${i} AssertionError: expected ${i}`).join('\n')}\n`;
  const r = extractFailureWindow(flood, { maxBytes: 2048 });
  assert.ok(r.outBytes <= 2048);
  assert.ok(r.text.includes('FAIL case-0 AssertionError: expected 0'));
  const giant = `${noise(1)}\nERROR ${'x'.repeat(100_000)}\n${noise(2)}\n`;
  const g = extractFailureWindow(giant, { maxBytes: 4096 });
  assert.ok(g.outBytes <= 4096);
  assert.ok(g.text.includes(`line cut at ${MAX_LINE_BYTES} B`));
  const tiny = extractFailureWindow(buildLog(), { maxBytes: 600 });
  assert.ok(tiny.outBytes <= 600, `tiny cap ${tiny.outBytes} B`);
});

test('safety: --no-trim, an edit-target source file and an under-cap log are returned byte for byte', (t) => {
  const log = buildLog();
  for (const opt of [{ noTrim: true }, { editTarget: true }] as const) {
    const r = extractFailureWindow(log, opt);
    assert.equal(r.text, log);
    assert.equal(r.trimmed, false);
    assert.equal(r.spillPath, null);
  }
  assert.equal(extractFailureWindow(log, { noTrim: true }).reason, 'no-trim');
  assert.equal(extractFailureWindow(log, { editTarget: true }).reason, 'edit-target');
  const small = 'a\nFAIL b\nc\n';
  assert.deepEqual([extractFailureWindow(small).text, extractFailureWindow(small).reason], [small, 'under-cap']);
  // no spill file is written for an untouched log
  const dir = makeTmp(t, 'logx');
  extractFailureWindow(log, { noTrim: true, spillPath: join(dir, 'no.log') });
  assert.equal(existsSync(join(dir, 'no.log')), false);
});

test('CLI: stdin and --file, --max-bytes, --spill-dir (deterministic path), --json, --no-trim, --edit-target', (t) => {
  const log = buildLog();
  const dir = makeTmp(t, 'logx');
  const viaStdin = runTs('bin/siso-log-extract.ts', ['--spill-dir', dir], { input: log });
  assert.equal(viaStdin.status, 0, viaStdin.stderr);
  assert.ok(Buffer.byteLength(viaStdin.stdout) <= DEFAULT_MAX_BYTES + 1);
  const spill = spillPathFor(dir, log);
  assert.ok(viaStdin.stdout.includes(spill));
  assert.equal(readFileSync(spill, 'utf8'), log);
  for (const n of [42, 1200, 3800]) assert.ok(viaStdin.stdout.includes(lineOf(log, n)));

  const file = join(dir, 'in.log');
  writeFileSync(file, log);
  const json = runTs('bin/siso-log-extract.ts', ['--file', file, '--max-bytes', '3000', '--json']);
  const parsed = JSON.parse(json.stdout) as { outBytes: number; ratio: number; failureLines: number[]; trimmed: boolean };
  assert.ok(parsed.outBytes <= 3000 && parsed.ratio >= 50 && parsed.trimmed);
  assert.deepEqual(parsed.failureLines, [42, 1200, 3800]);

  assert.equal(runTs('bin/siso-log-extract.ts', ['--file', file, '--no-trim']).stdout, log);
  assert.equal(runTs('bin/siso-log-extract.ts', ['--file', file, '--edit-target']).stdout, log);
  const bad = runTs('bin/siso-log-extract.ts', ['--max-bytes', 'lots'], { input: 'x' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /non-negative integer/);
});

// ---- hooks/tool-output-cap.ts -------------------------------------------------------------------------------------
const bashPayload = (command: string, stdout: string): HookPayload => ({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '' } });

test('hook: a 200 KB Bash result is capped to <= 8 KB with every failure kept and the rest spilled', (t) => {
  const log = buildLog();
  const spillDir = makeTmp(t, 'logx');
  const r = capToolOutput(bashPayload('npm test', log), { spillDir });
  assert.equal(r.why, 'capped');
  assert.ok(r.updated !== null && Buffer.byteLength(r.updated) <= 8192);
  assert.deepEqual(keeps(r.updated ?? '', [42, 1200, 3800].map((n) => lineOf(log, n))), []);
  assert.equal(readFileSync(spillPathFor(spillDir, log), 'utf8'), log);
  const out = JSON.parse(runHook(JSON.stringify(bashPayload('npm test', log)), { spillDir })) as { hookSpecificOutput: { hookEventName: string; updatedToolOutput: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(Buffer.byteLength(out.hookSpecificOutput.updatedToolOutput) <= 8192);
});

test('hook: never caps a source read, --no-trim, a non-Bash tool, short output, or garbage input; accepts a string response', (t) => {
  const log = buildLog();
  const spillDir = makeTmp(t, 'logx');
  for (const cmd of ['cat src/keeper.ts', 'head -n 400 packages/a/b.py', "sed -n '1,500p' apps/box/run.rs", 'tail apps/x.go', 'cat a.ts | head']) {
    assert.equal(capToolOutput(bashPayload(cmd, log), { spillDir }).why, 'source-read', cmd);
  }
  assert.equal(isSourceRead('npm test 2>&1 | tail -n 50'), false);
  assert.equal(isSourceRead('cat build.log'), false);
  assert.equal(capToolOutput(bashPayload('npm test --no-trim', log), { spillDir }).why, 'no-trim');
  assert.equal(capToolOutput({ tool_name: 'mcp__x__y', tool_input: {}, tool_response: log }, { spillDir }).why, 'not-bash');
  assert.equal(capToolOutput(bashPayload('echo hi', 'hi\n'), { spillDir }).why, 'under-cap');
  assert.equal(capToolOutput({ tool_name: 'Bash', tool_input: { command: 'x' } }, { spillDir }).why, 'no-output');
  assert.equal(capToolOutput({ tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: log }, { spillDir }).why, 'capped');
  assert.equal(runHook('{not json', { spillDir }), '');
  assert.equal(runHook('null', { spillDir }), '');
});

test('hook as a process: JSON in on stdin, JSON out on stdout, exit 0 even on garbage', (t) => {
  const spillDir = makeTmp(t, 'logx');
  const run = (input: string) => spawnSync(process.execPath, [join(KIT_ROOT, '.agents/hooks/tool-output-cap.ts')], { encoding: 'utf8', input, env: { ...process.env, SISO_SPILL_DIR: spillDir } });
  const ok = run(JSON.stringify(bashPayload('npm test', buildLog())));
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(Buffer.byteLength((JSON.parse(ok.stdout) as { hookSpecificOutput: { updatedToolOutput: string } }).hookSpecificOutput.updatedToolOutput) <= 8192);
  const junk = run('garbage');
  assert.deepEqual([junk.status, junk.stdout], [0, '']);
});
