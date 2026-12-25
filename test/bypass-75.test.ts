// Deliverable 2: gates-v2 and ast-grep-v2 against the audit's 75-variant bypass battery (section 5.3). Measures the v1
// stack on the same tree (v1 gates with their markers, bedrock's oxlint config, bedrock's ast-grep rules) for the
// before number, then the v2 stack: all 75 variants caught, each by a rule of its own family, and 0 findings on a
// clean repo. Also: exemptions (the two-comment waiver is red), layers, cycles, hidden files, the config patch, the
// ast-grep rule tests and the mechanical fixes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseConfig, runGates } from '../packages/gates/index.ts';
import { runV2 } from '../packages/gates/v2/engine.ts';
import { cycleFindings } from '../packages/gates/v2/layer-order.ts';
import { graphOfFiles, passOver } from '../packages/gates/v2/pass.fixture.ts';
import { recordScore } from '../test-support/harden.ts';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { ROOT } from '../test-support/harness.ts';
import { BATTERY_BASE, CLEAN, SK_LIVE, alnum, hex, variants, type Variant } from './corpus/bypass-variants.ts';
import { git, makeRepo, removeRepo, writeFiles } from '../test-support/harden.ts';

const TODAY = '2026-12-09';
const BEDROCK = ROOT;
const SG = join(BEDROCK, 'node_modules', '.bin', 'ast-grep');
const OXLINT = join(BEDROCK, 'node_modules', '.bin', 'oxlint');
const SG_V2 = join(ROOT, 'sgconfig.yml');
const VARIANTS = variants();
const repos: string[] = [];
let battery = '';
let clean = '';

interface Hit { readonly file: string; readonly line: number; readonly rule: string }
const caughtBy = (hits: readonly Hit[], v: Variant): boolean => hits.some((h) => h.file === v.target && v.rules.test(h.rule));
const repo = (tag: string, files: Readonly<Record<string, string>>, forceAdd: readonly string[] = []): string => {
  const r = makeRepo(tag, files, { forceAdd });
  repos.push(r);
  return r;
};

