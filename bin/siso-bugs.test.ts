import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBugs, hashFixture, parseBugs, runBug, type Bug } from './siso-bugs.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';

const SCRIPT = 'bin/siso-bugs.ts';
const bug = (over: Partial<Bug> = {}): Bug => ({ id: 'BUG-1', description: 'rounding drops a cent', fixture: 'tests/bugs/BUG-1', expected_failure: true, bug: true, ...over });
const FIX = { 'tests/bugs/BUG-1/repro.ts': 'process.stderr.write("cent lost\\n"); process.exit(1);\n', 'tests/bugs/BUG-1/input.json': '{"cents":1}' };

describe('registry schema', () => {
  test('the shipped bugs.json is valid', () => {
    const l = parseBugs(readFileSync(join(KIT_ROOT, 'bugs.json'), 'utf8'));
    assert.ok(l.ok);
    assert.deepEqual(checkBugs(KIT_ROOT, l.ok ? l.value : { schema: 'siso.bugs.v1', bugs: [] }), []);
  });
  test('rejects non-JSON, a wrong schema and a non-array', () => {
    assert.equal(parseBugs('{').ok, false);
    assert.equal(parseBugs('{"schema":"x","bugs":[]}').ok, false);
    assert.equal(parseBugs('{"schema":"siso.bugs.v1","bugs":{}}').ok, false);
  });
  test('RED: every field rule fires on a planted entry', (t) => {
    const d = makeTmp(t);
    put(d, FIX);
    const problems = checkBugs(d, { schema: 'siso.bugs.v1', bugs: [
      { ...bug(), expected_failure: false }, { ...bug({ id: 'BUG-2' }), bug: false }, bug({ description: ' ', id: 'BUG-3' }),
      bug({ id: 'BUG-1' }), bug({ fixture: 'tests/bugs/missing', id: 'BUG-5' }),
    ] }).join('\n');
    assert.match(problems, /"expected_failure" must be true/);
    assert.match(problems, /"bug" must be true/);
    assert.match(problems, /"description" must be a non-empty string/);
    assert.match(problems, /duplicate id/);
    assert.match(problems, /fixture directory tests\/bugs\/missing does not exist/);
  });
  test('GREEN: a clean entry has no problems; a missing repro.ts is one', (t) => {
    const d = makeTmp(t);
    put(d, FIX);
    assert.deepEqual(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [bug()] }), []);
    put(d, { 'tests/bugs/NO-REPRO/readme.txt': 'x' });
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [bug({ id: 'N', fixture: 'tests/bugs/NO-REPRO' })] }).join(), /repro\.ts is missing/);
  });
  test('RED: a fixture edited after its sourceHash was recorded', (t) => {
    const d = makeTmp(t);
    put(d, FIX);
    const entry = bug({ sourceHash: hashFixture(d, 'tests/bugs/BUG-1') });
    assert.deepEqual(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [entry] }), []);
    writeFileSync(join(d, 'tests/bugs/BUG-1/input.json'), '{"cents":2}');
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [entry] }).join(), /fixture changed since sourceHash/);
  });
});

describe('running repros', () => {
  test('reproduces: a repro that still exits non-zero is the expected state', (t) => {
    const d = makeTmp(t);
    put(d, FIX);
    const r = runBug(d, bug());
    assert.equal(r.outcome, 'reproduces');
    assert.equal(r.status, 1);
    assert.match(r.detail, /cent lost/);
  });
  test('XPASS: a repro that now exits 0 means the bug was fixed', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/bugs/BUG-1/repro.ts': 'process.exit(0);\n' });
    assert.equal(runBug(d, bug()).outcome, 'xpass');
  });
  test('a repro killed by a signal is infrastructure, never a reproduction', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/bugs/BUG-1/repro.ts': 'process.kill(process.pid, "SIGKILL");\n' });
    const r = runBug(d, bug());
    assert.equal(r.outcome, 'cannot-run', 'a signal death is infrastructure, not the bug');
    assert.ok(r.status >= 128);
  });
});

