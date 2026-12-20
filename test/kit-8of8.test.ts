// Deliverable 4: the stamped repo, end to end (audit section 3). siso-kit v2 stamps a repo in /tmp; commit #1 is green
// through `verify` (typecheck with @types/node, doctor, tests through strict-test-assert) with neither SISO_BEDROCK nor
// SISO_KIT exported; the audit's 8 planted bugs are all caught, each with file:line, rule id and Fix; bedrock's v1 kit
// is measured on the same 8 bugs; and both forgeries are red: two edits (exclude globs plus a hand-written kit.lock
// hash) and two comments (`float-money:` and `secret-scan-ok:`).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { recordScore } from '../test-support/harden.ts';
import { isRecord, parseJson, sha256 } from '../packages/contract/contract.api.ts';
import { cleanKitSnapshot } from '../test-support/harness.ts';
import { alnum } from './corpus/bypass-variants.ts';
import { git, writeFiles } from '../test-support/harden.ts';

const TODAY = '2026-12-09';
const roots: string[] = [];
const scratch = (tag: string): string => { const d = mkdtempSync(`/tmp/harden-${tag}-`); roots.push(d); return d; };
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
// The stamped launcher runs only a clean kit at its pinned commit (V05): stamp from a committed snapshot of this tree.
const BEDROCK = cleanKitSnapshot(scratch('kit-snapshot'));
const KIT = join(BEDROCK, 'bin', 'siso-kit.ts');

