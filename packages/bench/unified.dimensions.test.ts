// SPDX-License-Identifier: MIT
// Fast direct unit tests covering every dimension module, scanner, boundary, formatter, and CLI option of unified bench.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, test } from 'node:test';
import { collectFacts, scoreFacts, type Facts, type GradeReport } from '../code-grader/index.ts';
import { NATIVE_TSC, parseJson } from '../contract/contract.api.ts';
import { parseUnifiedBenchArgs, runUnifiedBench, unifiedBenchMain } from './unified.ts';
import { scoreAgentReadiness } from './unified/agent-readiness.ts';
import { CAPS_UNIFIED, scoreHygiene, SIGNALS_L1_TO_4 } from './unified/hygiene.ts';
import { runFullProbes, scanJsSkippedTests, scoreLatency } from './unified/latency.ts';
import { buildAgentPunchList, buildBadges, emitBadges, formatAgentNdjson, formatHumanScorecard } from './unified/render.ts';
import { scoreScars } from './unified/scars.ts';
import { checkLicenseManifests, findEnterpriseEeDirs, isTailscaleCgnatIp, scanPrivacyLeaks } from './unified/security-scanners.ts';
import { scanShellInjectInSource, scanSqlConcatInSource } from './unified/security-scanners.ts';
import { scoreSecurity } from './unified/security.ts';
import { ANY_TEST_RE, clamp100, JS_TEST_RE, lineAtOffset, mkCeiling, mkDim, mkFinding, mkHit, mkPartner } from './unified/types.ts';
import { round2, safeParseJson, safeReadUtf8, SECRET_SKIP_FILES, UNIFIED_AGENT_SCHEMA, UNIFIED_BENCH_SCHEMA } from './unified/types.ts';
import type { BenchHit, CeilingHit, DimensionScore, UnifiedBenchScorecard } from './unified/types.ts';
import { scoreWeb, stripHtmlTagsForCopy } from './unified/web.ts';
import { scoreWeight } from './unified/weight.ts';

