import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateRuleHygiene, parseLedger } from './rule-hygiene.ts';
import { runBurnIn } from './burn-in.ts';
import { getArtifact, putArtifact, signSigV4 } from '../testloop/remote-cache.ts';
import { assertSafeSandboxProject, buildCloudBoxPlan, FENCED_ORG_SEGMENTS } from '../host/cloud-box.ts';

test('rule-hygiene: puts noisy rules on probation (>=10% effective FP) and reaps idle rules (>90d)', () => {
  const now = Date.UTC(2026, 11, 10);
  const day = 86_400_000;
  const jsonl = [
    JSON.stringify({ ruleId: 'money/float', kind: 'fire', tsMs: now - 2 * day }),
    JSON.stringify({ ruleId: 'money/float', kind: 'fix', tsMs: now - day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fix', tsMs: now - 5 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fix', tsMs: now - 4 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fix', tsMs: now - 3 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fix', tsMs: now - 2 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'suppress', tsMs: now - day }),
    JSON.stringify({ ruleId: 'legacy/ancient', kind: 'fire', tsMs: now - 120 * day }),
  ].join('\n');
  const events = parseLedger(jsonl);
  const report = evaluateRuleHygiene(['money/float', 'style/noisy', 'legacy/ancient', 'never/fired'], events, now);
  assert.equal(report.healthy, 1);
  assert.deepEqual(report.probation.map((r) => r.ruleId), ['style/noisy']);
  assert.deepEqual(report.disable, []);
  assert.deepEqual(report.demoteNoisy.map((r) => r.ruleId), ['style/noisy'], 'demoteNoisy keeps PROBATION + DISABLE');
  assert.deepEqual(report.reapIdle.map((r) => r.ruleId), ['legacy/ancient', 'never/fired']);
  const noisy = report.rules.find((r) => r.ruleId === 'style/noisy');
  assert.equal(noisy?.effectiveFpRate, 0.2);
  assert.equal(noisy?.suppressionRate, noisy?.effectiveFpRate);
});

const HDAY = 86_400_000;
const HNOW = Date.UTC(2026, 11, 10);
const evs = (ruleId: string, kind: 'fire' | 'suppress' | 'fix' | 'ignore', n: number, ageDays = 1) =>
  Array.from({ length: n }, () => ({ ruleId, kind, tsMs: HNOW - ageDays * HDAY }));
const verdictOf = (report: ReturnType<typeof evaluateRuleHygiene>, id: string) => report.rules.find((r) => r.ruleId === id);

