import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  PRIMITIVES, UNIVERSAL_CLASSES, checkOssFence, readDenyList, runScarPromote, scaffoldAstGrepRule, scanScarsForPromotion, type ScarRow,
} from './index.ts';

const DENY = ['Marrowgate Partners', 'Velkhorn', 'Bo'];
const BEDROCK = { ruleIds: ['ban-empty-catch', 'scar-034-ignored-git-push-failure'] };
const scan = (scars: unknown): readonly ScarRow[] => {
  const r = scanScarsForPromotion({ scars }, BEDROCK);
  assert.ok(r.ok);
  return r.value;
};
const one = (scar: Readonly<Record<string, unknown>>): ScarRow => {
  const [row] = scan([{ id: 'X-1', title: 'Something broke', ...scar }]);
  assert.ok(row);
  return row;
};

test('a bad scar of a universal class that nothing guards is promoted, declared or read from its title', () => {
  const declared = one({ severity: 'P0', universalClass: 'tls-env-check-disabled' });
  assert.deepEqual([declared.verdict, declared.classFrom, declared.hasRule], ['promote', 'declared', true]);
  const read = one({ severity: 'sev-0', title: 'Polling timer runs pile up when the API is slow' });
  assert.deepEqual([read.verdict, read.universalClass, read.classFrom], ['promote', 'interval-overlaps-itself', 'title']);
  const fresh = one({ priority: 'High', universalClass: 'clock-skew-lockout' });
  assert.deepEqual([fresh.verdict, fresh.hasRule], ['promote', false]);
});

test('a rule or a primitive that is there guards the class; take it away and the scar is promoted', () => {
  assert.equal(one({ severity: 'P0', universalClass: 'empty-catch' }).guard, 'ban-empty-catch');
  assert.equal(one({ astGrepRule: 'scar-034-ignored-git-push-failure' }).verdict, 'guarded');
  assert.equal(one({ severity: 'P0', astGrepRule: 'scar-999-not-there', universalClass: 'tls-env-check-disabled' }).verdict, 'promote');
  const sent = { id: 'X-1', title: 'The same message was sent twice after a timeout', severity: 'critical' };
  assert.equal(one(sent).guard, 'packages/contract/resilience/external-write-guard.ts');
  const without = scanScarsForPromotion([sent], { ...BEDROCK, primitives: [] });
  assert.ok(without.ok);
  assert.deepEqual(without.value.map((r) => [r.verdict, r.universalClass]), [['promote', 'one-shot-auto-retry']]);
});

test('no scar is dropped in silence: minor, local, unrated and malformed ones say so', () => {
  assert.deepEqual(scan([
    { id: 'A', title: 'Disk full', severity: 'low' }, { id: 'B', title: 'Our price list was wrong', severity: 'P0' },
    { id: 'C', title: 'TLS check disabled by env' },
    { id: 'D' }, 7, { id: 'E', title: 'x', severity: 'P0', universalClass: 'Not A Class' },
  ]).map((r) => `${r.id} ${r.verdict}`), ['A minor', 'B local', 'C unrated', 'D malformed', 'row 5 malformed', 'E malformed']);
  assert.equal(scanScarsForPromotion({ rows: [] }, BEDROCK).ok, false);
  assert.equal(scanScarsForPromotion([], { ruleIds: [] }).ok, false);
});

test('every class of a primitive can be read from some title list entry, and ids are unique', () => {
  const ids = UNIVERSAL_CLASSES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(PRIMITIVES.flatMap((p) => p.classes).filter((c) => !ids.includes(c)), []);
});

test('the scaffold is the same every time, and says nothing of the scar it came from', () => {
  const make = () => scaffoldAstGrepRule({ universalClass: 'async-foreach-dropped', denyTerms: DENY });
  const a = make();
  assert.ok(a.ok);
  assert.deepEqual(a, make());
  assert.deepEqual(a.value.files.map((f) => f.path), [
    'rules/universal-async-foreach-dropped.yml', 'rule-tests/universal-async-foreach-dropped-test.yml', 'scars/universal-async-foreach-dropped.json',
  ]);
});