const TMP = mkdtempSync(join(tmpdir(), 'bedrock-bench-dims-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
function mkRepo(files: Readonly<Record<string, string>>): string {
  const dir = join(TMP, `r-${String(++seq)}`);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  return dir;
}

function mkBin(abs: string, ok: boolean): void {
  mkdirSync(dirname(abs), { recursive: true });
  const sys = ok
    ? ['/usr/bin/true', '/bin/true'].find((p) => existsSync(p))
    : ['/usr/bin/false', '/bin/false'].find((p) => existsSync(p));
  if (sys !== undefined) { symlinkSync(sys, abs); return; }
  writeFileSync(abs, ok ? '#!/bin/sh\nexit 0\n' : '#!/bin/sh\nexit 1\n', 'utf8');
  chmodSync(abs, 0o755);
}

function mkExec(abs: string, body: string): void {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body, 'utf8');
  chmodSync(abs, 0o755);
}

function checkHitsShape(hits: readonly BenchHit[]): void {
  for (const s of hits) {
    assert.equal(typeof s.file, 'string');
    assert.ok(s.file.length > 0);
    assert.equal(typeof s.line, 'number');
    assert.equal(typeof s.detail, 'string');
    assert.ok(s.detail.length > 0);
  }
}

function checkDimShape(d: DimensionScore): void {
  assert.equal(typeof d.partner.name, 'string');
  assert.ok(d.partner.name.length > 0 && d.partner.detail.length > 0);
  assert.ok(d.summary.length > 0 && !d.summary.includes('NaN'));
  for (const f of d.findings) {
    assert.equal(typeof f.id, 'string');
    assert.ok(f.id.includes(':'), `bad finding id: ${f.id}`);
    assert.ok(['critical', 'high', 'medium', 'low'].includes(f.severity));
    assert.equal(typeof f.message, 'string');
    assert.ok(f.message.length > 0);
    assert.equal(typeof f.fix, 'string');
    assert.ok(f.fix.length > 0);
    assert.equal(typeof f.count, 'number');
    assert.equal(typeof f.penalty, 'number');
    checkHitsShape(f.samples);
  }
}

function checkCeilingsShape(cs: readonly CeilingHit[]): void {
  for (const c of cs) {
    assert.equal(typeof c.id, 'string');
    assert.ok(c.id.includes(':'));
    assert.ok(c.dimension === 'security' || c.dimension === 'hygiene');
    assert.equal(typeof c.reason, 'string');
    assert.ok(c.reason.length > 0);
    assert.equal(typeof c.fix, 'string');
    assert.ok(c.fix.length > 0);
    assert.equal(typeof c.count, 'number');
    checkHitsShape(c.samples);
  }
}

test('types helpers: round2, clamp100, lineAtOffset, safeParseJson, safeReadUtf8, regexes, constructors', () => {
  assert.equal(round2(1.234), 1.23);
  assert.equal(round2(1.236), 1.24);
  assert.equal(round2(-2.346), -2.35);
  assert.equal(clamp100(-0.1), 0);
  assert.equal(clamp100(0), 0);
  assert.equal(clamp100(42.567), 42.57);
  assert.equal(clamp100(100), 100);
  assert.equal(clamp100(100.1), 100);

  assert.equal(lineAtOffset('a\nb\nc', 0), 1);
  assert.equal(lineAtOffset('a\nb\nc', 1), 1);
  assert.equal(lineAtOffset('a\nb\nc', 2), 2);
  assert.equal(lineAtOffset('a\nb\nc', 4), 3);
  assert.equal(lineAtOffset('a\nb\nc', 99), 3);

  assert.deepEqual(safeParseJson('{"x":1}'), { ok: true, value: { x: 1 } });
  const bad = safeParseJson('{');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.ok(bad.error.length > 0);

  const dir = mkRepo({ 'a.txt': '12345' });
  assert.equal(safeReadUtf8(join(dir, 'missing.txt')), null);
  assert.equal(safeReadUtf8(dir), null);
  assert.equal(safeReadUtf8(join(dir, 'a.txt'), 5), '12345');
  assert.equal(safeReadUtf8(join(dir, 'a.txt'), 4), null);
  assert.equal(safeReadUtf8(join(dir, 'a.txt')), '12345');

  assert.equal(JS_TEST_RE.test('a.test.js'), true);
  assert.equal(JS_TEST_RE.test('tests/b.mjs'), true);
  assert.equal(JS_TEST_RE.test('src/a.js'), false);
  assert.equal(ANY_TEST_RE.test('test_api.py'), true);
  assert.equal(ANY_TEST_RE.test('api_test.go'), true);
  assert.equal(ANY_TEST_RE.test('src/a.ts'), false);
  assert.equal(SECRET_SKIP_FILES.test('package-lock.json'), true);
  assert.equal(SECRET_SKIP_FILES.test('a.sha256'), true);
  assert.equal(SECRET_SKIP_FILES.test('src/a.ts'), false);

  const hit = mkHit('f.ts', 2, 'd');
  assert.deepEqual(hit, { file: 'f.ts', line: 2, detail: 'd' });
  const partner = mkPartner('p', 'v', true, 'ok');
  assert.deepEqual(partner, { name: 'p', value: 'v', ok: true, detail: 'ok' });
  assert.deepEqual(mkFinding('f1', 'low', 'm', 'fx', 1, 2), { id: 'f1', severity: 'low', message: 'm', fix: 'fx', count: 1, penalty: 2, samples: [] });
  assert.deepEqual(mkCeiling('c1', 55, 'security', 'r', 'fx', 2, [hit]),
    { id: 'c1', ceiling: 55, dimension: 'security', reason: 'r', fix: 'fx', count: 2, binding: true, samples: [hit] });
  const dim = mkDim('web', 'Web', 'N/A', null, 'sum', partner, [], { k: 1 });
  assert.deepEqual(dim, { id: 'web', label: 'Web', status: 'N/A', score: null, summary: 'sum', partner, findings: [], metrics: { k: 1 } });
});

test('latency: scanJsSkippedTests, runFullProbes, and scoreLatency branches', () => {
  const skipCall = ['test', '.skip("a", () => {});'].join('');
  const todoCall = ['it', '.todo("b");'].join('');
  const xitCall = ['x', 'it("c", () => {});'].join('');
  const optTrue = ['test("d", { ', 'skip: true }, () => {});'].join('');
  const optFalse = ['test("e", { ', 'skip: false }, () => {});'].join('');
  const jsRepo = mkRepo({
    'tests/a.test.js': `${skipCall}\n${todoCall}\n${xitCall}\n${optTrue}\n${optFalse}\n`,
    'fixtures/f.test.js': `${skipCall}\n`,
    'src/a.test.ts': `${skipCall}\n`,
    'src/app.js': `${skipCall}\nexport const x = 1;\n`,
  });
  const jsHits = scanJsSkippedTests(collectFacts(jsRepo));
  assert.equal(jsHits.length, 4);
  assert.deepEqual(jsHits.map((h) => h.line), [1, 2, 3, 4]);
  assert.equal(jsHits[0]?.file, 'tests/a.test.js');

  // runFullProbes: empty repo, tsc + oxlint pass/slow, tsgo + oxlint config + fail
  const bare = mkRepo({});
  assert.deepEqual(runFullProbes(bare), { findings: [], probeCount: 0, probeTotalMs: 0, probePenalty: 0 });

  const probeDir = mkRepo({ 'tsconfig.json': '{}\n', 'package.json': '{"name":"p"}\n' });
  mkBin(join(probeDir, 'node_modules/.bin/tsc'), true);
  mkBin(join(probeDir, 'node_modules/.bin/oxlint'), true);
  const tBefore = performance.now();
  const fastProbes = runFullProbes(probeDir, 60_000);
  const wallElapsed = Math.round(performance.now() - tBefore);
  assert.equal(fastProbes.probeCount, 2);
  assert.equal(fastProbes.probePenalty, 0);
  assert.equal(fastProbes.findings.length, 0);
  assert.ok(fastProbes.probeTotalMs <= wallElapsed + 10);

  const noTsCfg = mkRepo({ 'package.json': '{"name":"ntc"}\n' });
  mkBin(join(noTsCfg, 'node_modules/.bin/tsc'), true);
  assert.equal(runFullProbes(noTsCfg).probeCount, 0);

  const slowProbes = runFullProbes(probeDir, -1);
  assert.equal(slowProbes.probeCount, 2);
  assert.equal(slowProbes.probePenalty, 16);
  assert.deepEqual(slowProbes.findings.map((f) => f.id), ['latency:probe-slow:tsc', 'latency:probe-slow:oxlint']);
  assert.equal(slowProbes.findings[0]?.severity, 'medium');
  assert.equal(slowProbes.findings[0]?.penalty, 8);
  checkHitsShape(slowProbes.findings.flatMap((f) => f.samples));

  const failDir = mkRepo({ 'tsconfig.json': '{}\n', 'packages/lint/oxlint.json': '{}\n' });
  const argsOut = join(failDir, 'ox-args.txt');
  const tsgoArgsOut = join(failDir, 'tsgo-args.txt');
  mkExec(join(failDir, NATIVE_TSC), `#!/bin/sh\nprintf "%s\\n" "$@" > "${tsgoArgsOut}"\nexit 0\n`);
  mkExec(join(failDir, 'node_modules/.bin/oxlint'), `#!/bin/sh\nprintf "%s\\n" "$@" > "${argsOut}"\nexit 1\n`);
  const failProbes = runFullProbes(failDir, 60_000);
  assert.equal(failProbes.probeCount, 2);
  assert.equal(failProbes.probePenalty, 12);
  assert.ok(failProbes.probeTotalMs > 0);
  assert.equal(failProbes.findings[0]?.id, 'latency:probe-fail:oxlint');
  assert.equal(failProbes.findings[0]?.severity, 'high');
  assert.match(failProbes.findings[0]?.message ?? '', /exited 1/);
  checkHitsShape(failProbes.findings[0]?.samples ?? []);
  assert.match(readFileSync(argsOut, 'utf8'), /-c/);
  assert.match(readFileSync(tsgoArgsOut, 'utf8'), /^-p$/m);

  // scoreLatency: clean, zero tests (TS & JS), skipped tests, scan error, physics killers, full mode
  const clean = mkRepo({ 'package.json': '{"name":"c"}\n', 'src/a.ts': 'export const a = 1;\n', 'src/a.test.ts': 'export const t = 1;\n' });
  const cleanLat = scoreLatency(clean, collectFacts(clean), 0, 'fast');
  checkDimShape(cleanLat);
  assert.equal(cleanLat.score, 100);
  assert.equal(cleanLat.partner.ok, true);
  assert.match(cleanLat.summary, /0 static physics killer\(s\), 1 test file\(s\)$/);

  const noTestTs = mkRepo({ 'package.json': '{"name":"nt"}\n', 'src/app.ts': 'export const a = 1;\n' });
  const noTestRes = scoreLatency(noTestTs, collectFacts(noTestTs), 3, 'fast');
  checkDimShape(noTestRes);
  assert.equal(noTestRes.score, 40);
  assert.equal(noTestRes.partner.ok, false);
  assert.equal(noTestRes.findings.find((f) => f.id === 'latency:no-tests')?.samples[0]?.file, 'src/app.ts');
  assert.equal(noTestRes.findings.find((f) => f.id === 'latency:skipped-tests')?.penalty, 25);

  const noTestJs = mkRepo({ 'src/app.js': 'export const a = 1;\n' });
  const noTestJsRes = scoreLatency(noTestJs, collectFacts(noTestJs), 0, 'fast');
  checkDimShape(noTestJsRes);
  assert.equal(noTestJsRes.score, 65);
  assert.equal(noTestJsRes.findings.find((f) => f.id === 'latency:no-tests')?.samples[0]?.file, 'package.json');

  const skip1 = scoreLatency(clean, collectFacts(clean), 1, 'fast');
  checkDimShape(skip1);
  assert.equal(skip1.score, 90);
  assert.equal(skip1.findings.find((f) => f.id === 'latency:skipped-tests')?.penalty, 10);

  const badPkg = mkRepo({ 'package.json': '{bad' });
  const badLat = scoreLatency(badPkg, collectFacts(badPkg), 0, 'fast');
  checkDimShape(badLat);
  assert.equal(badLat.score, 80);
  assert.equal(badLat.findings[0]?.id, 'latency:scan-error');
  assert.equal(badLat.metrics['defaultTestFiles'], 0);

  const slowSuite = mkRepo({
    'package.json': '{"name":"s","scripts":{"test":"node --test test/*.test.ts","typecheck":"tsc --noEmit"}}\n',
    'test/a.test.ts': 'const f = () => sleep(5000); Cluster.start(); export { f };\n',
    'test/b.test.ts': 'const f = () => sleep(5000); Cluster.start(); export { f };\n',
    'test/c.test.ts': 'const f = () => sleep(5000); Cluster.start(); export { f };\n',
    'test/d.test.ts': 'const f = () => sleep(5000); Cluster.start(); export { f };\n',
  });
  const killerLat = scoreLatency(slowSuite, collectFacts(slowSuite), 0, 'fast');
  checkDimShape(killerLat);
  assert.equal(killerLat.score, 55);
  assert.equal(killerLat.metrics['physicsKillers'], 3);
  assert.equal(killerLat.findings.find((f) => f.id === 'latency:UNPOOLED_DB_OR_DISK_TMP')?.penalty, 18);
  assert.equal(killerLat.findings.find((f) => f.id === 'latency:UNPOOLED_DB_OR_DISK_TMP')?.samples.length, 3);
  assert.equal(killerLat.findings.find((f) => f.id === 'latency:SELF_RATE_LIMIT_OR_RETRY_SLEEP')?.penalty, 9);

  const fullLat = scoreLatency(probeDir, collectFacts(probeDir), 0, 'full');
  checkDimShape(fullLat);
  assert.match(fullLat.summary, /2 timed probe\(s\)/);
  assert.equal(fullLat.metrics['timedProbes'], 2);
});

test('hygiene: UNMEASURED, clean MEASURED, JS-only skip ceiling, TS skip+stub+failing signals', () => {
  assert.ok(SIGNALS_L1_TO_4.length > 0 && SIGNALS_L1_TO_4.every((s) => s.layer >= 1 && s.layer <= 4));
  assert.deepEqual(CAPS_UNIFIED.map((c) => c.id).toSorted(), ['injection-or-secret', 'prod-stub', 'skipped-test']);

  const nonTs = mkRepo({ 'README.md': '# hi\n' });
  const baseGrade = scoreFacts(collectFacts(nonTs), SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const zeroLayersGrade: GradeReport = {
    ...baseGrade,
    layers: baseGrade.layers.map((l) => ({ ...l, applicable: 0, score: 0 })),
    signals: baseGrade.signals.map((s) => ({ ...s, applicable: false })),
    caps: [],
  };
  const unm = scoreHygiene(zeroLayersGrade, []);
  assert.equal(unm.dimension.status, 'UNMEASURED');
  assert.equal(unm.dimension.score, null);
  assert.equal(unm.dimension.partner.ok, true);
  assert.equal(unm.ceilings.length, 0);

  const jsOnlySkip = scoreHygiene(zeroLayersGrade, [mkHit('a.test.js', 3, 'test.skip')]);
  assert.equal(jsOnlySkip.dimension.status, 'MEASURED');
  assert.equal(jsOnlySkip.dimension.score, 74);
  assert.equal(jsOnlySkip.dimension.partner.ok, false);
  assert.equal(jsOnlySkip.ceilings[0]?.id, 'hygiene:skipped-test');
  assert.equal(jsOnlySkip.ceilings[0]?.ceiling, 74);

  const cleanDir = mkRepo({
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noUncheckedIndexedAccess":true,"exactOptionalPropertyTypes":true}}\n',
    'src/a.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
    'src/a.test.ts': 'import { add } from "./a.ts"; export const r = add(1, 2);\n',
  });
  const cleanRes = scoreHygiene(scoreFacts(collectFacts(cleanDir), SIGNALS_L1_TO_4, CAPS_UNIFIED), []);
  assert.equal(cleanRes.dimension.status, 'MEASURED');
  assert.equal(cleanRes.dimension.partner.ok, true);
  assert.equal(cleanRes.ceilings.length, 0);
  assert.match(cleanRes.dimension.summary, /^code-grader L1=/);

  const stubMark = ['NOT', '_WIRED'].join('');
  const skipLine = ['test', '.skip("x", () => {});'].join('');
  const badAny = ['export const x: ', 'any = 1;'].join('');
  const dirtyDir = mkRepo({
    'bin/serve.ts': Array.from({ length: 6 }, (_, i) => `export const s${i} = '${stubMark}';`).join('\n') + '\n',
    'src/a.ts': `${badAny}\nexport function f(v?: string): number { return v!.length; }\n`,
    'src/a.test.ts': `${skipLine}\n`,
  });
  const dirtyGrade = scoreFacts(collectFacts(dirtyDir), SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const dirtyRes = scoreHygiene(dirtyGrade, []);
  checkDimShape(dirtyRes.dimension);
  checkCeilingsShape(dirtyRes.ceilings);
  assert.ok((dirtyRes.dimension.score ?? 100) <= 65);
  assert.equal(dirtyRes.dimension.partner.ok, false);
  assert.equal(dirtyRes.ceilings.find((c) => c.id === 'hygiene:prod-stub')?.samples.length, 5);
  assert.ok(dirtyRes.ceilings.some((c) => c.id === 'hygiene:skipped-test' && c.ceiling === 74));
  assert.ok(dirtyRes.dimension.findings.some((f) => f.id === 'hygiene:skipped-test' && f.penalty === 26));
  assert.ok(dirtyRes.dimension.findings.some((f) => f.id === 'hygiene:prod-stub' && f.penalty === 35));
  assert.ok(Number(dirtyRes.dimension.metrics['applicableSignals']) > 0);
  assert.equal(dirtyRes.dimension.metrics['skippedTests'], 1);
  assert.equal(dirtyRes.dimension.metrics['prodStubs'], 6);
  assert.equal(typeof dirtyRes.dimension.metrics['layer4'], 'number');

  // Synthetic 9 failing signals across L1..L4 with tied scores + 4 hits to verify <=4 filter, sort tie-break, top-8, top-3 hits
  const tplSig = dirtyGrade.signals[0];
  assert.ok(tplSig !== undefined);
  const synthSigs = [
    { ...tplSig, id: 'L4.01', layer: 4 as const, applicable: true, score: 0.4, count: 1, hits: [1, 2, 3, 4].map((l) => ({ file: 'a.ts', line: l })) },
    { ...tplSig, id: 'L1.02', layer: 1 as const, applicable: true, score: 0.5, count: 2, hits: [{ file: 'a.ts', line: 1 }] },
    { ...tplSig, id: 'L1.01', layer: 1 as const, applicable: true, score: 0.5, count: 5, hits: [{ file: 'a.ts', line: 1 }] },
    ...Array.from({ length: 6 }, (_, i) => ({
      ...tplSig, id: `L2.0${i + 1}`, layer: 2 as const, applicable: true, score: 0.7, count: 1, hits: [],
    })),
  ];
  const synthHygiene = scoreHygiene({ ...dirtyGrade, signals: synthSigs, caps: [] }, []);
  checkDimShape(synthHygiene.dimension);
  assert.equal(synthHygiene.dimension.findings.length, 8);
  assert.equal(synthHygiene.dimension.findings[0]?.id, 'hygiene:L4.01');
  assert.equal(synthHygiene.dimension.findings[0]?.samples.length, 3);
  assert.equal(synthHygiene.dimension.findings[1]?.id, 'hygiene:L1.01');
  assert.equal(synthHygiene.dimension.findings[2]?.id, 'hygiene:L1.02');
});

test('security-scanners & security: SQL, shell, ee/, CGNAT IP, privacy, SPDX licenses, and scoreSecurity', () => {
  const badSql = ['const q = `SELECT id FROM users WHERE id = $', '{userId} AND name = $', '{userName}`;'].join('');
  const safeTag = ['const q = sql`SELECT id FROM users WHERE id = $', '{userId}`;'].join('');
  const safeId = ['const q = `SELECT * FROM $', '{table} LIMIT $', '{limit}`; const c = `SELECT * FROM $', '{TBL}`;'].join('');
  const plusSql = `'DELETE FROM users WHERE id = ' + uid;\n'SELECT * FROM u ' + 'WHERE 1=1';`;
  const sqlHits = scanSqlConcatInSource('a.ts', `${badSql}\n${plusSql}`);
  assert.equal(sqlHits.length, 2);
  checkHitsShape(sqlHits);
  assert.equal(scanSqlConcatInSource('a.ts', `${safeTag}\n${safeId}\nconst t = \`hello \${userId}\`;`).length, 0);

  const sh1 = ['execSync(`rm -rf $', '{dir}`);'].join('');
  const sh2 = `cp.exec('ls ' + arg);`;
  const sh3 = ['spawnSync(`sh -c $', '{cmd}`, { shell: true });'].join('');
  const shHits = scanShellInjectInSource('a.ts', `${sh1}\n${sh2}\n${sh3}\nexecFileSync('ls', [arg]);`);
  assert.equal(shHits.length, 3);
  checkHitsShape(shHits);

  const eeDir = mkRepo({
    'packages/pay/ee/x.ts': 'export const a = 1;\n',
    'apps/EE/x.ts': 'export const a = 1;\n',
    '.github/ee/x.ts': 'export const a = 1;\n',
    '.hidden/ee/x.ts': 'export const a = 1;\n',
    'node_modules/ee/x.ts': 'export const a = 1;\n',
    'dist/ee/x.ts': 'export const a = 1;\n',
    'a/b/c/d/e/f/g/ee/x.ts': 'export const a = 1;\n',
  });
  assert.deepEqual(findEnterpriseEeDirs(eeDir), ['.github/ee', 'apps/EE', 'packages/pay/ee']);
  assert.deepEqual(findEnterpriseEeDirs(join(TMP, 'no-such-dir')), []);
  const manyEeFiles: Record<string, string> = {};
  for (let i = 0; i < 22; i++) manyEeFiles[`p${String(i).padStart(2, '0')}/ee/x.ts`] = 'export const a = 1;\n';
  assert.equal(findEnterpriseEeDirs(mkRepo(manyEeFiles)).length, 20);

  const ip = (...o: readonly number[]): string => o.join('.');
  assert.equal(isTailscaleCgnatIp(ip(100, 64, 0, 1)), true);
  assert.equal(isTailscaleCgnatIp(ip(100, 127, 255, 255)), true);
  assert.equal(isTailscaleCgnatIp(ip(100, 64, 0, 0)), false);
  assert.equal(isTailscaleCgnatIp(ip(100, 63, 255, 255)), false);
  assert.equal(isTailscaleCgnatIp(ip(100, 128, 0, 0)), false);
  assert.equal(isTailscaleCgnatIp(ip(192, 168, 1, 1)), false);

  const priv: BenchHit[] = [];
  const tn: BenchHit[] = [];
  const seenP = new Set<string>();
  const seenT = new Set<string>();
  const pushU = (l: BenchHit[], s: Set<string>, h: BenchHit): void => {
    const k = `${h.file}:${h.line}:${h.detail}`;
    if (!s.has(k)) { s.add(k); l.push(h); }
  };
  const privText = [
    ['/', 'Users', '/alice/code'].join(''),
    ['/', 'home', '/bob/app'].join(''),
    ['C:\\', 'Users', '\\charlie\\work'].join(''),
    ['/', 'Users', '/runner/work'].join(''),
    ['/', 'home', '/user/app'].join(''),
    ['box', '.tail1a2b3c', '.ts.net'].join(''),
    ['tail', 'abcdef'].join(''),
    ['example', '.ts.net'].join(''),
    ip(100, 88, 1, 2),
    `${ip(100, 64, 0, 0)} ${ip(192, 168, 1, 1)}`,
  ].join('\n');
  scanPrivacyLeaks('a.ts', privText, priv, seenP, tn, seenT, pushU);
  scanPrivacyLeaks('a.ts', privText, priv, seenP, tn, seenT, pushU);
  assert.equal(priv.length, 3);
  assert.equal(tn.length, 3);
  checkHitsShape([...priv, ...tn]);

  const licRepo = mkRepo({
    'package.json': `${JSON.stringify({
      name: 'bad',
      license: 'BSL-1.1',
      licenses: [{ type: 'AGPL-3.0' }, 'SSPL-1.0'],
      dependencies: { 'unleash-server': '1.0.0' },
      devDependencies: { sfw: '1.0.0' },
      optionalDependencies: { 'react-doctor': '1.0.0' },
      peerDependencies: { '@aikidosec/safe-chain': '1.0.0' },
    }, null, 2)}\n`,
    'LICENSE.md': 'GNU AFFERO GENERAL PUBLIC LICENSE\n',
    'sub/LICENSE': 'GNU GENERAL PUBLIC LICENSE\n',
    'fixtures/package.json': '{"license":"GPL-3.0"}\n',
    'package-lock.json': JSON.stringify({
      packages: {
        '': { license: 'MIT' },
        'node_modules/bad-gpl': { license: 'GPL-3.0' },
        'node_modules/sfw': { license: 'MIT' },
      },
    }),
  });
  const licHits = checkLicenseManifests(licRepo, collectFacts(licRepo));
  assert.equal(licHits.length, 10);
  checkHitsShape(licHits);
  const lateLicRepo = mkRepo({ 'LICENSE': `${'MIT line\n'.repeat(22)}GNU GENERAL PUBLIC LICENSE\n` });
  assert.equal(checkLicenseManifests(lateLicRepo, collectFacts(lateLicRepo)).length, 0);

  // scoreSecurity: clean (including non-JS README with execSync), warnings-only, and critical + AWS doc example skip + lockfile skip
  const docAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const cleanSecDir = mkRepo({
    'package.json': '{"name":"ok","license":"MIT"}\n',
    'README.md': `Example doc: ${sh1}\n`,
    'src/a.ts': `export const k = "${docAws}";\n`,
  });
  const cleanFacts = collectFacts(cleanSecDir);
  const cleanSec = scoreSecurity(cleanSecDir, cleanFacts, scoreFacts(cleanFacts, SIGNALS_L1_TO_4, CAPS_UNIFIED));
  checkDimShape(cleanSec.dimension);
  assert.equal(cleanSec.dimension.score, 100);
  assert.equal(cleanSec.ceilings.length, 0);
  assert.equal(cleanSec.dimension.partner.ok, true);
  assert.match(cleanSec.dimension.summary, /^Clean:/);

  const warnDir = mkRepo({
    'packages/x/ee/a.ts': 'export const a = 1;\n',
    'src/a.ts': `export const p = '${['/', 'Users', '/alice/x'].join('')}';\nexport const ip = '${ip(100, 90, 1, 2)}';\n`,
  });
  const warnFacts = collectFacts(warnDir);
  const warnSec = scoreSecurity(warnDir, warnFacts, scoreFacts(warnFacts, SIGNALS_L1_TO_4, CAPS_UNIFIED));
  checkDimShape(warnSec.dimension);
  assert.equal(warnSec.dimension.score, 50);
  assert.equal(warnSec.ceilings.length, 0);
  assert.equal(warnSec.dimension.partner.ok, false);
  assert.equal(warnSec.dimension.partner.value, '0 critical hit(s), 1 ee/, 2 privacy');
  assert.equal(warnSec.dimension.partner.detail, 'No security or license ceiling triggered.');
  assert.equal(warnSec.dimension.summary, '0 critical hits; 3 hygiene/privacy warning(s)');

  const fakeTok = ['ghp', '_'].join('') + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const sixSql = Array.from({ length: 6 }, (_, i) => `const s${i} = 'DELETE FROM u WHERE id = ' + id${i};`).join('\n');
  const critDir = mkRepo({
    'package.json': '{"name":"c","license":"AGPL-3.0"}\n',
    'package-lock.json': `{"token":"${fakeTok}"}\n`,
    'src/a.test.ts': `export const t = '${fakeTok}';\n`,
    'src/app.js': `${sixSql}\n${sh1}\nexport const t = '${fakeTok}';\n`,
    'src/ts-bad.ts': `${badSql}\n`,
  });
  const critFacts = collectFacts(critDir);
  const critGrade = scoreFacts(critFacts, SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const extraCapGrade: GradeReport = {
    ...critGrade,
    caps: [{
      id: 'injection-or-secret', ceiling: 55, reason: 'inj', count: 2, precision: 'high', binding: true,
      hits: [{ file: 'src/ts-bad.ts', line: 1 }, { file: 'src/ghost.ts', line: 9 }],
    }],
  };
  const critSec = scoreSecurity(critDir, critFacts, extraCapGrade);
  checkDimShape(critSec.dimension);
  checkCeilingsShape(critSec.ceilings);
  assert.equal(critSec.dimension.score, 0);
  assert.equal(critSec.ceilings.length, 4);
  assert.equal(critSec.ceilings.find((c) => c.id === 'security:sql-concat')?.samples.length, 5);
  assert.ok(critSec.dimension.findings.find((f) => f.id === 'security:secret')?.samples.some((s) => s.file === 'src/ghost.ts'));
  assert.equal(critSec.dimension.partner.detail, 'Hard ceiling <= 55 active.');
  assert.match(critSec.dimension.summary, /^11 critical hit\(s\) \(secrets=2, sql=7, shell=1, spdx=1\)$/);
  assert.equal(critSec.dimension.metrics['secrets'], 2);
  assert.equal(critSec.dimension.metrics['sqlConcat'], 7);
  assert.equal(critSec.dimension.metrics['shellInjection'], 1);
  assert.equal(critSec.dimension.metrics['deniedSpdx'], 1);
});

test('scars: absent, invalid JSON, missing array, empty array, partial, and 100% guarded', () => {
  const noScars = mkRepo({ 'src/a.vaccine.test.ts': 'export const planted = 1;\n' });
  const rNone = scoreScars(noScars, collectFacts(noScars));
  checkDimShape(rNone);
  assert.equal(rNone.status, 'UNMEASURED');
  assert.equal(rNone.score, null);
  assert.equal(rNone.partner.ok, false);
  assert.equal(rNone.metrics['vaccineTestFiles'], 1);
  assert.equal(rNone.metrics['plantedTestFiles'], 1);

  const badJson = mkRepo({ 'SCARS.json': '{bad' });
  const rBad = scoreScars(badJson, collectFacts(badJson));
  checkDimShape(rBad);
  assert.equal(rBad.score, 0);
  assert.equal(rBad.partner.ok, false);
  assert.equal(rBad.metrics['hasScarsJson'], true);
  assert.equal(rBad.findings[0]?.id, 'scars:invalid-scars-json');

  const noArr = mkRepo({ 'SCARS.json': '{}' });
  const rNoArr = scoreScars(noArr, collectFacts(noArr));
  checkDimShape(rNoArr);
  assert.equal(rNoArr.findings[0]?.samples[0]?.detail, 'missing scars array');

  const empty = mkRepo({ 'SCARS.json': '{"scars":[]}' });
  const rEmpty = scoreScars(empty, collectFacts(empty));
  checkDimShape(rEmpty);
  assert.equal(rEmpty.score, 0);
  assert.equal(rEmpty.findings[0]?.id, 'scars:empty-ledger');

  const partial = mkRepo({
    'src/a.ts': 'export const x = 1;\n',
    'src/a.test.ts': 'export const t = 1;\n',
    'SCARS.json': JSON.stringify({
      scars: [
        'not-an-object',
        { id: 'S-1', machineGuard: 'src/a.test.ts', plant: { file: 'src/a.ts', search: 'x' } },
        { machineGuard: '', plant: { file: 'src/a.ts', search: '' } },
      ],
    }),
  });
  const rPart = scoreScars(partial, collectFacts(partial));
  checkDimShape(rPart);
  assert.equal(rPart.score, 26.67);
  assert.equal(rPart.partner.ok, false);
  assert.equal(rPart.findings.find((f) => f.id === 'scars:missing-guard')?.penalty, 15);
  assert.equal(rPart.findings.find((f) => f.id === 'scars:missing-plant')?.penalty, 11.67);
  assert.match(rPart.findings.find((f) => f.id === 'scars:missing-guard')?.samples[0]?.detail ?? '', /SCAR: missing machineGuard \(empty\)/);

  const full = mkRepo({
    'src/a.ts': 'export const x = 1;\n',
    'src/a.planted.test.ts': 'export const t = 1;\n',
    'SCARS.json': JSON.stringify({ scars: [{ id: 'S-1', machineGuard: 'src/a.planted.test.ts', plant: { file: 'src/a.ts', search: 'x' } }] }),
  });
  const rFull = scoreScars(full, collectFacts(full));
  checkDimShape(rFull);
  assert.equal(rFull.score, 100);
  assert.equal(rFull.partner.ok, true);
  assert.equal(rFull.metrics['vaccineTestFiles'], 0);
  assert.equal(rFull.metrics['plantedTestFiles'], 1);
  assert.equal(rFull.findings.length, 0);
});

test('weight: UNMEASURED, invalid pkg, dep boundaries, lockfile bloat/unlicensed, manifest leak/bloat, blobs', () => {
  const empty = mkRepo({});
  const wEmpty = scoreWeight(empty, collectFacts(empty));
  checkDimShape(wEmpty);
  assert.equal(wEmpty.status, 'UNMEASURED');
  assert.equal(wEmpty.score, null);
  assert.equal(wEmpty.partner.ok, true);

  const badPkg = mkRepo({ 'package.json': '{bad' });
  const wBad = scoreWeight(badPkg, collectFacts(badPkg));
  checkDimShape(wBad);
  assert.equal(wBad.score, 85);
  assert.equal(wBad.findings[0]?.id, 'weight:invalid-package-json');

  const arrPkg = mkRepo({ 'package.json': '[]', 'package-lock.json': '{}', 'artifacts.manifest.json': '{}' });
  const wArr = scoreWeight(arrPkg, collectFacts(arrPkg));
  checkDimShape(wArr);
  assert.equal(wArr.score, 85);
  assert.equal(wArr.findings[0]?.id, 'weight:invalid-package-json');

  const depsOf = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, '1.0.0']));
  const mkDepRepo = (n: number): DimensionScore => {
    const d = mkRepo({ 'package.json': JSON.stringify({ name: 'w', dependencies: depsOf(n), devDependencies: { t: '1.0.0' } }) });
    const res = scoreWeight(d, collectFacts(d));
    checkDimShape(res);
    return res;
  };
  const w10 = mkDepRepo(10);
  assert.equal(w10.score, 100);
  assert.equal(w10.findings.length, 0);
  const w11 = mkDepRepo(11);
  assert.equal(w11.score, 99);
  assert.equal(w11.findings[0]?.severity, 'medium');
  const w25 = mkDepRepo(25);
  assert.equal(w25.score, 85);
  assert.equal(w25.findings[0]?.severity, 'medium');
  const w26 = mkDepRepo(26);
  assert.equal(w26.score, 84);
  assert.equal(w26.findings[0]?.severity, 'high');
  assert.equal(mkDepRepo(60).score, 65);

  const pkgsClean: Record<string, Record<string, unknown>> = { '': { name: 'r' } };
  for (let i = 0; i < 50; i++) pkgsClean[`node_modules/p${i}`] = { license: 'MIT' };
  for (let i = 0; i < 5; i++) pkgsClean[`node_modules/dev${i}`] = { dev: true };
  const lockOk = mkRepo({ 'package-lock.json': JSON.stringify({ packages: pkgsClean }) });
  const wLockOk = scoreWeight(lockOk, collectFacts(lockOk));
  checkDimShape(wLockOk);
  assert.equal(wLockOk.score, 100);
  assert.equal(wLockOk.findings.length, 0);
  assert.equal(wLockOk.metrics['transitiveTotal'], 55);
  assert.equal(wLockOk.metrics['transitiveProd'], 50);

  const pkgsDirty: Record<string, Record<string, unknown>> = { '': { name: 'r' }, 'node_modules/nol1': {}, 'node_modules/nol2': { license: '  ' } };
  for (let i = 0; i < 49; i++) pkgsDirty[`node_modules/p${i}`] = { license: 'MIT' };
  const lockBad = mkRepo({ 'package-lock.json': JSON.stringify({ packages: pkgsDirty }) });
  const wLockBad = scoreWeight(lockBad, collectFacts(lockBad));
  checkDimShape(wLockBad);
  assert.equal(wLockBad.score, 93);
  assert.equal(wLockBad.partner.ok, false);
  assert.equal(wLockBad.findings.find((f) => f.id === 'weight:transitive-prod-bloat')?.penalty, 1);
  assert.equal(wLockBad.findings.find((f) => f.id === 'weight:unlicensed-transitive')?.penalty, 6);

  const leakMan = mkRepo({
    'artifacts.manifest.json': JSON.stringify({ nonShippingBuckets: ['lab'], entries: { 'packages/lab': { bucket: 'lab', shipsToClients: true } } }),
    'packages/lab/a.ts': 'export const a = 1;\n',
  });
  const wLeak = scoreWeight(leakMan, collectFacts(leakMan));
  checkDimShape(wLeak);
  assert.equal(wLeak.score, 75);
  assert.equal(wLeak.partner.ok, false);
  assert.equal(wLeak.metrics['shippedEntries'], 1);
  assert.equal(wLeak.findings[0]?.id, 'weight:manifest-nonshipping-leak');
  assert.match(wLeak.summary, /shippedFiles=1/);

  const shipMan = mkRepo({ 'artifacts.manifest.json': JSON.stringify({ entries: { 'packages/core': { bucket: 'core', shipsToClients: true } } }) });
  const baseFacts = collectFacts(shipMan);
  const templateFile = collectFacts(mkRepo({ 'src/a.ts': 'x' })).files[0];
  assert.ok(templateFile !== undefined);
  const syntheticFiles = [
    ...Array.from({ length: 1001 }, (_, i) => ({ ...templateFile, rel: `packages/core/f${i}.ts`, bytes: 10 })),
    { ...templateFile, rel: 'assets/big1.bin', bytes: 2_097_153 },
    { ...templateFile, rel: 'assets/exact.bin', bytes: 2_097_152 },
    { ...templateFile, rel: 'fixtures/big.bin', kind: 'fixture' as const, bytes: 5_000_000 },
    { ...templateFile, rel: 'package-lock.json', bytes: 5_000_000 },
  ];
  const synthFacts: Facts = { ...baseFacts, files: syntheticFiles };
  const wSynth = scoreWeight(shipMan, synthFacts);
  checkDimShape(wSynth);
  assert.equal(wSynth.score, 82);
  assert.equal(wSynth.partner.ok, false);
  assert.equal(wSynth.findings.find((f) => f.id === 'weight:client-ship-bloat')?.penalty, 8);
  assert.equal(wSynth.findings.find((f) => f.id === 'weight:oversized-blobs')?.penalty, 10);
  assert.equal(wSynth.metrics['oversizedBlobs'], 1);
});

test('web: N/A, stripHtmlTagsForCopy, clean web, and dirty HTML + JSX checks', () => {
  const stripped = stripHtmlTagsForCopy('<div>hi\n<script>\n10x\n</script><style>\n.x{}\n</style><!--\n10x\n--></div>');
  assert.equal(stripped.split('\n').length, 8);
  assert.equal(stripped.trim(), 'hi');
  assert.ok(!stripped.includes('undefined'));

  const noWeb = mkRepo({ 'src/a.ts': 'export const a = 1;\n', 'fixtures/a.html': '<img src="a">' });
  const wNa = scoreWeb(collectFacts(noWeb));
  checkDimShape(wNa);
  assert.equal(wNa.status, 'N/A');
  assert.equal(wNa.score, null);
  assert.deepEqual(wNa.metrics, { webAssets: 0, htmlFiles: 0, cssFiles: 0, jsxFiles: 0 });

  const cleanHtml = [
    '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Ok</title></head>',
    '<body><img src="a" alt="ok"><a target="_blank" rel="noopener">x</a></body></html>',
  ].join('');
  const cleanWeb = mkRepo({
    'index.html': cleanHtml,
    'app.css': 'body { color: #000; }\n',
    'App.tsx': 'export const A = () => <><img src="a" alt="ok" /><img {...props} /></>;\n',
    'App.test.tsx': 'export const T = () => <img src="x" />;\n',
  });
  const wClean = scoreWeb(collectFacts(cleanWeb));
  checkDimShape(wClean);
  assert.equal(wClean.status, 'MEASURED');
  assert.equal(wClean.score, 100);
  assert.equal(wClean.partner.ok, true);
  assert.equal(wClean.metrics['webAssets'], 4);

  const jsProto = ['java', 'script:alert(1)'].join('');
  const imgs = Array.from({ length: 5 }, (_, i) => `<img src="${i}">`).join('');
  const badHtml = [
    '<!doctype html><html><head><title></title></head>',
    `<body>${imgs}<a target="_blank" href="${jsProto}">x</a><p>We are 10x faster!</p></body></html>`,
  ].join('');
  const dirtyWeb = mkRepo({
    'frag.html': '<p>fragment</p>',
    'bad.html': badHtml,
    'App.tsx': 'export const A = () => <img src="a" />;\n',
  });
  const wDirty = scoreWeb(collectFacts(dirtyWeb));
  checkDimShape(wDirty);
  assert.equal(wDirty.score, 7);
  assert.equal(wDirty.partner.ok, false);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:missing-viewport')?.penalty, 15);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:missing-alt')?.penalty, 36);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:missing-alt')?.samples.length, 5);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:doc-metadata')?.penalty, 16);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:unsourced-hype')?.penalty, 10);
  assert.equal(wDirty.findings.find((f) => f.id === 'web:unsourced-hype')?.samples[0]?.file, 'bad.html');
  assert.equal(wDirty.findings.find((f) => f.id === 'web:unsafe-links')?.penalty, 16);
  assert.deepEqual(wDirty.metrics, {
    webAssets: 3, htmlFiles: 2, cssFiles: 0, jsxFiles: 1,
    missingViewport: 1, missingAlt: 6, unsourcedHype: 1, unsafeLinks: 2,
  });
});

