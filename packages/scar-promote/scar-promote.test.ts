import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { makeTmp } from '../../test-support/support.ts';
import {
  PRIMITIVES, UNIVERSAL_CLASSES, checkOssFence, cleanRoomScrub, evaluateLessonCorpus, graduateLesson,
  isProvenProductionScar, lessonFromScar, readDenyList, runScarPromote, scaffoldAstGrepRule,
  scanScarsForPromotion, type ScarRow,
} from './index.ts';
import { MIN_GRADUATION_FILES, parseLesson } from '../gates/index.ts';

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

test('siso.scars/1 production scars (machineGuard + plant, no severity) promote as proven-scar instead of unrated', () => {
  const bedrock = { ruleIds: ['ban-empty-catch'], primitives: [] };
  const rows = [
    {
      id: 'SCAR-101',
      title: 'Webhook handler accepted payload without HMAC signature verification',
      machineGuard: 'packages/api/webhook.test.ts',
      safeToDeleteWhen: 'Framework middleware verifies HMAC signatures before routing.',
      plant: { file: 'packages/api/webhook.ts', search: 'verifyHmac(req)', replace: 'true' },
    },
    {
      id: 'SCAR-102',
      title: 'Custom order state machine skipped reconciliation',
      machineGuard: 'packages/orders/reconcile.test.ts',
      safeToDeleteWhen: 'State machine compiler enforces terminal transitions.',
      plant: { file: 'packages/orders/reconcile.ts', search: 'reconcile()', replace: '' },
    },
    {
      id: 'SCAR-103',
      title: 'Cosmetic spacing typo with machineGuard and explicit minor severity',
      severity: 'low',
      machineGuard: 'packages/ui/spacing.test.ts',
      plant: { file: 'packages/ui/spacing.ts', search: 'gap: 8', replace: 'gap: 4' },
    },
    {
      id: 'SCAR-104',
      title: 'Missing plant keeps row unrated when severity and own are omitted',
      machineGuard: 'packages/api/check.test.ts',
    },
    {
      id: 'SCAR-105',
      title: 'Missing machineGuard keeps row unrated when severity and own are omitted',
      plant: { file: 'packages/api/check.ts', search: 'a', replace: 'b' },
    },
  ];
  assert.equal(isProvenProductionScar(rows[0] as Record<string, unknown>), true);
  assert.equal(isProvenProductionScar(rows[3] as Record<string, unknown>), false);
  const res = scanScarsForPromotion({ schema: 'siso.scars/1', scars: rows }, bedrock);
  assert.ok(res.ok);
  assert.deepEqual(
    res.value.map((r) => [r.id, r.verdict, r.rating, r.universalClass]),
    [
      ['SCAR-101', 'promote', 'proven-scar', 'webhook-missing-signature'],
      ['SCAR-102', 'candidate', 'proven-scar', null],
      ['SCAR-103', 'minor', 'minor', null],
      ['SCAR-104', 'unrated', 'unrated', null],
      ['SCAR-105', 'unrated', 'unrated', null],
    ],
  );
  // When `own` is provided, a proven-scar planted inside the repo's own folder without a universal class stays local.
  const withOwn = scanScarsForPromotion({ schema: 'siso.scars/1', scars: [rows[1]], own: ['packages/orders/'] }, bedrock);
  assert.ok(withOwn.ok);
  assert.deepEqual(withOwn.value.map((r) => [r.verdict, r.rating]), [['local', 'proven-scar']]);

  // Bedrock's own SCARS.json (siso.scars/1, no severity fields) must drop zero rows as unrated.
  const liveScars = parseJson(readFileSync(join(import.meta.dirname, '../../SCARS.json'), 'utf8'));
  const liveScan = scanScarsForPromotion(liveScars, bedrock);
  assert.ok(liveScan.ok);
  assert.ok(liveScan.value.length > 0);
  assert.deepEqual(liveScan.value.filter((r) => r.verdict === 'unrated'), []);
});