test('no scaffold without a deny list, a rule with examples, or a proper class', () => {
  const why = (input: Parameters<typeof scaffoldAstGrepRule>[0]): string => { const r = scaffoldAstGrepRule(input); assert.ok(!r.ok); return r.error; };
  assert.match(why({ universalClass: 'tls-env-check-disabled', denyTerms: [' '] }), /needs a deny list/);
  assert.match(why({ universalClass: 'clock-skew-lockout', denyTerms: DENY }), /no rule is known/);
  assert.match(why({ universalClass: '../../x', denyTerms: DENY }), /kebab-case/);
  const noBad = { pattern: 'x()', message: 'm', bad: [], good: ['y()'] };
  assert.match(why({ universalClass: 'clock-skew-lockout', denyTerms: DENY, rule: noBad }), /at least one bad/);
});

test('planted: a name, an address, a host, a mail, a home folder and a key are refused, and the report does not repeat them', () => {
  // Put together here, so that this file itself carries nothing the repo's own check refuses.
  const key = `ghp_${'a1B2'.repeat(10)}`, mesh = [100, 64, 3, 9].join('.'), mail = ['ann', 'acme-shop.com'].join('@');
  const planted: readonly (readonly [string, string])[] = [
    ['private-term', 'velkhornLogin()'], ['private-term', 'marrow_gate.partners'], ['private-term', 'call(bo)'], ['address', `connect('${mesh}')`],
    ['address', "connect('10.1.2.3')"], ['host', "fetch('https://api.acme-shop.com/x')"], ['host', 'box.tail1234.ts.net'], ['email', `to('${mail}')`],
    ['personal-path', ['', 'Users', 'ann', 'x'].join('/')], ['secret', key],
  ];
  for (const [rule, text] of planted) {
    const spec = { pattern: 'x()', message: 'Do not.', bad: [text], good: ['y()'] };
    const r = scaffoldAstGrepRule({ universalClass: 'clock-skew-lockout', denyTerms: DENY, rule: spec });
    assert.ok(!r.ok && r.error.includes(rule), `${rule}: ${text}`);
    assert.ok(!r.error.includes(text), 'the report repeats what it refused');
  }
  assert.deepEqual(checkOssFence([{ path: 'rules/velkhorn.yml', text: '' }], DENY).map((f) => f.rule), ['private-term']);
  assert.deepEqual(checkOssFence([{ path: 'a', text: "get('https://api.example.com', '192.0.2.4', 'a@example.org', 'about the box')" }], DENY), []);
  assert.deepEqual(readDenyList('# names\n\nVelkhorn \n'), ['Velkhorn']);
});

/** A small Bedrock of its own: two rules and one primitive. The live rules change with other work, and this test must not. */
function smallBedrock(t: TestContext): string {
  const root = makeTmp(t, 'bedrock');
  for (const f of ['packages/lint/ast-grep/rules/ban-empty-catch.yml', 'packages/lint/ast-grep/rules/scar-034-ignored-git-push-failure.yml',
    'packages/contract/resilience/external-write-guard.ts']) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), '');
  }
  return root;
}
function run(args: readonly string[]): { code: number; out: string; err: string } {
  const out: string[] = [], err: string[] = [];
  const code = runScarPromote(args, { out: (l) => { out.push(l); }, err: (l) => { err.push(l); }, env: { PATH: process.env['PATH'] } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('the command: every rule that comes with a class is proved by ast-grep, written once, and never written over', (t) => {
  const repo = makeTmp(t), bedrock = smallBedrock(t), out = join(repo, 'out'), deny = join(repo, 'deny.txt');
  const classes = UNIVERSAL_CLASSES.filter((c) => c.rule !== undefined).map((c) => c.id);
  writeFileSync(deny, DENY.join('\n'));
  const scars = classes.map((universalClass, i) => ({ id: `VELKHORN-${i}`, title: 'Velkhorn login broke', severity: 'P0', universalClass }));
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ scars }));
  assert.equal(run(['--repo', repo, '--bedrock', bedrock]).code, 0);
  assert.equal(run(['--repo', repo, '--bedrock', bedrock, '--check']).code, 1);
  assert.match(run(['--repo', repo, '--bedrock', bedrock, '--out', out]).err, /needs --deny-file/);
  assert.equal(existsSync(out), false);
  const made = run(['--repo', repo, '--bedrock', bedrock, '--out', out, '--deny-file', deny]);
  assert.deepEqual([made.code, made.err, made.out.match(/^wrote /gm)?.length], [0, '', classes.length * 3]);
  assert.doesNotMatch(readFileSync(join(out, `scars/universal-${classes[0]}.json`), 'utf8'), /velkhorn/i);
  const again = run(['--repo', repo, '--bedrock', bedrock, '--out', out, '--deny-file', deny]);
  assert.deepEqual([again.code, /there already/.test(again.err)], [1, true]);
});