test('agent-readiness: boot doc budgets, root dir sprawl, and manifest validation', () => {
  const cleanDir = mkRepo({
    'AGENTS.md': 'a'.repeat(4096),
    'CLAUDE.md': 'b'.repeat(4096),
    'layers.json': '{"order":["core"],"packages":{"core":0}}',
    'SOURCES.json': '[{"url":"https://example.com"}]',
    'site-facts.json': '{"title":"ok"}',
    'd1/f': '1', 'd2/f': '1', 'd3/f': '1', 'd4/f': '1', 'd5/f': '1', 'd6/f': '1',
    '.git/f': '1', 'node_modules/f': '1', 'dist/f': '1',
  });
  const aClean = scoreAgentReadiness(cleanDir);
  checkDimShape(aClean);
  assert.equal(aClean.score, 100);
  assert.equal(aClean.partner.ok, true);
  assert.equal(aClean.metrics['topLevelDirs'], 6);
  assert.equal(aClean.metrics['validManifests'], 3);

  const missingDir = mkRepo({});
  const aMiss = scoreAgentReadiness(missingDir);
  checkDimShape(aMiss);
  assert.equal(aMiss.score, 75);
  assert.equal(aMiss.partner.ok, false);
  assert.equal(aMiss.metrics['agentsMdBytes'], -1);
  assert.equal(aMiss.findings[0]?.id, 'agent:missing-agents-md');

  const emptyDir = mkRepo({ 'AGENTS.md': '' });
  const aEmpty = scoreAgentReadiness(emptyDir);
  checkDimShape(aEmpty);
  assert.equal(aEmpty.score, 75);
  assert.equal(aEmpty.findings[0]?.id, 'agent:empty-agents-md');

  const bigDir = mkRepo({
    'AGENTS.md': 'a'.repeat(4097),
    'CLAUDE.md': 'b'.repeat(5121),
    'd1/f': '1', 'd2/f': '1', 'd3/f': '1', 'd4/f': '1', 'd5/f': '1', 'd6/f': '1', 'd7/f': '1', 'd8/f': '1',
    'SOURCES.json': '{"ok":true}',
  });
  const aBig = scoreAgentReadiness(bigDir);
  checkDimShape(aBig);
  assert.equal(aBig.score, 87);
  assert.equal(aBig.partner.ok, false);
  assert.equal(aBig.findings.find((f) => f.id === 'agent:oversized-agents-md')?.penalty, 3);
  assert.equal(aBig.findings.find((f) => f.id === 'agent:oversized-claude-md')?.penalty, 6);
  const sprawl = aBig.findings.find((f) => f.id === 'agent:root-dir-sprawl');
  assert.equal(sprawl?.penalty, 4);
  assert.equal(sprawl?.samples[0]?.file, 'd1');

  const badMan = mkRepo({ 'AGENTS.md': '# ok\n', 'layers.json': '{bad', 'SOURCES.json': '[]', 'site-facts.json': '{}' });
  const aBadMan = scoreAgentReadiness(badMan);
  checkDimShape(aBadMan);
  assert.equal(aBadMan.score, 56);
  assert.equal(aBadMan.partner.ok, false);
  assert.equal(aBadMan.findings.find((f) => f.id === 'agent:invalid-layers.json')?.penalty, 20);
  assert.equal(aBadMan.findings.find((f) => f.id === 'agent:malformed-SOURCES.json')?.penalty, 12);
  assert.equal(aBadMan.findings.find((f) => f.id === 'agent:malformed-site-facts.json')?.penalty, 12);

  const emptySchema = mkRepo({ 'AGENTS.md': '# ok\n', 'layers.json': '{"order":[],"packages":{}}', 'SOURCES.json': '{}' });
  const aEmptySchema = scoreAgentReadiness(emptySchema);
  checkDimShape(aEmptySchema);
  assert.equal(aEmptySchema.score, 76);
  assert.equal(aEmptySchema.findings.find((f) => f.id === 'agent:malformed-layers.json')?.penalty, 12);
  assert.equal(aEmptySchema.findings.find((f) => f.id === 'agent:malformed-SOURCES.json')?.penalty, 12);
});