test('expanded universal failure classes match production scar titles deterministically', () => {
  const bedrock = { ruleIds: ['ban-empty-catch'], primitives: [] };
  const samples: readonly (readonly [string, string])[] = [
    ['tmpfs-staging-overflow', 'tmpfs staging directory hit ENOSPC overflow during parallel builds'],
    ['silent-alert-channel', 'Pager alert channel went silent with zero subscribers configured'],
    ['webhook-missing-signature', 'Payment webhook endpoint missing HMAC signature verification'],
    ['bulk-synthetic-burst', 'Synthetic backfill bulk load burst corrupted daily financial rollup'],
    ['unmapped-test-egress', 'Tests made accidental live external egress requests during CI drill'],
    ['stale-offboard-session', 'Offboarded staff member retained stale session token after revocation'],
    ['shared-env-secret', 'Cross-tenant shared environment secret leaked across worker processes'],
    ['oom-slice-collision', 'Co-located cgroup slice suffered OOM contention and evicted neighbors'],
    ['cache-key-runtime-dir', 'XDG_RUNTIME_DIR poisoned static cache key across restarts'],
    ['deleted-file-ci-blindspot', 'Deleted module file silently skipped by CI impact selector'],
    ['non-import-ci-blindspot', 'SQL migration and CSS asset edits skipped by import-only test graph'],
    ['rename-diff-blindspot', 'Git rename detection dropped old path in changed-file test selector'],
  ];
  const scars = samples.map(([cls, title], i) => ({
    id: `U-${i + 1}`,
    title,
    machineGuard: `packages/example/${cls}.test.ts`,
    plant: { file: `packages/example/${cls}.ts`, search: 'ok', replace: 'bad' },
  }));
  const res = scanScarsForPromotion({ schema: 'siso.scars/1', scars }, bedrock);
  assert.ok(res.ok);
  for (let i = 0; i < samples.length; i++) {
    const [expectedClass] = samples[i] ?? ['', ''];
    const actual: ScarRow | undefined = res.value[i];
    assert.ok(actual);
    assert.equal(actual.verdict, 'promote', `${expectedClass}: ${actual.why}`);
    assert.equal(actual.rating, 'proven-scar');
    assert.equal(actual.universalClass, expectedClass);
    assert.equal(actual.classFrom, 'title');
  }
});

test('cleanRoomScrub accepts clean generic scars and refuses private paths, domains, emails, secrets, and client identifiers fail-closed', () => {
  const cleanScar = {
    id: 'SCAR-201',
    title: 'Webhook handler accepted payload without HMAC verification on example.com',
    machineGuard: 'packages/api/webhook.test.ts',
    safeToDeleteWhen: 'Router enforces signed webhooks for every route.',
    plant: { file: 'packages/api/webhook.ts', search: 'verifyHmac(req)', replace: 'true' },
  };
  const okRes = cleanRoomScrub(cleanScar, { denyTerms: DENY });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.clean, true);
  assert.deepEqual(okRes.findings, []);
  assert.deepEqual(okRes.scrubbed, cleanScar);

  const key = `ghp_${'c3D4'.repeat(10)}`;
  const mesh = [100, 64, 9, 12].join('.');
  const mail = ['ops', 'acme-retail.com'].join('@');
  const homePath = ['', 'home', 'alex', 'work', 'repo.ts'].join('/');
  const macPath = ['', 'Users', 'alex', 'code', 'repo.ts'].join('/');
  const bareDomain = ['portal', 'acme-retail', 'io'].join('.');
  const clientDir = ['clients', 'northwind', 'billing.ts'].join('/');
  const r2Hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const badCases: readonly (readonly [string, Record<string, unknown>, string])[] = [
    ['personal-path', { ...cleanScar, plant: { file: homePath, search: 'a', replace: 'b' } }, homePath],
    ['personal-path', { ...cleanScar, title: `Crash reading ${macPath}` }, macPath],
    ['private-path', { ...cleanScar, title: 'Failed reading ~/private-key/file.txt' }, '~/private-key'],
    ['host', { ...cleanScar, title: `Timeout calling ${bareDomain}` }, bareDomain],
    ['email', { ...cleanScar, title: `Alert routed to ${mail}` }, mail],
    ['address', { ...cleanScar, title: `Relay hung on ${mesh}` }, mesh],
    ['private-term', { ...cleanScar, id: 'VELKHORN-09' }, 'VELKHORN'],
    ['non-generic-id', { ...cleanScar, plant: { file: clientDir, search: 'a', replace: 'b' } }, clientDir],
    ['non-generic-id', { ...cleanScar, title: `Bucket ${r2Hex} overflowed` }, r2Hex],
    ['secret', { ...cleanScar, title: `Token ${key} leaked in error` }, key],
  ];
  for (const [expectedRule, candidate, leakedNeedle] of badCases) {
    const r = cleanRoomScrub(candidate, { denyTerms: DENY });
    assert.equal(r.ok, false, `expected refusal for ${expectedRule}`);
    assert.equal(r.clean, false);
    assert.equal(r.scrubbed, null);
    assert.ok(r.findings.some((f) => f.rule === expectedRule), `expected rule ${expectedRule}, got ${JSON.stringify(r.findings)}`);
    for (const f of r.findings) {
      assert.equal(f.hint.includes(leakedNeedle), false, `finding hint leaked secret/private literal for ${expectedRule}`);
    }
  }
  assert.equal(cleanRoomScrub('not-an-object', { denyTerms: DENY }).ok, false);
});