test('rule-hygiene: the FP denominator is fixed + suppressed + ignored; fire events never dilute it', () => {
  // 3 suppressed of 10 responses = 30% > 25%: DISABLE, even with 100 extra fire events that the old denominator counted.
  const loud = [...evs('style/loud', 'fire', 100), ...evs('style/loud', 'fix', 7), ...evs('style/loud', 'suppress', 3)];
  const r = evaluateRuleHygiene(['style/loud'], loud, HNOW);
  assert.equal(verdictOf(r, 'style/loud')?.verdict, 'DISABLE');
  assert.equal(verdictOf(r, 'style/loud')?.effectiveFpRate, 0.3);
  assert.deepEqual(r.disable.map((x) => x.ruleId), ['style/loud']);
  assert.deepEqual(r.demoteNoisy.map((x) => x.ruleId), ['style/loud']);
  // Exactly 25% is probation, not disable (strictly greater disables).
  const edge = evaluateRuleHygiene(['style/edge'], [...evs('style/edge', 'fix', 6), ...evs('style/edge', 'suppress', 2)], HNOW);
  assert.equal(verdictOf(edge, 'style/edge')?.verdict, 'PROBATION');
  // Exactly 10%: probation. Just under: healthy.
  const ten = evaluateRuleHygiene(['style/ten'], [...evs('style/ten', 'fix', 9), ...evs('style/ten', 'suppress', 1)], HNOW);
  assert.equal(verdictOf(ten, 'style/ten')?.verdict, 'PROBATION');
  assert.deepEqual(ten.probation.map((x) => x.ruleId), ['style/ten']);
  const nine = evaluateRuleHygiene(['style/nine'], [...evs('style/nine', 'fix', 10), ...evs('style/nine', 'suppress', 1)], HNOW);
  assert.equal(verdictOf(nine, 'style/nine')?.verdict, 'HEALTHY');
  // An `ignore` is an effective false positive: it counts in the numerator and the denominator (2 of 2+8 = 20%).
  const ign = evaluateRuleHygiene([], [...evs('style/ign', 'ignore', 2), ...evs('style/ign', 'fix', 8)], HNOW);
  assert.equal(verdictOf(ign, 'style/ign')?.ignored, 2);
  assert.equal(verdictOf(ign, 'style/ign')?.effectiveFpRate, 0.2);
  assert.equal(verdictOf(ign, 'style/ign')?.verdict, 'PROBATION');
  const mixed = evaluateRuleHygiene([], [...evs('style/mix', 'ignore', 2), ...evs('style/mix', 'suppress', 2),
    ...evs('style/mix', 'fix', 6)], HNOW);
  assert.equal(verdictOf(mixed, 'style/mix')?.verdict, 'DISABLE', 'suppressed + ignored = 40% > 25%');
  // Below minObservations no verdict on noise, however high the rate.
  const thin = evaluateRuleHygiene(['style/thin'], evs('style/thin', 'suppress', 4), HNOW);
  assert.notEqual(verdictOf(thin, 'style/thin')?.verdict, 'DISABLE');
  assert.notEqual(verdictOf(thin, 'style/thin')?.verdict, 'PROBATION');
  assert.equal(parseLedger(JSON.stringify({ ruleId: 'a/b', kind: 'ignore', tsMs: 1 }))[0]?.kind, 'ignore');
  // Thresholds compare the unrounded rate: 0.09999 would round to 10% and 0.25001 to 25%.
  const under = evaluateRuleHygiene([], [...evs('style/u', 'suppress', 9_999), ...evs('style/u', 'fix', 90_001)], HNOW);
  assert.equal(verdictOf(under, 'style/u')?.verdict, 'HEALTHY', '9.999% is under the 10% probation line');
  const over = evaluateRuleHygiene([], [...evs('style/o', 'suppress', 25_001), ...evs('style/o', 'fix', 74_999)], HNOW);
  assert.equal(verdictOf(over, 'style/o')?.verdict, 'DISABLE', '25.001% is over the 25% disable line');
  assert.throws(() => parseLedger(JSON.stringify({ ruleId: 'a/b', kind: 'shrug', tsMs: 1 })), /bad kind/);
});

test('rule-hygiene: Tier-0 rules are never reaped and never auto-disabled; Tier-1 idle rules are reaped', () => {
  const events = [
    ...evs('secret/aws-key', 'fix', 2, 400), ...evs('secret/aws-key', 'suppress', 8, 400),
    ...evs('money/float-arith', 'fire', 1, 200),
    ...evs('local/custom-guard', 'fix', 1, 300), ...evs('local/custom-guard', 'suppress', 9, 300),
    ...evs('style/old', 'fire', 1, 200),
  ];
  const r = evaluateRuleHygiene(['locks/floor', 'secret/aws-key', 'money/float-arith', 'local/custom-guard', 'style/old', 'style/never'], events, HNOW,
    { tier0RuleIds: ['local/custom-guard'], isTier0: (id) => id === 'locks/floor' });
  for (const id of ['locks/floor', 'secret/aws-key', 'money/float-arith', 'local/custom-guard']) {
    assert.equal(verdictOf(r, id)?.tier, 0, id);
    assert.equal(verdictOf(r, id)?.verdict, 'HEALTHY', id);
  }
  assert.match(verdictOf(r, 'secret/aws-key')?.reason ?? '', /manual review/);
  assert.match(verdictOf(r, 'local/custom-guard')?.reason ?? '', /manual review/);
  assert.match(verdictOf(r, 'money/float-arith')?.reason ?? '', /never reaped/);
  assert.deepEqual(r.reapIdle.map((x) => x.ruleId), ['style/never', 'style/old']);
  assert.deepEqual(r.disable, []);
  assert.equal(verdictOf(r, 'style/old')?.tier, 1);
  assert.equal(r.healthy, 4);
  // Without the policy hook the same custom id is Tier 1: 90% FP over 10 responses disables it.
  const plain = evaluateRuleHygiene(['local/custom-guard'], events, HNOW);
  assert.equal(verdictOf(plain, 'local/custom-guard')?.verdict, 'DISABLE');
});