test('render: badges color bands, emitBadges, punch list math & sorting, human & agent formatters', () => {
  const cases: readonly [number, string][] = [
    [90, 'brightgreen'], [89.9, 'green'], [80, 'green'], [79.9, 'yellowgreen'], [70, 'yellowgreen'],
    [69.9, 'yellow'], [60, 'yellow'], [59.9, 'orange'], [50, 'orange'], [49.9, 'red'],
  ];
  for (const [s, color] of cases) {
    const b = buildBadges(s, 'B');
    assert.equal(b.score.color, color);
    assert.equal(b.grade.color, color);
    assert.equal(b.score.message, `${s}/100`);
  }

  const badAny = ['export const x: ', 'any = 1;'].join('');
  const manyAny = Array.from({ length: 4 }, (_, i) => badAny.replace('x', `x${i}`)).join('\n');
  const sigDir = mkRepo({ 'src/a.ts': `${manyAny}\nexport function f(v?: string): number { return v!.length; }\n` });
  const sigFacts = collectFacts(sigDir);
  const sigGrade = scoreFacts(sigFacts, SIGNALS_L1_TO_4, CAPS_UNIFIED);
  const firstFailSig = sigGrade.signals.find((s) => s.layer <= 4 && s.applicable && s.score < 1 && s.hits.length >= 4);
  const dupSig = sigGrade.signals.find((s) => s.layer <= 4 && s.applicable && s.score < 1 && s.id !== firstFailSig?.id);
  const c55 = mkCeiling('c:low', 55, 'security', 'low cap', 'fix low', 1, [mkHit('a.ts', 2, 'x')]);
  const c74 = mkCeiling('c:mid', 74, 'hygiene', 'mid cap', 'fix mid', 2, []);
  const cOff: CeilingHit = { ...mkCeiling('c:off', 40, 'security', 'off', 'none', 1, []), binding: false };
  const dupFinding = dupSig ? [mkFinding(`hygiene:${dupSig.id}`, 'medium', 'dup sig', 'fx', 1, 5)] : [];
  const dims: DimensionScore[] = [
    mkDim('security', 'Sec', 'MEASURED', 55, 'bad', mkPartner('p', 'v', false, 'd'),
      [mkFinding('c:low', 'critical', 'dup', 'fx', 1, 45), mkFinding('f:zero', 'low', 'z', 'fx', 1, 0),
        mkFinding('f:tie-hi', 'high', 'tie hi', 'fix a', 2, 20, [mkHit('b.ts', 5, 'd')]),
        mkFinding('f:tie-lo', 'medium', 'tie lo', 'fix b', 1, 10), ...dupFinding], {}),
    mkDim('web', 'Web', 'N/A', null, 'na', mkPartner('p', 'v', true, 'd'), [], {}),
    mkDim('latency', 'Lat', 'MEASURED', 0, 'zero', mkPartner('p', 'v', false, 'd'), [], {}),
  ];
  const punch = buildAgentPunchList(90, 55, [c55, c74, cOff], dims, sigGrade, sigFacts, 2);
  assert.equal(punch[0]?.id, 'c:low');
  assert.equal(punch[0]?.pointsGain, 19);
  assert.equal(punch.find((p) => p.id === 'c:mid')?.pointsGain, 16);
  assert.equal(punch.find((p) => p.id === 'c:mid')?.pointsPerEdit, 8);
  assert.equal(punch.some((p) => p.id === 'c:off' || p.id === 'f:zero'), false);
  assert.equal(punch.filter((p) => p.id === 'c:low').length, 1);
  assert.equal(punch[0]?.rank, 1);
  const idxHi = punch.findIndex((p) => p.id === 'f:tie-hi');
  const idxLo = punch.findIndex((p) => p.id === 'f:tie-lo');
  assert.ok(idxHi >= 0 && idxLo > idxHi);
  const sigFix = punch.find((p) => p.kind === 'signal');
  assert.ok(sigFix !== undefined);
  assert.ok(sigFix.pointsGain > 0 && sigFix.pointsGain < 25);
  if (firstFailSig !== undefined) {
    const fItem = punch.find((p) => p.id === `hygiene:${firstFailSig.id}`);
    assert.ok(fItem !== undefined && fItem.samples.length === 3);
  }
  if (dupSig !== undefined) assert.equal(punch.filter((p) => p.id === `hygiene:${dupSig.id}`).length, 1);

  const card: UnifiedBenchScorecard = {
    schema: UNIFIED_BENCH_SCHEMA, generatedAt: '2026-12-26T00:00:00.000Z',
    target: { name: 'demo', path: '.', files: 3, tsFiles: 1, testFiles: 1 },
    mode: 'fast', elapsedMs: 12, rawOverall: 90, overall: 55, grade: 'F',
    ceilings: [c55, c74], dimensions: dims, agentPunchList: punch, badges: buildBadges(55, 'F'),
  };
  const outDir = join(TMP, 'badges-direct');
  const written = emitBadges(card, outDir);
  assert.equal(written.length, 2);
  assert.equal(parseJson(readFileSync(written[0] ?? '', 'utf8')) !== null, true);

  const human = formatHumanScorecard(card);
  assert.match(human, /^BEDROCK BENCH \| demo \(\.\) \| mode=fast \| 12ms$/m);
  assert.match(human, /\[raw 90\.00, capped by 2 ceiling\(s\)\]/);
  assert.match(human, /ACTIVE CEILINGS:/);
  assert.match(human, /\(a\.ts:2\)/);
  assert.match(human, /\[----------\]/);
  assert.match(human, /\[\.\.\.\.\.\.\.\.\.\.\]/);
  assert.ok(human.includes('\n\nTOP 3 FIXES:\n'));
  assert.match(human, /@ a\.ts:2/);

  const cleanHuman = formatHumanScorecard({ ...card, ceilings: [], agentPunchList: [], overall: 100, rawOverall: 100, grade: 'A+' });
  assert.match(cleanHuman, /none — all measured dimensions clean\./);
  assert.ok(!cleanHuman.includes('ACTIVE CEILINGS:'));

  const ndjson = formatAgentNdjson(card, 2).trim().split('\n');
  assert.equal(ndjson.length, 3);
  const hdr = parseJson(ndjson[0] ?? '');
  assert.deepEqual(hdr, {
    schema: UNIFIED_AGENT_SCHEMA, target: 'demo', mode: 'fast', overall: 55, rawOverall: 90,
    grade: 'F', elapsedMs: 12, ceilings: [{ id: 'c:low', ceiling: 55, count: 1, binding: true }, { id: 'c:mid', ceiling: 74, count: 2, binding: true }],
    totalFixes: punch.length, shown: 2,
  });
});

