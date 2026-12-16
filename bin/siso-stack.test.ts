import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { main, validateStack, type Choice } from './siso-stack.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';

const live = JSON.parse(readFileSync(join(KIT_ROOT, 'STACK-DECISIONS.json'), 'utf8')) as { dimensions: { id: string; choices: Choice[] }[] };
const clone = (): typeof live => structuredClone(live);
const sink = () => { const o: string[] = []; return { o, write: (s: string) => o.push(s) }; };

describe('the shipped STACK-DECISIONS.json', () => {
  test('GREEN: valid, 14 dimensions D01..D14', () => {
    assert.deepEqual(validateStack(live), []);
    assert.deepEqual(live.dimensions.map((d) => d.id), Array.from({ length: 14 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`));
  });
  test('every dimension has a falsifier on every choice and at least one choice', () => {
    for (const d of live.dimensions) { assert.ok(d.choices.length > 0, d.id); for (const c of d.choices) assert.ok(c.falsifier.length > 10, `${d.id} ${c.pick}`); }
  });
  test('D13 is a local pack of 2 GiB or less and everything in it is CANDIDATE, not measured', () => {
    const d13 = live.dimensions.find((d) => d.id === 'D13');
    const pack = d13?.choices.find((c) => typeof c.ramCapGiB === 'number');
    assert.ok(pack && (pack.ramCapGiB ?? 99) <= 2);
    assert.equal(pack?.status, 'CANDIDATE');
    assert.equal(pack?.grade, 'UNVERIFIED');
  });
  test('the measured rejections the brief names are REJECT: reflink, PGlite, Stryker, Z3', () => {
    const rej = live.dimensions.flatMap((d) => d.choices).filter((c) => c.status === 'REJECT').map((c) => c.pick.toLowerCase()).join('|');
    for (const w of ['reflink', 'pglite', 'stryker', 'z3']) assert.ok(rej.includes(w), w);
  });
  test('the CLI check passes on the shipped file', () => { assert.equal(runTs('bin/siso-stack.ts', ['check']).status, 0); });
});

describe('planted bugs: each rule fires RED', () => {
  const mutate = (f: (s: typeof live) => void): string[] => { const s = clone(); f(s); return validateStack(s); };
  test('RED: 13 dimensions', () => { assert.match(mutate((s) => { s.dimensions.pop(); }).join('\n'), /expected 14 dimensions/); });
  test('RED: a duplicated dimension id', () => { assert.match(mutate((s) => { const d = s.dimensions[1]; if (d) d.id = 'D01'; }).join('\n'), /D01 appears twice/); });
  test('RED: an empty falsifier', () => { assert.match(mutate((s) => { const c = s.dimensions[0]?.choices[0]; if (c) c.falsifier = ' '; }).join('\n'), /"falsifier" is empty/); });
  test('RED: an ADOPT graded UNVERIFIED', () => { assert.match(mutate((s) => { const c = s.dimensions[0]?.choices.find((x) => x.status === 'ADOPT'); if (c) c.grade = 'UNVERIFIED'; }).join('\n'), /ADOPT needs a MEASURED or PRIMARY/); });
  test('RED: a ADOPT graded DERIVED', () => { assert.match(mutate((s) => { const c = s.dimensions[0]?.choices.find((x) => x.status === 'ADOPT'); if (c) c.grade = 'DERIVED'; }).join('\n'), /ADOPT needs/); });
  test('RED: an unknown status', () => { assert.match(mutate((s) => { const c = s.dimensions[0]?.choices[0]; if (c) c.status = 'MAYBE'; }).join('\n'), /status "MAYBE"/); });
  test('RED: a REJECT with no evidence', () => { assert.match(mutate((s) => { const c = s.dimensions.flatMap((d) => d.choices).find((x) => x.status === 'REJECT'); if (c) c.evidence = ''; }).join('\n'), /"evidence" is empty/); });
  test('RED: D13 over the 2 GiB cap', () => { assert.match(mutate((s) => { const c = s.dimensions.find((d) => d.id === 'D13')?.choices.find((x) => typeof x.ramCapGiB === 'number'); if (c) c.ramCapGiB = 8; }).join('\n'), /ramCapGiB must be/); });
  test('RED: D13 with no declared RAM cap', () => { assert.match(mutate((s) => { for (const c of s.dimensions.find((d) => d.id === 'D13')?.choices ?? []) delete c.ramCapGiB; }).join('\n'), /must declare ramCapGiB/); });
  test('RED: a radar candidate naming a dimension that does not exist', () => { assert.match(validateStack(live, ['D99']).join('\n'), /D99/); });
  test('RED: not an object', () => { assert.deepEqual(validateStack([]), ['"dimensions" must be an array']); });
});

describe('CLI', () => {
  test('exit 1 with Fix: and See: on a planted violation; exit 0 once fixed', (t) => {
    const d = makeTmp(t);
    const s = clone();
    const c = s.dimensions[0]?.choices[0];
    if (c) c.falsifier = '';
    put(d, { 's.json': s });
    const e = sink();
    assert.equal(main(['check', '--file', join(d, 's.json'), '--radar', join(d, 'none.json')], sink(), e), 1);
    assert.match(e.o.join(''), /Fix: .*\nSee: /s);
    put(d, { 's.json': live });
    assert.equal(main(['check', '--file', join(d, 's.json'), '--radar', join(d, 'none.json')], sink(), sink()), 0);
  });
  test('exit 2 on a missing file, an unknown command, an unknown flag, an unknown dimension', () => {
    assert.equal(main(['check', '--file', '/nonexistent/x.json'], sink(), sink()), 2);
    assert.equal(main(['wat'], sink(), sink()), 2);
    assert.equal(main(['check', '--wat'], sink(), sink()), 2);
    assert.equal(main(['show', 'D99', '--file', join(KIT_ROOT, 'STACK-DECISIONS.json')], sink(), sink()), 2);
  });
  test('list prints 14 rows and show prints the falsifier', () => {
    const o = sink();
    assert.equal(main(['list', '--file', join(KIT_ROOT, 'STACK-DECISIONS.json'), '--radar', join(KIT_ROOT, 'packages/radar/candidates.json')], o, sink()), 0);
    assert.equal(o.o.join('').trim().split('\n').length, 14);
    const s = sink();
    main(['show', 'D13', '--file', join(KIT_ROOT, 'STACK-DECISIONS.json')], s, sink());
    assert.match(s.o.join(''), /falsifier:/);
  });
});