test('the command takes the rules and the primitives of the Bedrock it is given', (t) => {
  const repo = makeTmp(t), bedrock = smallBedrock(t);
  const row = (id: string, universalClass: string): Readonly<Record<string, string>> => ({ id, title: 'x', severity: 'P0', universalClass });
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ scars: [
    row('A', 'empty-catch'), row('B', 'one-shot-auto-retry'), row('C', 'stale-socket-teardown'), row('D', 'handrolled-retry-loop'),
  ] }));
  const r = run(['--repo', repo, '--bedrock', bedrock, '--check']);
  assert.deepEqual([r.code, r.err, r.out.split('\n')], [1, '', [
    'promote   C  nothing guards stale-socket-teardown yet', 'promote   D  nothing guards handrolled-retry-loop yet', '4 scars, 2 guarded, 2 to promote',
  ]]);
  assert.match(run(['--repo', repo, '--json', '--bedrock', bedrock]).out, /"schema": "siso\.scar-promote\/1"/);
});

test('wrong use is exit 2', (t) => {
  const repo = makeTmp(t), bedrock = smallBedrock(t);
  assert.deepEqual([run(['--nope']).code, run(['--repo', repo, '--bedrock', bedrock]).code], [2, 2]);
  writeFileSync(join(repo, 'SCARS.json'), '[]');
  assert.equal(run(['--repo', repo, '--bedrock', repo]).code, 2, 'a Bedrock without rules must not read as one that guards nothing');
});

test('a repo says which folders are its own, and no row has to be rated by hand', () => {
  const at = (id: string, file: string, title = 'A thing went wrong') => ({ id, title, plant: { file, search: 'a', replace: 'b' } });
  const rows = [at('A-1', 'shop/own/menu.ts'), at('A-2', 'server/sessions.ts'), at('A-3', 'shop/own/pay.ts', 'A customer was charged twice'),
    { id: 'A-4', title: 'No planted file' }];
  const bedrock = { ruleIds: ['some-rule'], primitives: [] };
  const verdicts = (scars: unknown, own?: readonly string[]) => {
    const scan = scanScarsForPromotion(scars, bedrock, own);
    assert.ok(scan.ok);
    return scan.value.map((r) => r.verdict);
  };
  assert.deepEqual(verdicts({ scars: rows }), ['unrated', 'unrated', 'unrated', 'unrated']);
  // A mistake anybody can make stays one, even in the product's own folder.
  assert.deepEqual(verdicts({ scars: rows }, ['shop/own/']), ['local', 'candidate', 'promote', 'unrated']);
  assert.deepEqual(verdicts({ scars: rows, own: ['shop/own/'] }), ['local', 'candidate', 'promote', 'unrated']);
  // An empty prefix must not turn every row into the product's own.
  assert.deepEqual(verdicts({ scars: rows }, ['']), ['unrated', 'unrated', 'unrated', 'unrated']);
  assert.equal(scanScarsForPromotion({ scars: rows, own: 'shop/' }, bedrock).ok, false);
});