test('unified orchestrator: parseUnifiedBenchArgs, unifiedBenchMain, and runUnifiedBench edge cases', () => {
  assert.deepEqual(parseUnifiedBenchArgs([]), { dir: '.', mode: 'fast', json: false, agent: false, minScore: null, emitBadges: null, top: 10, help: false });
  assert.deepEqual(parseUnifiedBenchArgs(['-h']), { dir: '.', mode: 'fast', json: false, agent: false, minScore: null, emitBadges: null, top: 10, help: true });
  assert.deepEqual(parseUnifiedBenchArgs(['d', '--full', '--fast', '--json', '--agent', '--min-score', '0', '--emit-badges', 'b', '--top', '1']),
    { dir: 'd', mode: 'fast', json: true, agent: true, minScore: 0, emitBadges: 'b', top: 1, help: false });
  assert.deepEqual(parseUnifiedBenchArgs(['--repo', 'r', '--full', '--min-score', '100']),
    { dir: 'r', mode: 'full', json: false, agent: false, minScore: 100, emitBadges: null, top: 10, help: false });

  assert.equal(parseUnifiedBenchArgs(['--repo']), '--repo requires a directory path');
  assert.equal(parseUnifiedBenchArgs(['--emit-badges']), '--emit-badges requires an output directory');
  assert.equal(parseUnifiedBenchArgs(['--min-score']), '--min-score requires a number between 0 and 100');
  assert.equal(parseUnifiedBenchArgs(['--min-score', 'abc']), '--min-score requires a number between 0 and 100');
  assert.equal(parseUnifiedBenchArgs(['--min-score', '101']), '--min-score must be between 0 and 100');
  assert.equal(parseUnifiedBenchArgs(['--top']), '--top requires a positive integer');
  assert.equal(parseUnifiedBenchArgs(['--top', '0']), '--top requires a positive integer');
  assert.equal(parseUnifiedBenchArgs(['--nope']), 'unknown option: --nope');
  assert.equal(parseUnifiedBenchArgs(['a', 'b']), 'unexpected extra positional argument: b');

  const noPkg = mkRepo({ 'AGENTS.md': '# ok\n' });
  const cardNoPkg = runUnifiedBench(noPkg);
  assert.equal(cardNoPkg.target.name, basename(noPkg));
  assert.equal(cardNoPkg.target.path, basename(noPkg));
  assert.equal(cardNoPkg.target.files, 1);
  assert.equal(cardNoPkg.target.tsFiles, 0);
  assert.equal(cardNoPkg.target.testFiles, 0);
  assert.ok(cardNoPkg.rawOverall > 95 && cardNoPkg.rawOverall <= 100);
  assert.equal(cardNoPkg.overall, cardNoPkg.rawOverall);
  assert.equal(cardNoPkg.grade, 'A+');
  assert.ok(cardNoPkg.elapsedMs >= 0);
  assert.equal(cardNoPkg.badges.grade.message, 'A+');
  assert.equal(runUnifiedBench(noPkg, { displayTarget: 'custom-path' }).target.path, 'custom-path');

  const multiCap = mkRepo({
    'package.json': '{"name":"  mc  ","license":"BSL-1.1"}\n',
    'AGENTS.md': '# ok\n',
    'src/a.ts': `${['const q = `SELECT id FROM u WHERE id = $', '{uid}`;'].join('')}\nexport { q };\n`,
    'src/a.test.ts': `${['test', '.skip("x", () => {});'].join('')}\n`,
  });
  const cardMc = runUnifiedBench(multiCap);
  assert.equal(cardMc.target.name, 'mc');
  assert.equal(cardMc.target.tsFiles, 2);
  assert.equal(cardMc.target.testFiles, 1);
  assert.equal(cardMc.overall, 55);
  assert.ok(cardMc.rawOverall > 55);
  assert.deepEqual(cardMc.ceilings.map((c) => c.id), ['security:denied-spdx', 'security:sql-concat', 'hygiene:skipped-test']);

  const run = (argv: readonly string[]): { readonly code: number; readonly out: string; readonly err: string } => {
    let out = '';
    let err = '';
    const code = unifiedBenchMain(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } });
    return { code, out, err };
  };
  assert.equal(run(['--help']).code, 0);
  const badRes = run(['--bad']);
  assert.equal(badRes.code, 2);
  assert.match(badRes.err, /unknown option: --bad/);
  const missRes = run([join(TMP, 'missing')]);
  assert.equal(missRes.code, 2);
  assert.match(missRes.err, /target directory does not exist/);
  assert.equal(run([join(noPkg, 'AGENTS.md')]).code, 2);

  const badgeOut = join(TMP, 'cli-badges');
  const rAgent = run([noPkg, '--full', '--agent', '--top', '1', '--emit-badges', badgeOut, '--min-score', '0']);
  assert.equal(rAgent.code, 0);
  assert.equal(rAgent.err, '');
  assert.match(rAgent.out, /"mode":"full"/);

  const rJson = run([noPkg, '--json']);
  assert.equal(rJson.code, 0);
  assert.match(rJson.out, /"siso\.bench-scorecard\/1"/);

  const rFailMin = run([noPkg, '--min-score', '100']);
  assert.equal(rFailMin.code, 1);
  assert.match(rFailMin.err, /below --min-score 100/);
});