describe('CLI', () => {
  const reg = (bugs: Bug[]) => ({ 'bugs.json': { schema: 'siso.bugs.v1', bugs } });
  test('--list prints entries; --check is green on a clean registry', (t) => {
    const d = makeTmp(t);
    put(d, { ...FIX, ...reg([bug()]) });
    const list = runTs(SCRIPT, ['--list', '--root', d]);
    assert.equal(list.status, 0);
    assert.match(list.stdout, /BUG-1\ttests\/bugs\/BUG-1\trounding drops a cent/);
    const check = runTs(SCRIPT, ['--check', '--root', d]);
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /ok, 1 registered bug/);
  });
  test('P12 closed ledger: an entry must name a real test file and a test title in it; a dangling one is red', (t) => {
    const d = makeTmp(t);
    put(d, { 'test/x.test.ts': "test('P99 the cent survives a split', () => {})\n" });
    const closed = (name: string, file = 'test/x.test.ts'): unknown => ({ id: 'A1', description: 'a cent is lost on a split', source: 'audit round 2', closedBy: { test: file, name } });
    assert.deepEqual(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [], closed: [closed('P99 the cent')] }), []);
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [], closed: [closed('P98')] }).join(), /no test in test\/x\.test\.ts has a title containing "P98"/);
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [], closed: [closed('P99', 'test/gone.test.ts')] }).join(), /is not a test file in this repo/);
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [], closed: [closed('P99 the cent'), closed('P99 the cent')] }).join(), /duplicate id/);
    assert.match(checkBugs(d, { schema: 'siso.bugs.v1', bugs: [], closed: [{ id: 'A2' }] }).join(), /"description" must be a non-empty string/);
  });
  test('--check exits 1 with Fix:/See: on a planted problem', (t) => {
    const d = makeTmp(t);
    put(d, reg([bug()]));
    const r = runTs(SCRIPT, ['--check', '--root', d]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not exist\nFix: .*\nSee: bin\/siso-bugs\.ts/);
  });
  test('--run: 0 while the bug reproduces, 1 on XPASS', (t) => {
    const d = makeTmp(t);
    put(d, { ...FIX, ...reg([bug()]) });
    assert.equal(runTs(SCRIPT, ['--run', '--root', d]).status, 0);
    put(d, { 'tests/bugs/BUG-1/repro.ts': 'process.exit(0);\n' });
    const x = runTs(SCRIPT, ['--run', '--root', d]);
    assert.equal(x.status, 1);
    assert.match(x.stderr, /BUG-1 now passes \(XPASS\)/);
  });
  test('--sync-hash records the hash, after which an edit is caught', (t) => {
    const d = makeTmp(t);
    put(d, { ...FIX, ...reg([bug()]) });
    assert.equal(runTs(SCRIPT, ['--sync-hash', 'all', '--root', d]).status, 0);
    assert.match(readFileSync(join(d, 'bugs.json'), 'utf8'), /"sourceHash": "[0-9a-f]{64}"/);
    assert.equal(runTs(SCRIPT, ['--check', '--root', d]).status, 0);
    writeFileSync(join(d, 'tests/bugs/BUG-1/input.json'), '{}');
    assert.equal(runTs(SCRIPT, ['--check', '--root', d]).status, 1);
  });
  test('exit 2 on bad usage, a missing file and unknown ids', (t) => {
    const d = makeTmp(t);
    assert.equal(runTs(SCRIPT, [], { cwd: d }).status, 2);
    assert.equal(runTs(SCRIPT, ['--check', '--root', d]).status, 2);
    put(d, reg([]));
    assert.equal(runTs(SCRIPT, ['--sync-hash', 'NOPE', '--root', d]).status, 2);
    assert.equal(runTs(SCRIPT, ['--wat']).status, 2);
  });
});