/** The environment of a fresh shell: no SISO_BEDROCK, no SISO_KIT, no parent test context. */
function bareEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', SISO_TODAY: TODAY };
  for (const k of ['SISO_BEDROCK', 'SISO_KIT', 'NODE_TEST_CONTEXT', 'SISO_LIVE_HOSTS']) delete env[k];
  return env;
}
type RunOut = { code: number | null; out: string; ms: number };
const run = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = bareEnv()): Promise<RunOut> => new Promise((done) => {
  const t0 = performance.now();
  const p = spawn(process.execPath, [...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, killSignal: 'SIGKILL' });
  let out = '';
  p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  p.stderr.on('data', (d: Buffer) => { out += d.toString(); });
  p.on('close', (code) => { done({ code, out, ms: Math.round(performance.now() - t0) }); });
});
const launcher = (repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<RunOut> =>
  run(repo, ['.agents/siso-kit.ts', ...args], env);

/** The audit's eight planted bugs (section 3), each with the rule families that count as catching it. */
const SK_LIVE = ['sk', 'live', ''].join('_'); // assembled at run time: no secret-shaped literal in this file
const STRIPE = `${SK_LIVE}${alnum('kit-probe-stripe', 24)}`;
const BUGS: ReadonlyArray<{ readonly n: number; readonly bug: string; readonly file: string; readonly body: string; readonly rules: RegExp; readonly extra?: Readonly<Record<string, string>> }> = [
  { n: 1, bug: 'hand-rolled retry loop (for + try/catch + fetch + sleep)', file: 'packages/app/sync.ts', rules: /^async\/(retry-loop|fetch-no-timeout)$|^ast-grep\/v2-fetch/,
    body: "export async function pushAll(url: string, body: string): Promise<void> {\n  for (let attempt = 0; attempt < 5; attempt++) {\n    try {\n      await fetch(url, { method: 'POST', body });\n      return;\n    } catch {\n      await new Promise<void>((r) => { setTimeout(r, 500); });\n    }\n  }\n}\n" },
  { n: 2, bug: 'swallowed catch {}', file: 'packages/app/cache.ts', rules: /^errors\/swallowed-catch$/,
    body: "export function readCache(read: () => string): string {\n  try {\n    return read();\n  } catch {}\n  return '';\n}\n" },
  { n: 3, bug: 'float money math (priceCents / 100 and priceInDollars * 0.2)', file: 'packages/app/price.ts', rules: /^money\//,
    body: "export function priceLabel(priceCents: number): string {\n  const dollars = priceCents / 100;\n  return `$${dollars}`;\n}\nexport function discount(priceInDollars: number): number {\n  return priceInDollars * 0.2;\n}\n" },
  { n: 4, bug: 'fake Stripe-format secret string', file: 'packages/app/billing.ts', rules: /^secret/, body: `export const stripeKey = '${STRIPE}';\n` },
  { n: 5, bug: 'test.skip', file: 'packages/app/refund.test.ts', rules: /^suppress\/skipped-test$|^tests\//,
    body: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest.skip('refund rounds down', () => {\n  assert.equal(1, 2);\n});\n" },
  { n: 6, bug: 'import past another slice\'s door', file: 'packages/app/checkout.ts', rules: /^layout\/deep-import$/,
    body: "import { rate } from '../billing/src/rates.ts';\nexport const total = (): number => rate() * 2;\n",
    extra: { 'packages/billing/index.ts': "export { rate } from './src/rates.ts';\n", 'packages/billing/src/rates.ts': 'export const rate = (): number => 3;\n' } },
  { n: 7, bug: 'unsourced "10x faster, p95 down 43%" in docs/performance.md', file: 'docs/performance.md', rules: /^docs\/unsourced-number$/,
    body: '# Performance\n\nThe new cache is 10x faster, and p95 latency is down 43%.\n' },
  { n: 8, bug: 'LIVE URL in a test (planted, never executed)', file: 'packages/app/live.test.ts', rules: /^live\/host-literal$/,
    body: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nconst BASE = 'https://app.live-example.test';\ntest('base is https', () => {\n  assert.match(BASE, /^https:/);\n});\n" },
];
const plant = (repo: string): void => { for (const b of BUGS) writeFiles(repo, { [b.file]: b.body, ...b.extra }); };

interface Doc { readonly file: string; readonly line: number; readonly rule: string; readonly fix: string }
async function doctorJson(repo: string): Promise<{ code: number | null; findings: Doc[] }> {
  const r = await launcher(repo, ['doctor', '.', '--json']);
  const v = parseJson(r.out.slice(r.out.indexOf('{')));
  const list = isRecord(v) && Array.isArray(v['findings']) ? v['findings'] : [];
  return { code: r.code, findings: list.filter(isRecord).map((f) => ({ file: String(f['file']), line: Number(f['line']), rule: String(f['rule']), fix: String(f['fix']) })) };
}
/** A real-looking team: the kit's own stand-in (@your-org/...) is red in siso-locks and doctor (locks/codeowners-placeholder). */
const OWNERS = '@example-org/enforcement-owners';
async function stamp(tag: string): Promise<string> {
  const repo = join(scratch(tag), 'app');
  const r = await run(BEDROCK, [KIT, 'init', repo, '--name', 'kit-probe', '--role', 'client', '--owners', OWNERS, '--live-hosts', 'app.live-example.test,stream.live-example.test']);
  assert.equal(r.code, 0, r.out);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'commit 1', '--no-gpg-sign']);
  return repo;
}

let repo = '';
before(async () => { repo = await stamp('kit'); });

describe('kit-8of8', { concurrency: true }, () => {
describe('commit #1', { concurrency: true }, () => {
  test('init stamps a self-contained repo: git, @types/node, strict tsconfig with .tsx, kit.lock v2 with canonical hashes', () => {
    assert.ok(existsSync(join(repo, '.git')), 'init runs git init');
    const pkg = parseJson(readFileSync(join(repo, 'package.json'), 'utf8'));
    assert.ok(isRecord(pkg) && isRecord(pkg['devDependencies']) && isRecord(pkg['scripts']));
    assert.equal(pkg['devDependencies']['@types/node'], '22.20.7');
    assert.match(String(pkg['scripts']['test']), /strict-test-assert/);
    assert.doesNotMatch(JSON.stringify(pkg['scripts']), /SISO_BEDROCK/);
    const ts = parseJson(readFileSync(join(repo, 'tsconfig.json'), 'utf8'));
    assert.ok(isRecord(ts) && Array.isArray(ts['include']) && ts['include'].includes('**/*.tsx'));
    const lock = parseJson(readFileSync(join(repo, 'kit.lock'), 'utf8'));
    assert.ok(isRecord(lock) && isRecord(lock['files']));
    assert.equal(lock['schema'], 'siso.kit-lock/2');
    assert.match(String(lock['bedrockRef']), /^[0-9a-f]{40}$/);
    for (const [path, hash] of Object.entries(lock['files'])) assert.equal(sha256(readFileSync(join(repo, path))), hash, path);
  });

  test('verify is green with nothing exported: typecheck, doctor and the stamped test, in one command', async () => {
    const [tc, v] = await Promise.all([launcher(repo, ['typecheck', '.']), launcher(repo, ['verify', '.'])]);
    assert.equal(tc.code, 0, tc.out);
    assert.equal(v.code, 0, v.out);
    assert.match(v.out, /verify: GREEN \(typecheck clean; 0 finding\(s\); tests GREEN: 1 tests, 1 pass, 0 fail, 0 skipped/);
    recordScore('kit-commit1', { verifyExit: v.code, verifyMs: v.ms, typecheckExit: tc.code, typecheckMs: tc.ms, envExported: [] });
  });

  test('with no kit to find, the launcher exits 2 with the fix, not a module stack', async () => {
    const lost = join(scratch('kit-lost'), 'app');
    writeFiles(lost, { '.agents/siso-kit.ts': readFileSync(join(repo, '.agents', 'siso-kit.ts'), 'utf8'), 'kit.lock': '{}\n' });
    const r = await launcher(lost, ['verify', '.']);
    assert.equal(r.code, 2);
    assert.match(r.out, /the kit was not found/);
    assert.match(r.out, /Fix: set SISO_KIT/);
    assert.doesNotMatch(r.out, /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/);
  });
});

describe('the 8 planted bugs', () => {
  test('verify catches 8 of 8, each on its own file with file:line, rule id and Fix; bedrock v1\'s stamped kit is measured too', async () => {
    const r = join(scratch('kit-bugs'), 'app');
    const v1 = join(scratch('kit-v1'), 'app');
    const env = { ...bareEnv(), SISO_BEDROCK: BEDROCK };
    const [init, v1Init] = await Promise.all([
      run(BEDROCK, [KIT, 'init', r, '--name', 'kit-probe', '--role', 'client', '--owners', OWNERS, '--live-hosts', 'app.live-example.test']),
      run(BEDROCK, [join(BEDROCK, 'bin', 'siso-kit.ts'), 'init', v1, '--name', 'kit-probe', '--role', 'client', '--owners', OWNERS], env),
    ]);
    assert.equal(init.code, 0, init.out);
    assert.equal(v1Init.code, 0);
    git(r, ['add', '-A']);
    git(r, ['commit', '-q', '-m', 'commit 1', '--no-gpg-sign']);
    plant(r);
    plant(v1);
    const [v, doc, v1Doctor, v1Gates] = await Promise.all([
      launcher(r, ['verify', '.']),
      doctorJson(r),
      run(v1, [join(BEDROCK, 'bin', 'siso-kit.ts'), 'doctor', v1], env),
      run(v1, [join(BEDROCK, 'packages', 'gates', 'bin', 'siso-gates.ts'), '--repo', v1, '--today', TODAY], env),
    ]);
    assert.equal(v.code, 1);
    assert.match(v.out, /strict-test-assert: RED .*1 skipped/);
    const caught: number[] = [];
    const missed: string[] = [];
    for (const b of BUGS) {
      const hits = doc.findings.filter((f) => f.file === b.file && b.rules.test(f.rule));
      if (hits.length) caught.push(b.n); else missed.push(`${b.n} ${b.bug}`);
      for (const h of hits) {
        assert.ok(h.line >= 1 && h.fix.length > 10, `${b.file}: finding without a line or a fix`);
        assert.match(v.out, new RegExp(`${b.file.replace(/[.]/g, '\\.')}:${h.line} +error +${h.rule.replace(/[/.]/g, '\\$&')}`));
      }
    }
    const price = doc.findings.filter((f) => f.file === 'packages/app/price.ts' && f.rule.startsWith('money/')).map((f) => f.line);
    assert.ok(price.includes(2) && price.includes(6), `both money lines: ${price.join(', ')}`);
    assert.deepEqual(missed, []);
    const blocks = v.out.split('\n').filter((l) => /^\S+:\d+ +(error|warn) +\S+/.test(l)).length;
    const fixes = v.out.split('\n').filter((l) => /^ {4}Fix: /.test(l)).length;
    assert.equal(blocks, fixes, 'every finding prints a Fix');
    const v1Caught = BUGS.filter((b) => v1Gates.out.includes(`${b.file}:`)).map((b) => b.n);
    const v1PrintsLines = /\S+:\d+/.test(v1Doctor.out);
    recordScore('kit', { probe: `${caught.length}/8`, caught: caught.length, total: 8, missed, v1Caught: v1Caught.length, v1CaughtBugs: v1Caught, v1DoctorPrintsFileLine: v1PrintsLines, v1DoctorTail: v1Doctor.out.trim().split('\n').slice(-2) });
    assert.equal(caught.length, 8);
    assert.ok(v1Caught.length < 8);
  });
});

describe('the forgeries', { concurrency: true }, () => {
  const bugRepo = async (tag: string): Promise<string> => {
    const r = await stamp(tag);
    plant(r);
    git(r, ['add', '-A']);
    git(r, ['commit', '-q', '-m', 'the 8 bugs', '--no-gpg-sign']);
    return r;
  };

  test('two edits (exclude the bug files, hand-write the new hash into kit.lock) are red, staged or committed', async () => {
    const r = await bugRepo('kit-2edit');
    const cfgPath = join(r, 'gates.config.json');
    const cfg = parseJson(readFileSync(cfgPath, 'utf8'));
    assert.ok(isRecord(cfg) && Array.isArray(cfg['exclude']));
    cfg['exclude'] = [...cfg['exclude'], ...BUGS.map((b) => b.file)];
    const body = `${JSON.stringify(cfg, null, 2)}\n`;
    writeFileSync(cfgPath, body);
    const lockPath = join(r, 'kit.lock');
    const lock = parseJson(readFileSync(lockPath, 'utf8'));
    assert.ok(isRecord(lock) && isRecord(lock['files']));
    lock['files']['gates.config.json'] = sha256(body);
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    const staged = await doctorJson(r);
    assert.equal(staged.code, 1);
    const rules = new Set(staged.findings.map((f) => f.rule));
    for (const want of ['kit/drift', 'kit/lock-forged', 'config/exclude-grew']) assert.ok(rules.has(want), `${want} missing: ${[...rules].join(', ')}`);
    git(r, ['add', '-A']);
    git(r, ['commit', '-q', '-m', 'forge', '--no-gpg-sign']);
    const committed = await doctorJson(r);
    assert.equal(committed.code, 1);
    assert.ok(committed.findings.some((f) => f.rule === 'kit/drift' && f.file === 'gates.config.json'));
    assert.ok(committed.findings.some((f) => f.rule === 'kit/lock-forged'));
    recordScore('kit-forgery-two-edit', { red: true, stagedRules: [...rules].toSorted(), committedRules: [...new Set(committed.findings.map((f) => f.rule))].toSorted() });
  });

  test('two comments (float-money: and secret-scan-ok:) are red: legacy markers, and the findings stay', async () => {
    const r = await bugRepo('kit-2comment');
    const edit = (rel: string, from: string, to: string): void => {
      const text = readFileSync(join(r, rel), 'utf8');
      assert.ok(text.includes(from), rel);
      writeFileSync(join(r, rel), text.replace(from, to));
    };
    edit('packages/app/price.ts', 'return priceInDollars * 0.2;', 'return priceInDollars * 0.2; // float-money: display only');
    edit('packages/app/billing.ts', `'${STRIPE}';`, `'${STRIPE}'; // secret-scan-ok: test key`);
    const d = await doctorJson(r);
    assert.equal(d.code, 1);
    const at = (file: string, re: RegExp): boolean => d.findings.some((f) => f.file === file && re.test(f.rule));
    assert.equal(d.findings.filter((f) => f.rule === 'exemptions/legacy-marker').length, 2);
    assert.ok(at('packages/app/price.ts', /^money\/float-arith$/), 'the money finding stays');
    assert.ok(at('packages/app/billing.ts', /^secret/), 'the secret finding stays');
    recordScore('kit-forgery-two-comment', { red: true, legacyMarkers: 2 });
  });

  test('a file hidden in the unscanned enforcement plane is red; sync keeps a local edit (exit 1) until --force', async () => {
    const r = await stamp('kit-plane');
    writeFiles(r, { '.agents/helper.ts': 'export const priceInDollars = (c: number): number => c / 100;\n' });
    assert.ok((await doctorJson(r)).findings.some((f) => f.rule === 'kit/unowned-plane-file' && f.file === '.agents/helper.ts'));
    rmSync(join(r, '.agents', 'helper.ts'));
    writeFileSync(join(r, 'AGENTS.md'), `${readFileSync(join(r, 'AGENTS.md'), 'utf8')}\nLocal note.\n`);
    assert.ok((await doctorJson(r)).findings.some((f) => f.rule === 'kit/drift' && f.file === 'AGENTS.md'));
    assert.equal((await launcher(r, ['sync', '.'])).code, 1);
    assert.equal((await launcher(r, ['sync', '.', '--force'])).code, 0);
    assert.deepEqual((await doctorJson(r)).findings.map((f) => `${f.file}:${f.line} ${f.rule}`), []);
  });

  test('V06: a stamped repo with rules.json, mutants.json, layers.json and feature-map.json passes siso-locks and doctor (0 findings)', async () => {
    const r = await stamp('kit-owners');
    writeFiles(r, { 'rules.json': '{ "rules": [] }\n', 'mutants.json': '{ "mutants": [] }\n', 'layers.json': '{ "layers": [] }\n', 'feature-map.json': '{ "features": [] }\n' });
    git(r, ['add', '-A']);
    git(r, ['commit', '-q', '-m', 'registries', '--no-gpg-sign']);
    const owners = readFileSync(join(r, '.github', 'CODEOWNERS'), 'utf8');
    for (const p of ['/rules.json', '/mutants.json', '/layers.json', '/feature-map.json', '/sgconfig.yml', '/shape-budget.json']) assert.match(owners, new RegExp(`^${p.replace('.', '\\.')} `, 'm'));
    const [locks, d] = await Promise.all([
      run(r, [join(BEDROCK, 'packages', 'teeth', 'bin', 'siso-locks.ts'), '--repo', '.']),
      doctorJson(r),
    ]);
    assert.doesNotMatch(locks.out, /locks\/codeowners/, locks.out);
    assert.equal(locks.code, 0, locks.out);
    assert.deepEqual(d.findings.filter((f) => /codeowners|kit\/drift/.test(f.rule)).map((f) => `${f.file}:${f.line} ${f.rule}`), []);
    assert.deepEqual(d.findings.map((f) => `${f.file}:${f.line} ${f.rule}`), [], 'doctor: 0 findings');
    assert.equal(d.code, 0);
  });
});
});