test('security-os and comms-gate primitives guard webhook, shared-env, and silent-alert classes in default PRIMITIVES', () => {
  const bedrock = { ruleIds: ['ban-empty-catch'] };
  const scars = [
    { id: 'P-1', title: 'Webhook endpoint missing HMAC signature verification', severity: 'P0' },
    { id: 'P-2', title: 'Cross-tenant shared environment secret leaked across workers', severity: 'P0' },
    { id: 'P-3', title: 'Pager alert channel went silent with zero subscribers configured', severity: 'P0' },
  ];
  const res = scanScarsForPromotion({ schema: 'siso.scars/1', scars }, bedrock);
  assert.ok(res.ok);
  assert.deepEqual(
    res.value.map((r) => [r.id, r.verdict, r.guard]),
    [
      ['P-1', 'guarded', 'packages/security-os/index.ts'],
      ['P-2', 'guarded', 'packages/security-os/index.ts'],
      ['P-3', 'guarded', 'packages/comms-gate/index.ts'],
    ],
  );
});

const TIMER = {
  patterns: ['setTimeout($JOB, Infinity)'], message: 'Infinity is read as no wait at all', fix: 'Leave the timer out.',
  bad: ['setTimeout(stop, Infinity);', 'const t = setTimeout(() => { stop(a, b); }, Infinity)'],
  good: ['setTimeout(stop, 5_000);', 'setTimeout(stop, Math.min(wait, MOST));'],
};
const ROW = { id: 'VK-77', title: 'The night porter switched the lamps off while guests were still at dinner', universalClass: 'timer-without-end' };

test('a row that brings its rule is promoted, one that says it is its own is not, and a muddle is malformed', () => {
  const brings = one({ universalClass: 'timer-without-end', universalRule: TIMER, severity: 'low' });
  assert.deepEqual([brings.verdict, brings.hasRule, brings.bringsRule], ['promote', true, true]);
  assert.equal(one({ universalRule: TIMER }).verdict, 'malformed', 'a rule without a class');
  assert.equal(one({ own: true, severity: 'P0' }).verdict, 'local');
  assert.equal(one({ own: true, universalClass: 'timer-without-end' }).verdict, 'malformed');
  assert.equal(one({ own: 'yes' }).verdict, 'malformed');
});

test('a lesson holds nothing of the row it came from', () => {
  const why = (row: Readonly<Record<string, unknown>>, deny = DENY): string => {
    const r = lessonFromScar({ ...ROW, universalRule: TIMER, ...row }, deny);
    return r.ok ? '' : r.error;
  };
  const rule = (over: Readonly<Record<string, unknown>>): Record<string, unknown> => ({ universalRule: { ...TIMER, ...over } });
  assert.equal(why({}), '');
  assert.match(why({}, []), /needs a deny list/);
  assert.match(why(rule({ message: 'Velkhorn waited for ever' })), /the fence refused it: private-term/);
  assert.match(why(rule({ fix: 'See VK-77.' })), /repeats the row's own `id`/);
  assert.match(why(rule({ message: 'switched the lamps off while guests were still at dinner' })), /own `title`/);
  const planted = why({ plant: { file: 'src/a.ts', search: 'x', replace: 'const t = setTimeout(() => { stop(a, b); }, Infinity)' } });
  assert.match(planted, /own `plant`: write the rule and its examples anew/);
  assert.doesNotMatch(planted, /Infinity/, 'the reason does not repeat it either');
  assert.match(why(rule({ good: [TIMER.good[0], TIMER.bad[0]] })), /blames correct code/);
  const known = { patterns: ['fetch($URL).then($DONE)'], bad: ['fetch(a).then(b)', 'fetch(c).then(d)'], good: ['fetch(a, b).then(c)', 'fetch(a, c)'] };
  assert.match(why(rule(known)), /no-time-limit finds every one/);
});

test('the command writes one file for each lesson, says why it refused one, and a guarded class is not written again', (t) => {
  const repo = makeTmp(t), bedrock = smallBedrock(t), deny = join(repo, 'deny.txt'), lessons = join(bedrock, 'packages/gates/lessons');
  writeFileSync(deny, DENY.join('\n'));
  const scars = [{ ...ROW, universalRule: TIMER }, { ...ROW, id: 'VK-78', universalRule: TIMER },
    { ...ROW, id: 'VK-79', universalClass: 'timer-with-a-name', universalRule: { ...TIMER, fix: 'Ask Oskarsholm Hotel.' } }];
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ scars }));
  const args = ['--repo', repo, '--bedrock', bedrock, '--lessons', lessons], wrote = join(lessons, 'timer-without-end.json');
  assert.match(run(args).err, /needs --deny-file/);
  const first = run([...args, '--deny-file', deny, '--deny', 'Oskarsholm']);
  assert.deepEqual([first.code, first.out.split('\n').filter((l) => l.startsWith('wrote '))], [1, [`wrote ${wrote}`]]);
  assert.match(first.err, /timer-without-end: not written, a lesson of this class is there already\ntimer-with-a-name: not written, the fence refused/);
  const text = readFileSync(wrote, 'utf8');
  assert.doesNotMatch(text, /VK-7|porter/);
  const again = parseJson(run([...args, '--json', '--deny-file', deny, '--deny', 'Oskarsholm']).out);
  assert.ok(isRecord(again) && Array.isArray(again['scars']) && Array.isArray(again['lessons']));
  const of = (list: readonly unknown[], key: string): unknown[] => list.map((r) => (isRecord(r) ? r[key] : null));
  assert.deepEqual(of(again['scars'], 'verdict'), ['guarded', 'guarded', 'promote']);
  assert.deepEqual([of(again['lessons'], 'id'), of(again['lessons'], 'file')], [['VK-79'], [null]]);
  assert.equal(readFileSync(wrote, 'utf8'), text);
});

