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

test('rule-hygiene: demotes noisy rules (>10% suppression) and reaps idle rules (>90d)', () => {
  const now = Date.UTC(2026, 11, 10);
  const day = 86_400_000;
  const jsonl = [
    JSON.stringify({ ruleId: 'money/float', kind: 'fire', tsMs: now - 2 * day }),
    JSON.stringify({ ruleId: 'money/float', kind: 'fix', tsMs: now - day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fire', tsMs: now - 5 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fire', tsMs: now - 4 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fire', tsMs: now - 3 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'fire', tsMs: now - 2 * day }),
    JSON.stringify({ ruleId: 'style/noisy', kind: 'suppress', tsMs: now - day }),
    JSON.stringify({ ruleId: 'legacy/ancient', kind: 'fire', tsMs: now - 120 * day }),
  ].join('\n');
  const events = parseLedger(jsonl);
  const report = evaluateRuleHygiene(['money/float', 'style/noisy', 'legacy/ancient', 'never/fired'], events, now);
  assert.equal(report.healthy, 1);
  assert.deepEqual(report.demoteNoisy.map((r) => r.ruleId), ['style/noisy']);
  assert.deepEqual(report.reapIdle.map((r) => r.ruleId), ['legacy/ancient', 'never/fired']);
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