const agentRows = [
  { folder: 'runtime', order: 0, mayImport: [] },
  { folder: 'fleet', order: 1, mayImport: ['runtime'] },
  { folder: 'work', order: 2, mayImport: ['runtime', 'fleet'] },
  { folder: 'bin', order: 3, mayImport: ['runtime', 'fleet', 'work'] },
  { folder: 'docs', order: null, mayImport: [] },
  { folder: '_archive', order: null, mayImport: [], importForbidden: true },
];
const machineRows = {
  core: { mayUse: [] }, ops: { mayUse: ['core'] }, bin: { mayUse: ['core', 'ops'] },
  tests: { mayUse: ['core', 'ops', 'bin'] }, docs: { mayUse: [] }, _archive: { mayUse: [], forbidden: true },
};
const library = { schema: 'great-library.layers/1', order: ['schemas', 'catalogs', 'engines', 'web'], outside_the_order: ['docs', '_archive'] };
const native = (layers: unknown) => ({ schema: 'siso.layers/1', layers });
const bedrock = { order: ['core'], packages: { 'packages/app': 'core' } };
const readiness = (layers: unknown, extra: Record<string, string> = {}) =>
  scoreAgentReadiness(mkRepo({ 'AGENTS.md': 'ok', 'layers.json': JSON.stringify(layers), ...extra }));