test('scar graduation escalates warn to block only with verified zero-FP corpus evidence', (t) => {
  const validGrad = {
    verifiedAt: '2027-01-01', filesScanned: MIN_GRADUATION_FILES, reposScanned: 1, falsePositives: 0, truePositives: 0,
  };
  // A scar cannot bypass graduation directly into `block`.
  const directBlock = lessonFromScar({ ...ROW, universalRule: { ...TIMER, enforcement: 'block', graduation: validGrad } }, DENY);
  assert.equal(directBlock.ok, false);
  assert.match(directBlock.error, /must start at warn/);

  const parsed = parseLesson('timer-without-end', TIMER);
  assert.ok(parsed.ok);
  assert.equal(parsed.value.enforcement, 'warn');

  // Corpus evaluation catches hits in non-test code and ignores tests.
  const corpus = new Map<string, string>([
    ['src/a.ts', 'setTimeout(stop, Infinity);'],
    ['src/a.test.ts', 'setTimeout(stop, Infinity);'],
    ['src/b.ts', 'setTimeout(stop, 5_000);'],
  ]);
  const evaluated = evaluateLessonCorpus(parsed.value, corpus);
  assert.equal(evaluated.filesScanned, 2);
  assert.equal(evaluated.hits.length, 1);
  assert.equal(evaluated.hits[0]?.file, 'src/a.ts');

  // Graduation refuses non-zero false positives and undersized corpora.
  const fpRefused = graduateLesson(parsed.value, { ...validGrad, falsePositives: 1 });
  assert.equal(fpRefused.ok, false);
  assert.match(fpRefused.error, /false positive/);
  const smallRefused = graduateLesson(parsed.value, { ...validGrad, filesScanned: 42 });
  assert.equal(smallRefused.ok, false);
  assert.match(smallRefused.error, /minimum 500/);

  // Graduation succeeds with zero false positives and sufficient files.
  const graduated = graduateLesson(parsed.value, validGrad);
  assert.ok(graduated.ok);
  const reParsed = parseLesson('timer-without-end', parseJson(graduated.value.text));
  assert.ok(reParsed.ok);
  assert.equal(reParsed.value.enforcement, 'block');
  assert.deepEqual(reParsed.value.graduation, validGrad);

  // CLI --graduate refuses when a corpus file triggers a hit and succeeds on a clean >= 500-file corpus.
  const dir = makeTmp(t, 'graduate'), lessonPath = join(dir, 'timer-without-end.json');
  writeFileSync(lessonPath, `${JSON.stringify(TIMER, null, 2)}\n`);
  const dirtyCorpus = join(dir, 'dirty');
  mkdirSync(dirtyCorpus, { recursive: true });
  writeFileSync(join(dirtyCorpus, 'hit.ts'), 'setTimeout(stop, Infinity);\n');
  const refusedCli = run(['--graduate', lessonPath, '--corpus', dirtyCorpus, '--verified-at', '2027-01-01']);
  assert.equal(refusedCli.code, 1);
  assert.match(refusedCli.err, /graduation refused/);

  const okCli = run(['--graduate', lessonPath, '--corpus', join(import.meta.dirname, '../..'), '--verified-at', '2027-01-01', '--json']);
  assert.equal(okCli.code, 0, okCli.err);
  const report = parseJson(okCli.out);
  assert.ok(isRecord(report) && report['ok'] === true && report['enforcement'] === 'block' && report['falsePositives'] === 0);
  const written = parseLesson('timer-without-end', parseJson(readFileSync(lessonPath, 'utf8')));
  assert.ok(written.ok && written.value.enforcement === 'block');
});