test('burn-in: passes 20x clean runs and flags a 1-in-N flaky test immediately', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-burnin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clean = await runBurnIn(process.execPath, ['-e', 'process.exit(0)'], { runs: 20, concurrency: 2 });
  assert.equal(clean.ok, true);
  assert.equal(clean.passed, 20);
  assert.equal(clean.flaky, false);

  const counterFile = join(dir, 'n.txt');
  writeFileSync(counterFile, '0');
  const flakeScript = [
    `const fs = require('node:fs');`,
    `const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;`,
    `fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));`,
    `process.exit(n === 3 ? 1 : 0);`,
  ].join('');
  const flaky = await runBurnIn(process.execPath, ['-e', flakeScript], { runs: 6, concurrency: 1 });
  assert.equal(flaky.ok, false);
  assert.equal(flaky.flaky, true);
  assert.equal(flaky.failed, 1);
});

test('remote-cache: SigV4 signs requests, roundtrips bytes, and rejects tampered remote payloads', async (t) => {
  const store = new Map<string, Buffer>();
  const seenAuth: string[] = [];
  const server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? '');
    const key = req.url ?? '/';
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        store.set(key, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      const val = store.get(key);
      if (!val) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(val);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const cfg = {
    endpoint: `http://127.0.0.1:${addr.port}`,
    bucket: 'test-bucket',
    accessKeyId: 'AKIAEXAMPLEKEYID',
    secretAccessKey: 'example-secret-key-for-local-loopback-test',
  };
  const payload = Buffer.from('verified-build-artifact-v1');
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const put = await putArtifact(cfg, 'unit/artifact', payload, new Date(Date.UTC(2026, 11, 10)));
  assert.equal(put.ok, true);
  assert.equal(put.sha256, expectedSha);
  assert.ok(seenAuth[0]?.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEKEYID/20261210/auto/s3/aws4_request'));

  const hit = await getArtifact(cfg, 'unit/artifact', expectedSha, new Date(Date.UTC(2026, 11, 10)));
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.bytes, payload);

  // Planted tamper fault: corrupt stored bytes -> must reject with sha-mismatch!
  const storedKey = [...store.keys()][0] ?? '';
  store.set(storedKey, Buffer.from('corrupted-bytes'));
  const tampered = await getArtifact(cfg, 'unit/artifact', expectedSha, new Date(Date.UTC(2026, 11, 10)));
  assert.equal(tampered.hit, false);
  assert.match(tampered.reason ?? '', /sha-mismatch/);

  const sig = signSigV4(cfg, 'HEAD', 'bedrock-cache/x', Buffer.alloc(0), new Date(Date.UTC(2026, 11, 10)));
  assert.ok(sig.headers['x-amz-content-sha256']);
});