test('readiness checks native layer profiles and their mandatory files independently of the valid fraction', () => {
  for (const [id, layers] of Object.entries({ 'agent-os': native(agentRows), 'bedrock-machine': native(machineRows), 'great-library': library })) {
    const schema = id === 'great-library' ? 'great-library.sources/1' : 'siso.sources/1';
    const sources = { 'SOURCES.json': JSON.stringify({ schema, sources: [{ name: 'tool' }] }) };
    const key = id === 'agent-os' ? 'repo' : 'repository';
    const facts = { 'site-facts.json': JSON.stringify({ schema: 'siso.site-facts/1', [key]: `siso-os/${id}` }) };
    const noLayers = scoreAgentReadiness(mkRepo({ 'AGENTS.md': 'ok', ...sources }));
    assert.equal(noLayers.partner.ok, false);
    assert.deepEqual(noLayers.findings.map((f) => f.id), ['agent:missing-layers.json', 'agent:missing-site-facts.json']);
    checkDimShape(noLayers);
    const complete = readiness(layers, { ...sources, ...facts });
    assert.equal(complete.partner.ok, true, id);
    assert.equal(complete.score, 100);
    assert.equal(complete.metrics['validManifests'], 3);
    assert.deepEqual(readiness(layers, sources).findings.map((f) => f.id), ['agent:missing-site-facts.json']);
    assert.deepEqual(readiness(layers, facts).findings.map((f) => f.id), ['agent:missing-SOURCES.json']);
    const bare = readiness(layers);
    assert.match(bare.summary, /manifests=1\/1/);
    assert.equal(bare.partner.ok, false);
    assert.equal(bare.score, 76);
    assert.equal(readiness(layers, { ...sources, 'site-facts.json': '{"other":1}' }).partner.ok, false);
    for (const bad of [{ schema, sources: [] }, { schema, sources: [null] }, { schema: 'unknown', sources: [{}] }]) {
      assert.equal(readiness(layers, { ...facts, 'SOURCES.json': JSON.stringify(bad) }).partner.ok, false);
    }
  }
});