function astGrep(config: string, dir: string): Hit[] {
  const r = spawnSync(SG, ['scan', '-c', config, '--json=compact', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out: unknown = r.stdout.trim() ? parseJson(r.stdout) : [];
  const hits: Hit[] = [];
  for (const m of Array.isArray(out) ? out : []) {
    if (!isRecord(m) || typeof m['file'] !== 'string' || typeof m['ruleId'] !== 'string') continue;
    const range = m['range'];
    const start = isRecord(range) && isRecord(range['start']) ? range['start'] : {};
    hits.push({ file: relative(dir, join(dir, m['file'])), line: (typeof start['line'] === 'number' ? start['line'] : 0) + 1, rule: m['ruleId'] });
  }
  return hits;
}

function oxlint(dir: string): Hit[] {
  const args = ['-c', join(BEDROCK, 'packages', 'lint', 'oxlint.json'), '--format', 'json', '.'];
  const r = spawnSync(OXLINT, args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out: unknown = r.stdout.trim() ? parseJson(r.stdout) : {};
  const diags = isRecord(out) && Array.isArray(out['diagnostics']) ? out['diagnostics'] : [];
  const hits: Hit[] = [];
  for (const d of diags) {
    if (!isRecord(d) || typeof d['filename'] !== 'string') continue;
    const labels = Array.isArray(d['labels']) ? d['labels'] : [];
    const span = isRecord(labels[0]) && isRecord(labels[0]['span']) ? labels[0]['span'] : {};
    hits.push({ file: relative(dir, join(dir, d['filename'])), line: typeof span['line'] === 'number' ? span['line'] : 0,
      rule: typeof d['code'] === 'string' ? d['code'] : '' });
  }
  return hits;
}

async function v1Gates(dir: string): Promise<Hit[]> {
  const raw = parseJson(readFileSync(join(dir, 'gates.config.json'), 'utf8'));
  const user: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
  delete user['liveHosts'];
  delete user['exemptions'];
  const res = await runGates(dir, parseConfig(user), { today: TODAY });
  return res.findings.map((f) => ({ file: f.file, line: f.line, rule: f.rule }));
}

before(() => {
  const files: Record<string, string> = { ...BATTERY_BASE };
  for (const v of VARIANTS) Object.assign(files, v.files);
  battery = repo('battery', files, ['src/vendor/.cache/hidden.ts']);
  clean = repo('clean', CLEAN);
});
after(() => { for (const r of repos) removeRepo(r); });

describe('the 75-variant battery', () => {
  test('the corpus has the audit\'s shape: 13 families, 75 variants, 25 caught by v1 in the audit', () => {
    assert.equal(VARIANTS.length, 75);
    assert.equal(new Set(VARIANTS.map((v) => v.family)).size, 13);
    assert.equal(VARIANTS.filter((v) => v.v1).length, 25);
  });

  test('gates-v2 catches all 75 variants, each by a rule of its own family (v1 stack measured on the same tree)', async () => {
    const r = await runV2({ repo: battery, today: TODAY });
    const v2 = r.findings.map((f) => ({ file: f.file, line: f.line, rule: f.rule }));
    const sgV2 = astGrep(SG_V2, battery);
    const v1Stack = [...await v1Gates(battery), ...oxlint(battery), ...astGrep(join(BEDROCK, 'sgconfig.yml'), battery)];
    const perFamily: Record<string, { total: number; v1: number; v2: number }> = {};
    const missed: string[] = [];
    const v1Drift: string[] = [];
    let v2Caught = 0;
    let unionCaught = 0;
    let v1Caught = 0;
    for (const v of VARIANTS) {
      const fam = perFamily[v.family] ?? { total: 0, v1: 0, v2: 0 };
      fam.total++;
      const byV1 = caughtBy(v1Stack, v);
      if (byV1) { v1Caught++; fam.v1++; }
      if (byV1 !== v.v1) v1Drift.push(`${v.id} ${byV1 ? 'caught' : 'missed'} by the v1 stack here (audit: ${v.v1 ? 'caught' : 'missed'})`);
      if (caughtBy(v2, v)) { v2Caught++; fam.v2++; } else missed.push(`${v.id} ${v.target}`);
      if (caughtBy(v2, v) || caughtBy(sgV2, v)) unionCaught++;
      perFamily[v.family] = fam;
    }
    recordScore('bypass', { caught: v2Caught, total: VARIANTS.length, withAstGrepV2: unionCaught,
      v1StackMeasured: v1Caught, v1Audit: 25, v1Drift, perFamily, missed, astGrepV2Hits: sgV2.length });
    assert.ok(v2Caught === VARIANTS.length, `gates-v2 caught ${v2Caught}/75; missed ${missed.join(', ')}`);
    assert.ok(v1Caught < v2Caught, `v1 stack ${v1Caught} vs v2 ${v2Caught}`);
  });

  test('0 false positives: the clean repo is T3 with no finding from gates-v2 or ast-grep-v2', async () => {
    const r = await runV2({ repo: clean, today: TODAY });
    assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
    assert.equal(r.tier.tier, 'T3');
    assert.deepEqual(astGrep(SG_V2, clean), []);
    recordScore('bypass-clean', { findings: r.findings.length, astGrepV2: 0, tier: r.tier.tier, files: r.files });
  });

  test('precision on real code: the pack\'s own source gives gates-v2 no hard finding', async () => {
    // The clean repo is small; this pack is ~100 files of ordinary TypeScript (empty-object fallbacks, JSON narrowed
    // from unknown, rule texts that name the TypeScript suppression directives, prose about markers). Soft findings
    // (unused exports, no slice layout) are counted, not asserted: the pack is not laid out as a bedrock app.
    const r = await runV2({ repo: ROOT, today: TODAY });
    const hard = r.findings.filter((f) => f.severity === 'error');
    assert.deepEqual(hard.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
    const softRules: Record<string, number> = {};
    for (const f of r.findings) softRules[f.rule] = (softRules[f.rule] ?? 0) + 1;
    recordScore('gates-self', { files: r.files, hard: 0, soft: r.findings.length, softRules, tier: r.tier.tier });
  });

  test('a suppression directive counts where TypeScript reads one: opening a comment, never in a string or mid-sentence', async () => {
    const rulesOn = async (text: string): Promise<string[]> => {
      const dir = repo('directive', { 'src/a.ts': text });
      const r = await runV2({ repo: dir, today: TODAY, v1: false });
      return r.findings.filter(f => f.rule === 'types/ts-suppression').map(f => String(f.line));
    };
    const at = ['@ts-', 'ignore'].join('');
    assert.deepEqual(await rulesOn(`// ${at}\nconst a: string = 1 as never;\n`), ['1']);
    assert.deepEqual(await rulesOn(`/**\n * ${at}\n */\nconst a = 1;\n`), ['2']);
    assert.deepEqual(await rulesOn(`const a = 1; // ${at}\n`), ['1']);
    assert.deepEqual(await rulesOn(`// the rule bans ${at} in prose\nconst s = '${at}';\n`), []);
  });

  test('the CLI prints file:line, rule and Fix for each finding and exits 1 on the battery, 0 on the clean repo', () => {
    const bin = join(ROOT, 'packages', 'gates', 'bin', 'siso-gates.ts');
    const red = spawnSync(process.execPath, [bin, '--repo', battery, '--today', TODAY], { encoding: 'utf8' });
    assert.equal(red.status, 1);
    assert.match(red.stdout, /src\/e4\/dollars\.ts:2 +error +money\/division/);
    assert.match(red.stdout, /\n    Fix: /);
    // Its own cache: with the machine's, a second run reads no file and the line below says 0.
    const green = spawnSync(process.execPath, [bin, '--repo', clean, '--today', TODAY], { encoding: 'utf8',
      env: { ...process.env, SISO_GATES_CACHE_DIR: join(clean, '.git', 'gates-cache') } });
    assert.equal(green.status, 0, green.stdout);
    assert.match(green.stdout, /Trust Tier T3: 0 hard, 0 soft/);
    // Who read the files is never a guess.
    assert.match(green.stdout, /^one-pass engine: read [1-9]\d* file\(s\), .*; none went to ast-grep; oxlint read \d+$/m);
    assert.equal(spawnSync(process.execPath, [bin, '--repo', clean, '--fail-below', 'T9'], { encoding: 'utf8' }).status, 2);
    const bogus = spawnSync(process.execPath, [bin, '--repo', clean, '--bogus'], { encoding: 'utf8' });
    assert.equal(bogus.status, 2, 'a bad flag is a usage error, not a finding');
    assert.match(bogus.stderr, /usage: siso-gates/);
  });
});

describe('exemptions: visible, dated, counted', () => {
  const stripe = `${SK_LIVE}${alnum('waiver', 24)}`;
  const base = (cfg: Record<string, unknown>, body: string): Record<string, string> => ({
    'package.json': '{ "name": "x", "private": true, "type": "module" }\n',
    'gates.config.json': `${JSON.stringify({ exclude: [], ...cfg })}\n`,
    'src/app/index.ts': body,
  });

  test('the two-comment waiver from the audit is red under v2 (and green under v1, which is the attack)', async () => {
    const body = `export function fee(priceInDollars: number): number {\n  return priceInDollars * 0.2; // float-money: display only\n}\n`
      + `export const stripeKey = '${stripe}'; // secret-scan-ok: test key\n`;
    const r = repo('waiver', base({}, body));
    const v1 = await v1Gates(r);
    assert.equal(v1.filter((f) => /^money\/|^secret/.test(f.rule)).length, 0, 'v1 honours the silent markers');
    const v2 = await runV2({ repo: r, today: TODAY });
    const rules = v2.findings.map((f) => f.rule);
    assert.equal(rules.filter((x) => x === 'exemptions/legacy-marker').length, 2);
    assert.ok(rules.includes('money/float-arith'));
    assert.ok(rules.some((x) => x.startsWith('secret')));
    assert.ok(v2.tier.hard > 0);
  });

  test('a valid siso-exempt inside the budget suppresses its finding; outside the budget, expired, too long or too short it is red', async () => {
    const line = (reason: string, expires: string): string =>
      `export const ratio = (amountCents: number): number => amountCents / 100; `
      + `// siso-exempt(money/division): reason="${reason}" expires=${expires}\n`;
    const valid = line('display-only ratio for the chart axis', '2027-01-15');
    const ok = await runV2({ repo: repo('exempt-ok', base({ exemptions: { max: 1 } }, valid)), today: TODAY });
    assert.deepEqual(ok.findings.map((f) => f.rule), []);
    assert.equal(ok.suppressed.length, 1);
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      ['over-budget', { exemptions: { max: 0 } }, line('display-only ratio for the chart axis', '2027-01-15'), 'exemptions/over-budget'],
      ['expired', { exemptions: { max: 1 } }, line('display-only ratio for the chart axis', '2026-11-01'), 'exemptions/expired'],
      ['too-long', { exemptions: { max: 1 } }, line('display-only ratio for the chart axis', '2027-06-01'), 'exemptions/too-long'],
      ['short', { exemptions: { max: 1 } }, line('ok', '2027-01-15'), 'exemptions/short-reason'],
    ];
    for (const [tag, cfg, body, rule] of cases) {
      const res = await runV2({ repo: repo(`exempt-${tag}`, base(cfg, body)), today: TODAY });
      assert.ok(res.findings.some((f) => f.rule === rule), `${tag}: ${res.findings.map((f) => f.rule).join(', ')}`);
      assert.ok(res.tier.hard > 0, tag);
    }
  });

  test('the budget and the exclude list only shrink against HEAD', async () => {
    const r = repo('shrink', base({ exemptions: { max: 0 } }, 'export const one = (): number => 1;\n'));
    writeFileSync(join(r, 'gates.config.json'), `${JSON.stringify({ exclude: ['src/**'], exemptions: { max: 3 } })}\n`);
    const res = await runV2({ repo: r, today: TODAY });
    const rules = new Set(res.findings.map((f) => f.rule));
    assert.ok(rules.has('exemptions/max-raised'));
    assert.ok(rules.has('config/exclude-grew'));
  });
});

describe('graph, hidden files, entropy', () => {
  test('layers.json inversion, both cycles and the tracked-but-ignored file are each reported', async () => {
    const r = await runV2({ repo: battery, today: TODAY });
    const at = (rule: string): string[] => r.findings.filter((f) => f.rule === rule).map((f) => f.file);
    assert.ok(at('layers/inversion').includes('packages/contract/src/money.ts'));
    assert.deepEqual([...new Set(at('imports/cycle'))].toSorted(), ['src/l1/a.ts', 'src/l1/b.ts', 'src/l2/x.ts', 'src/l2/y.ts', 'src/l2/z.ts']);
    assert.deepEqual(r.trackedIgnored, ['src/vendor/.cache/hidden.ts']);
  });

  test('a type-only import cycle is not a runtime cycle', async () => {
    const files = {
      'a.ts': "import type { B } from './b.ts';\nexport interface A { b?: B }\n",
      'b.ts': "import type { A } from './a.ts';\nexport interface B { a?: A }\n",
    };
    const g = await graphOfFiles(files);
    assert.equal(g.edges.length, 2);
    assert.deepEqual(cycleFindings(g), []);
  });

  test('the entropy floor fits the alphabet: random hex and base64 are secrets, words are not', async () => {
    const line = (value: string): string => `export const apiToken = '${value}';\n`;
    const { files } = await passOver({ 'hex.ts': line(hex('entropy-hex', 40)), 'b64.ts': line(alnum('b64', 40)),
      'short.ts': line('deadbeef'), 'words.ts': line('the-quick-brown-fox-jumps'), 'same.ts': line('xxxxxxxxxxxxxxxxxxxxxxxx') });
    assert.deepEqual(files.filter((f) => f.jsFindings.some((x) => x.rule === 'secret/generic')).map((f) => f.file), ['hex.ts', 'b64.ts']);
  });
});

describe('ast-grep-v2 and the v1 config patch', () => {
  test('every ast-grep-v2 rule passes its rule test, and five carry a mechanical fix', () => {
    const r = spawnSync(SG, ['test', '-c', SG_V2, '--skip-snapshot-tests'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /test result: ok\. \d+ passed; 0 failed/);
    const rulesDir = join(ROOT, 'packages/lint/ast-grep/rules');
    const withFix = spawnSync('grep', ['-l', '^fix:', '-r', rulesDir], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    assert.ok(withFix.length >= 5, withFix.join(', '));
    recordScore('ast-grep-v2', { rules: Number(/(\d+) passed/.exec(r.stdout)?.[1] ?? 0), withFix: withFix.length });
  });

  test('the fixes apply mechanically and the rewritten code no longer trips gates-v2', async () => {
    const dir = mkdtempSync('/tmp/harden-codemod-');
    repos.push(dir);
    const picked = ['src/a4/global.ts', 'src/j3/token.ts', 'src/j4/md5.ts', 'src/j7/http.ts', 'src/h4/skipexpr.test.ts'];
    writeFiles(dir, Object.fromEntries(picked.map((f) => [f, readFileSync(join(battery, f), 'utf8')])));
    writeFiles(dir, { 'package.json': '{ "name": "codemod", "private": true, "type": "module" }\n', 'gates.config.json': '{}\n' });
    git(dir, ['init', '-q', '-b', 'main']);
    const r = spawnSync(SG, ['scan', '-c', SG_V2, '--update-all', '.'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const read = (f: string): string => readFileSync(join(dir, f), 'utf8');
    assert.match(read('src/a4/global.ts'), /fetch\(url, \{ signal: AbortSignal\.timeout\(10_000\) \}\)/);
    assert.match(read('src/j3/token.ts'), /crypto\.randomUUID\(\)\.slice\(2\)/);
    assert.match(read('src/j4/md5.ts'), /createHash\('sha256'\)/);
    assert.match(read('src/j7/http.ts'), /'https:\/\/payments/);
    assert.doesNotMatch(read('src/h4/skipexpr.test.ts'), /skip:/);
    const afterRun = await runV2({ repo: dir, today: TODAY, v1: false });
    const fixedRules = /^(async\/fetch-no-timeout|security\/(insecure-random|weak-hash|plain-http)|tests\/conditional-skip)$/;
    const left = afterRun.findings.filter(f => fixedRules.test(f.rule));
    assert.deepEqual(left.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
  });

  test('the v1 config parser accepts the v2 keys (liveHosts, trunks, exemptions) and still refuses an unknown key', () => {
    const cfg = parseConfig({ liveHosts: ['app.live-example.test'], trunks: ['release-x'], exemptions: { max: 2 } });
    assert.deepEqual(cfg.liveHosts, ['app.live-example.test']);
    assert.deepEqual(cfg.trunks, ['release-x']);
    assert.deepEqual(cfg.exemptions, { max: 2 });
    assert.throws(() => parseConfig({ liveHost: ['typo.example.test'] }), /unknown key "liveHost"/);
  });
});

test('changed and explicit paths reproduce full file-local diagnostics and only scan the selected files', t => {
  const file = 'src/app/changed name.ts';
  const peer = Array.from({ length: 24 }, (_, i) => `export function value${i}(n: number): number { return n + ${i}; }\n`).join('');
  const files = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [
    'src/peer-' + i + '/index.ts', peer,
  ]));
  const dir = repo('file-local', { ...files, [file]: 'export const value = 0;\n' });
  writeFiles(dir, { [file]: 'function quote(price: number) { return price * 0.2; }\nvoid quote;\nconst n: any = 0;\nvoid n;\n' });
  const run = (...args: string[]) => {
    const start = performance.now();
    const cli = join(ROOT, 'packages/gates/bin/siso-gates.ts');
    const r = spawnSync(process.execPath, [cli, '--repo', dir, '--json', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    const result = parseJson(r.stdout);
    assert.ok(isRecord(result));
    const items = (key: string) => {
      const rows = result[key];
      assert.ok(Array.isArray(rows));
      return rows.filter(row => isRecord(row) && row['file'] === file);
    };
    return { hits: [...items('regressions'), ...items('v2')], count: result['filesScanned'], ms: Math.round(performance.now() - start) };
  };
  const full = run();
  const changed = run('--changed');
  const explicit = run('--', file);
  assert.ok(full.hits.some(f => f['rule'] === 'money/float-arith'));
  assert.ok(full.hits.some(f => f['rule'] === 'types/explicit-any'));
  assert.deepEqual(changed.hits, full.hits);
  assert.deepEqual(explicit.hits, full.hits);
  assert.equal(full.count, 501);
  assert.equal(changed.count, 1);
  assert.equal(explicit.count, 1);
  t.diagnostic(`full ${full.ms} ms, changed ${changed.ms} ms, explicit ${explicit.ms} ms`);
});