test('cloud-box: builds zero-IAM SPOT plan with auto-shutdown and blocks prod and fenced-org project names', () => {
  const plan = buildCloudBoxPlan({ project: 'siso-bedrock-sandbox', name: 'agent-box-01', size: '32g', ttlMinutes: 90 });
  assert.equal(plan.profile.machineType, 't2d-standard-8');
  assert.equal(plan.estMaxCostCents, 21);
  assert.ok(plan.createArgs.includes('--provisioning-model=SPOT'));
  assert.ok(plan.createArgs.includes('--instance-termination-action=DELETE'));
  assert.ok(plan.createArgs.includes('--no-service-account'));
  assert.ok(plan.createArgs.includes('--no-scopes'));
  assert.ok(plan.createArgs.some((a) => a.includes('--on-active=90m /sbin/poweroff')));

  const acme = new Set([createHash('sha256').update('acme').digest('hex')]);
  assert.throws(() => assertSafeSandboxProject('acme-dev-sandbox', acme), /FORBIDDEN_PROJECT_FENCE: .*fenced org/);
  assert.doesNotThrow(() => assertSafeSandboxProject('acme-dev-sandbox'), 'a segment fenced by no hash passes');
  assert.equal(FENCED_ORG_SEGMENTS.size, 1, 'the private org stays fenced (its name lives only as a hash)');
  assert.throws(() => assertSafeSandboxProject('client-prod-main'), /FORBIDDEN_PROJECT_FENCE/);
  assert.throws(() => assertSafeSandboxProject('live-ops'), /FORBIDDEN_PROJECT_FENCE/);
});

test('rule-hygiene edges: minObservations exactly, reasons, formal/ is Tier 0, suppressions never refresh activity', () => {
  // Exactly minObservations (5) responses is enough for a verdict, and each verdict says why.
  const dis = verdictOf(evaluateRuleHygiene([], [...evs('style/d', 'suppress', 2), ...evs('style/d', 'fix', 3)], HNOW), 'style/d');
  assert.equal(dis?.verdict, 'DISABLE');
  assert.match(dis?.reason ?? '', /effective FP rate 40\.0% exceeds 25\.0% over 5 responses/);
  const pro = verdictOf(evaluateRuleHygiene([], [...evs('style/p', 'suppress', 1), ...evs('style/p', 'fix', 4)], HNOW), 'style/p');
  assert.equal(pro?.verdict, 'PROBATION');
  assert.match(pro?.reason ?? '', /effective FP rate 20\.0% at or above 10\.0% over 5 responses/);
  // No responses yet: the rate is 0, never NaN.
  const quiet = verdictOf(evaluateRuleHygiene([], evs('style/q', 'fire', 3), HNOW), 'style/q');
  assert.equal(quiet?.effectiveFpRate, 0);
  assert.equal(quiet?.verdict, 'HEALTHY');
  // formal/ rules are Tier 0: noisy, yet only flagged for manual review.
  const formal = verdictOf(evaluateRuleHygiene([], [...evs('formal/inv', 'suppress', 9), ...evs('formal/inv', 'fix', 1)], HNOW), 'formal/inv');
  assert.equal(formal?.tier, 0);
  assert.equal(formal?.verdict, 'HEALTHY');
  assert.match(formal?.reason ?? '', /manual review/);
  // A Tier-0 rule last active exactly maxIdleDays ago is not idle yet; a day later it is (and still never reaped).
  const at90 = verdictOf(evaluateRuleHygiene([], evs('secret/k', 'fire', 1, 90), HNOW), 'secret/k');
  assert.doesNotMatch(at90?.reason ?? '', /idle/);
  const at91 = verdictOf(evaluateRuleHygiene([], evs('secret/k', 'fire', 1, 91), HNOW), 'secret/k');
  assert.match(at91?.reason ?? '', /Tier 0: idle, but never reaped/);
  // A fix 200 days ago is the last activity; a suppression yesterday does not make the rule live again.
  const stale = verdictOf(evaluateRuleHygiene([], [...evs('style/s', 'fix', 1, 200), ...evs('style/s', 'suppress', 1, 1)], HNOW), 'style/s');
  assert.equal(stale?.daysSinceLastFire, 200);
  assert.equal(stale?.verdict, 'REAP_IDLE');
});