test('readiness requires facts for Bedrock with no native sources, also when the layers file goes missing', () => {
  const missing = readiness(bedrock);
  assert.match(missing.summary, /manifests=1\/1/);
  assert.deepEqual(missing.findings.map((f) => f.id), ['agent:missing-site-facts.json']);
  assert.equal(missing.partner.ok, false);
  const declared = { 'AGENTS.md': 'ok', 'ECOSYSTEM.json': '{"inspection":{"id":"bedrock"}}' };
  const facts = { schema: 'siso.site-facts/2', id: 'bedrock', domain: 'bedrock', counts: [], results: [],
    inputsSha256: 'a'.repeat(64), inventorySha256: 'b'.repeat(64) };
  const complete = { ...declared, 'site-facts.json': JSON.stringify(facts) };
  assert.equal(readiness(bedrock, complete).partner.ok, true);
  assert.equal(readiness(bedrock, { ...declared, 'site-facts.json': '{"other":1}' }).partner.ok, false);
  assert.equal(readiness(native(agentRows), complete).metrics['validManifests'], 0);
  assert.deepEqual(scoreAgentReadiness(mkRepo(complete)).findings.map((f) => f.id), ['agent:malformed-site-facts.json', 'agent:missing-layers.json']);
  for (const bad of [{ id: 'other' }, { domain: 'other' }, { counts: {} }, { results: null }, { inputsSha256: '' }, { inventorySha256: 123 }]) {
    assert.equal(readiness(bedrock, { ...declared, 'site-facts.json': JSON.stringify({ ...facts, ...bad }) }).partner.ok, false);
  }
  assert.equal(readiness(native(machineRows), { 'site-facts.json': JSON.stringify({ ...facts, id: 'bedrock-machine' }) }).metrics['validManifests'], 2);
});

test('readiness refuses malformed layer orders, duplicate folders and invalid dependencies', () => {
  const first = agentRows[0];
  for (const invalid of [null, {}, native([]), native([null]), native([first, first]), native([{ ...first, folder: '' }]),
    native([{ ...first, order: 1 }]), native([{ ...first, mayImport: ['later'] }]), native([{ ...first, mayImport: false }]),
    native({}), native({ core: {} }), native({ core: { mayUse: ['core'] } }), native({ core: { mayUse: ['missing'] } }),
    native({ ...machineRows, ops: { mayUse: ['_archive'] } }), native({ core: { mayUse: [0] } }),
    { ...library, outside_the_order: ['web'] }, { ...library, order: ['web', 'web'] }, { ...library, order: [] },
    { ...bedrock, packages: {} }, { ...bedrock, packages: { x: 'other' } }, { ...bedrock, packages: { x: 1 } }]) {
    assert.equal(readiness(invalid).findings[0]?.id, 'agent:malformed-layers.json', JSON.stringify(invalid));
  }
});
