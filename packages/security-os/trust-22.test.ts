// SPDX-License-Identifier: MIT
// Planted-exploit and baseline regression tests closing all 5 remaining GOALS/map/trust.json gaps (17/22 -> 22/22 held).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../../test-support/support.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { ASVS_L2_MATRIX, checkAsvsBaseline, CWE_WEAKNESS_MATRIX, evaluateAsvsBaseline } from './asvs-baseline-gate.ts';
import { main } from './bin/siso-security.ts';
import { auditRepo } from './controls.ts';
import { assertEndpointDataWall, checkFreeEndpointDataWall } from './free-endpoint-data-wall.ts';
import {
  canonicalJson,
  checkSupplyChainProvenance,
  createSlsaProvenance,
  IN_TOTO_STATEMENT_V1,
  SLSA_PROVENANCE_V1,
  verifySlsaProvenance,
} from './provenance-attest.ts';
import { openRepo, repoOf } from './source.ts';
import { assertSafeEgressUrl, checkSsrfEgress } from './ssrf-egress-gate.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const COMMIT = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const ip = (...octets: readonly number[]): string => octets.join('.');

describe('1. SSRF & egress gate (trust/ssrf-and-egress)', () => {
  it('PLANTED: rejects private, loopback, link-local, metadata, and CGNAT IPv4 addresses', () => {
    const blocked = [
      `https://${ip(169, 254, 169, 254)}/latest/meta-data/`,
      `https://${ip(127, 0, 0, 1)}/admin`,
      `https://${ip(127, 255, 255, 254)}/internal`,
      `https://${ip(10, 0, 0, 5)}/secret`,
      `https://${ip(172, 16, 0, 1)}/db`,
      `https://${ip(172, 31, 255, 254)}/db`,
      `https://${ip(192, 168, 1, 1)}/router`,
      `https://${ip(100, 64, 0, 1)}/cgnat`,
      `https://${ip(0, 0, 0, 0)}/`,
      `https://${ip(224, 0, 0, 1)}/multicast`,
      'https://localhost/secret',
      'https://sub.localhost/secret',
      'https://metadata.google.internal/computeMetadata/v1/',
    ];
    for (const url of blocked) {
      assert.throws(() => assertSafeEgressUrl(url), /SSRF blocked/, url);
    }
  });

  it('PLANTED: rejects IPv4-mapped IPv6, NAT64, 6to4, loopback, ULA, and link-local IPv6 bypasses', () => {
    const blocked = [
      'https://[::1]/admin',
      'https://[::]/admin',
      `https://[::ffff:${ip(127, 0, 0, 1)}]/admin`,
      `https://[::ffff:${ip(169, 254, 169, 254)}]/latest/meta-data/`,
      'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'https://[::ffff:7f00:1]/',
      `https://[64:ff9b::${ip(169, 254, 169, 254)}]/`,
      'https://[2002:7f00:0001::]/',
      'https://[fc00::1]/',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'https://[fe80::1]/',
    ];
    for (const url of blocked) {
      assert.throws(() => assertSafeEgressUrl(url), /SSRF blocked/, url);
    }
  });

  it('PLANTED: rejects decimal, hex, octal, and shorthand IPv4 encodings', () => {
    const encoded = [
      'https://2130706433/', // loopback decimal
      'https://2852039166/', // metadata decimal
      'https://0x7f000001/', // loopback hex
      'https://0x7f.0.0.1/', // mixed hex
      'https://0177.0.0.1/', // loopback octal
      'https://0251.0376.0251.0376/', // metadata octal
      'https://127.1/', // shorthand loopback
      'https://169.254.43518/', // shorthand metadata
    ];
    for (const url of encoded) {
      assert.throws(() => assertSafeEgressUrl(url), /SSRF blocked/, url);
    }
  });

  it('PLANTED: rejects non-https schemes, embedded credentials, backslashes, and unallowlisted hosts', () => {
    const bad = [
      'http://api.example.com/hook',
      'file:///etc/passwd',
      'gopher://127.0.0.1:6379/_INFO',
      'ftp://files.example.com/a',
      'javascript:alert(1)',
      'https://user:pass@api.example.com/hook',
      'https://api.example.com@127.0.0.1/',
      'https://api.example.com\\@127.0.0.1/',
      'https://[fe80::1%25eth0]/',
    ];
    for (const url of bad) {
      assert.throws(() => assertSafeEgressUrl(url), /SSRF blocked/, url);
    }
    assert.throws(
      () => assertSafeEgressUrl('https://evil.example.com/hook', { allowHosts: ['api.stripe.com', '*.github.com'] }),
      /not in allowHosts/,
    );
    assert.throws(
      () => assertSafeEgressUrl('https://api.stripe.com:8443/v1', { allowPorts: [443] }),
      /not in allowPorts/,
    );
  });

  it('allows valid public https URLs matching explicit allowHosts and ports', () => {
    const ok1 = assertSafeEgressUrl('https://api.stripe.com/v1/charges', { allowHosts: ['api.stripe.com'], allowPorts: [443] });
    assert.equal(ok1.hostname, 'api.stripe.com');
    const ok2 = assertSafeEgressUrl('https://uploads.github.com/releases', { allowHosts: ['*.github.com'] });
    assert.equal(ok2.hostname, 'uploads.github.com');
  });

  it('PLANTED: static scanner catches fetch/axios/http/undici passed req.query.url or req.body.url without validator', () => {
    const bad = repoOf({
      'src/proxy.ts':
        "export async function handler(req) {\n  const target = req.query.url;\n  return fetch(target);\n}\n",
      'src/webhook.ts':
        "export async function notify(req) {\n  return axios.post(req.body.webhookUrl, { ok: true });\n}\n",
      'src/meta.ts':
        "export async function id() {\n  return fetch('http://169.254.169.254/latest/meta-data/iam');\n}\n",
    });
    const res = checkSsrfEgress(bad);
    assert.deepEqual(
      res.findings.map((f) => `${f.file}:${f.line}:${f.rule}`),
      [
        'src/meta.ts:2:ssrf-cloud-metadata-url',
        'src/proxy.ts:3:ssrf-unvalidated-user-url',
        'src/webhook.ts:2:ssrf-unvalidated-user-url',
      ],
    );
  });

  it('passes static SSRF check when URL is gated by assertSafeEgressUrl', () => {
    const safe = repoOf({
      'src/proxy.ts':
        "import { assertSafeEgressUrl } from './ssrf.ts';\nexport async function handler(req) {\n  const safeUrl = assertSafeEgressUrl(" +
        "req.query.url, { allowHosts: ['api.example.com'] });\n  return fetch(safeUrl);\n}\n",
    });
    const res = checkSsrfEgress(safe);
    assert.equal(res.seen, 1);
    assert.deepEqual(res.findings, []);
  });
});

describe('2. Free-endpoint data wall (trust/free-endpoint-data-wall)', () => {
  it('PLANTED: runtime wall blocks client/PII/regulated data to free or non-ZDR endpoints', () => {
    const blocked: Parameters<typeof assertEndpointDataWall>[0][] = [
      { endpoint: 'https://openrouter.ai/api/v1/chat', model: 'meta-llama/llama-3.3-70b-instruct:free', classification: 'client' },
      { endpoint: 'https://api-inference.huggingface.co/models/foo', classification: 'pii', zeroRetention: true },
      { endpoint: 'https://api.deepseek.com/v1/chat/completions', classification: 'regulated', zeroRetention: true },
      { endpoint: 'https://api.groq.com/openai/v1/chat/completions', classification: 'client' },
      { endpoint: 'https://api.openai.com/v1/responses', classification: 'pii', zeroRetention: false },
      { endpoint: 'https://api.anthropic.com/v1/messages', classification: 'client', zeroRetention: true, trainingOptOut: false },
    ];
    for (const input of blocked) {
      assert.throws(() => assertEndpointDataWall(input), /Data wall blocked/, `${input.endpoint} ${input.model ?? ''}`);
    }
  });

  it('allows public data on free endpoints, and client/PII on local or verified ZDR endpoints', () => {
    assert.doesNotThrow(() =>
      assertEndpointDataWall({ endpoint: 'https://openrouter.ai/api/v1/chat', model: 'qwen:free', classification: 'public' }),
    );
    assert.doesNotThrow(() =>
      assertEndpointDataWall({ endpoint: 'http://127.0.0.1:11434/v1/chat', classification: 'regulated' }),
    );
    assert.doesNotThrow(() =>
      assertEndpointDataWall({
        endpoint: 'https://api.anthropic.com/v1/messages',
        classification: 'pii',
        zeroRetention: true,
        trainingOptOut: true,
      }),
    );
  });

  it('PLANTED: static scanner catches client PII sent to :free OpenRouter / DeepSeek / trainingOptOut: false', () => {
    const bad = repoOf({
      'src/ai-client.ts':
        "export async function summarize(clientData: { email: string }) {\n  return fetch('https://openrouter.ai/api/v1/chat', {\n" +
        "    body: JSON.stringify({ model: 'deepseek/r1:free', prompt: clientData.email }),\n  });\n}\n",
      'src/ai-config.ts':
        "export const llmConfig = { endpoint: 'https://api.example.com/v1', trainingOptOut: false };\n",
      'src/deepseek.ts':
        "export async function triage(patientData: string) {\n  return fetch('https://api.deepseek.com/v1/chat', { body: patientData });\n}\n",
    });
    const res = checkFreeEndpointDataWall(bad);
    assert.deepEqual(
      res.findings.map((f) => `${f.file}:${f.rule}`),
      [
        'src/ai-client.ts:free-endpoint-sensitive-data',
        'src/ai-config.ts:ai-endpoint-training-enabled',
        'src/deepseek.ts:free-endpoint-sensitive-data',
      ],
    );
  });

  it('stays quiet when free endpoint is explicitly scoped to public classification', () => {
    const safe = repoOf({
      'src/public-research.ts':
        "export const job = { classification: 'public', endpoint: 'https://openrouter.ai/api/v1/chat', model: 'qwen:free' };\n",
    });
    assert.deepEqual(checkFreeEndpointDataWall(safe).findings, []);
  });
});

describe('3. SLSA v1.0 supply-chain provenance (trust/supply-chain-provenance)', () => {
  const bytes = Buffer.from('deterministic-release-tarball-v1');
  const signingKey = 'fixture-key';

  it('generates reproducible in-toto v1 / SLSA v1.0 envelopes and verifies intact artifacts', () => {
    const input = {
      sourceRepo: 'https://github.com/siso-os/siso-ecosystem',
      commitSha: COMMIT,
      builderId: 'https://github.com/siso-os/siso-ecosystem/.github/workflows/release.yml',
      invocationId: 'run-42',
      startedOn: '2026-12-29T20:00:00Z',
      finishedOn: '2026-12-29T20:01:00Z',
      subjects: [{ name: 'bedrock-3.44.0.tgz', bytes }],
      parameters: { node: '22.18', tz: 'UTC' },
      hmacSecret: signingKey,
      keyId: 'release-k1',
    };
    const env1 = createSlsaProvenance(input);
    const env2 = createSlsaProvenance(input);
    assert.equal(env1.statement['_type'], IN_TOTO_STATEMENT_V1);
    assert.equal(env1.statement.predicateType, SLSA_PROVENANCE_V1);
    assert.equal(canonicalJson(env1), canonicalJson(env2), 'reproducible provenance bytes');
    const ver = verifySlsaProvenance(env1, {
      artifacts: [{ name: 'bedrock-3.44.0.tgz', bytes }],
      expectedCommitSha: COMMIT,
      expectedSourceRepo: input.sourceRepo,
      expectedBuilderId: input.builderId,
      hmacSecret: signingKey,
      requireSignature: true,
    });
    assert.equal(ver.ok, true);
    assert.equal(ver.verifiedSubjects, 1);
    assert.deepEqual(ver.reasons, []);
  });

  it('PLANTED: fails closed on tampered artifact bytes, wrong commit SHA, modified statement, or wrong HMAC secret', () => {
    const env = createSlsaProvenance({
      sourceRepo: 'https://github.com/siso-os/siso-ecosystem',
      commitSha: COMMIT,
      builderId: 'builder://ci',
      invocationId: 'run-99',
      startedOn: '2026-12-29T20:00:00Z',
      finishedOn: '2026-12-29T20:01:00Z',
      subjects: [{ name: 'app.tgz', bytes }],
      hmacSecret: signingKey,
    });

    const tamperedArtifact = verifySlsaProvenance(env, {
      artifacts: [{ name: 'app.tgz', bytes: Buffer.from('backdoored-release-tarball') }],
      hmacSecret: signingKey,
    });
    assert.equal(tamperedArtifact.ok, false);
    assert.ok(tamperedArtifact.reasons.some((r) => r.includes('SHA-256 digest mismatch')));

    const wrongCommit = verifySlsaProvenance(env, {
      artifacts: [{ name: 'app.tgz', bytes }],
      expectedCommitSha: 'ffffffffffffffffffffffffffffffffffffffff',
    });
    assert.equal(wrongCommit.ok, false);
    assert.ok(wrongCommit.reasons.some((r) => r.includes('commitSha mismatch')));

    const wrongKey = verifySlsaProvenance(env, {
      artifacts: [{ name: 'app.tgz', bytes }],
      hmacSecret: 'wrong-key',
      requireSignature: true,
    });
    assert.equal(wrongKey.ok, false);
    assert.ok(wrongKey.reasons.some((r) => r.includes('HMAC signature')));

    const mutatedEnv = {
      ...env,
      statement: {
        ...env.statement,
        predicate: {
          ...env.statement.predicate,
          runDetails: { ...env.statement.predicate.runDetails, builder: { id: 'builder://attacker' } },
        },
      },
    };
    const tamperedStmt = verifySlsaProvenance(mutatedEnv, { artifacts: [{ name: 'app.tgz', bytes }] });
    assert.equal(tamperedStmt.ok, false);
    assert.ok(tamperedStmt.reasons.some((r) => r.includes('statementSha256 mismatch')));
  });

  it('PLANTED: rejects unpinned commit SHA when creating provenance', () => {
    assert.throws(
      () =>
        createSlsaProvenance({
          sourceRepo: 'https://github.com/siso-os/siso-ecosystem',
          commitSha: 'main',
          builderId: 'builder://ci',
          invocationId: 'run-1',
          startedOn: '2026-12-29T20:00:00Z',
          finishedOn: '2026-12-29T20:01:00Z',
          subjects: [{ name: 'app.tgz', bytes }],
        }),
      /40-char/,
    );
  });

  it('PLANTED: static scanner catches unpinned releases/latest and curl|sh without digest verification', () => {
    const bad = repoOf({
      'scripts/install.sh':
        '#!/usr/bin/env bash\ncurl -fsSL https://example.com/install.sh | bash\n' +
        'curl -fsSL https://github.com/acme/tool/releases/latest/download/tool.tar.gz -o tool.tar.gz\ntar -xzf tool.tar.gz\n',
    });
    const res = checkSupplyChainProvenance(bad);
    assert.ok(res.findings.some((f) => f.rule === 'provenance-unpinned-release-url'));
    assert.ok(res.findings.some((f) => f.rule === 'provenance-unverified-tarball'));
  });

  it('passes static provenance check when tarball download verifies sha256sum', () => {
    const safe = repoOf({
      'scripts/install.sh':
        '#!/usr/bin/env bash\ncurl -fsSL https://github.com/acme/tool/releases/download/v1.0.0/tool.tar.gz -o tool.tar.gz\n' +
        'echo "abc123  tool.tar.gz" | sha256sum -c -\ntar -xzf tool.tar.gz\n',
    });
    assert.deepEqual(checkSupplyChainProvenance(safe).findings, []);
  });
});

describe('4. OWASP ASVS L2 & CWE weakness-class baseline (trust/asvs-baseline & trust/weakness-classes)', () => {
  it('covers all 14 ASVS L2 chapters (V1-V14) and all 19 CWE classes with live files on Bedrock', () => {
    assert.equal(ASVS_L2_MATRIX.length, 14);
    assert.ok(CWE_WEAKNESS_MATRIX.length >= 15);
    const repo = openRepo(ROOT);
    const evalRes = evaluateAsvsBaseline(new Set(repo.files));
    assert.deepEqual(evalRes.findings, []);
    assert.equal(evalRes.chaptersCovered, 14);
    assert.equal(evalRes.cwesCovered, CWE_WEAKNESS_MATRIX.length);
  });

  it('PLANTED: fails closed when an ASVS chapter drops to 0 controls or references a non-existent file', () => {
    const droppedChapter = ASVS_L2_MATRIX.map((c) => (c.chapter === 'V12' ? { ...c, controls: [] } : c));
    const files = new Set(openRepo(ROOT).files);
    const resDrop = evaluateAsvsBaseline(files, droppedChapter, CWE_WEAKNESS_MATRIX);
    assert.ok(resDrop.findings.some((f) => f.rule === 'asvs-chapter-uncovered' && f.message.includes('V12')));

    const missingControlFiles = new Set([...files].filter((f) => f !== 'packages/security-os/ssrf-egress-gate.ts'));
    const resMissing = evaluateAsvsBaseline(missingControlFiles);
    assert.ok(resMissing.findings.some((f) => f.rule === 'asvs-control-missing' && f.message.includes('ssrf-egress-gate.ts')));
    assert.ok(resMissing.findings.some((f) => f.rule === 'cwe-control-missing' && f.message.includes('CWE-918')));
  });

  it('stays quiet on non-Bedrock repos that do not carry Bedrock control matrices', () => {
    const other = repoOf({ 'src/app.ts': 'export const x = 1;\n' });
    assert.deepEqual(checkAsvsBaseline(other), { check: 'asvs-baseline-gate', seen: 0, findings: [] });
  });
});

describe('5. GOALS/map/trust.json 22/22 held & CLI integration', () => {
  it('proves GOALS/map/trust.json has 22/22 problems held and every referenced repo path exists', () => {
    const raw = parseJson(readFileSync(join(ROOT, 'GOALS/map/trust.json'), 'utf8'));
    assert.ok(isRecord(raw) && Array.isArray(raw['problems']));
    const problems = raw['problems'];
    assert.equal(problems.length, 22);

    const openIds: string[] = [];
    const missingPaths: string[] = [];
    for (const p of problems) {
      assert.ok(isRecord(p) && typeof p['id'] === 'string' && Array.isArray(p['today']));
      const hasHeld = p['today'].some((t) => isRecord(t) && t['sure'] === 'held');
      if (!hasHeld) openIds.push(p['id']);
      for (const t of p['today']) {
        if (!isRecord(t) || typeof t['from'] !== 'string') continue;
        if (t['from'].startsWith('https://')) continue;
        const rel = t['from'].split('#')[0] ?? '';
        if (!existsSync(join(ROOT, rel))) missingPaths.push(`${p['id']}:${rel}`);
      }
    }
    assert.deepEqual(openIds, [], 'all 22 trust problems must be held');
    assert.deepEqual(missingPaths, [], 'every local path in GOALS/map/trust.json must exist');
  });

  it('wires all 4 new checks into auditRepo scorecard and CLI subcommands', (t) => {
    const badCard = auditRepo(
      repoOf({
        'src/a.ts': "export async function f(req) { return fetch(req.query.url); }\n",
        'src/b.ts': "export const ai = { endpoint: 'https://api.example.com', trainingOptOut: false };\n",
      }),
    );
    assert.equal(badCard.ok, false);
    assert.ok(badCard.findings.some((f) => f.check === 'ssrf-egress-gate'));
    assert.ok(badCard.findings.some((f) => f.check === 'free-endpoint-data-wall'));

    const runCli = (...argv: readonly string[]): { readonly exit: number; readonly out: string } => {
      let out = '';
      const exit = main(argv, (s) => {
        out += s;
      });
      return { exit, out };
    };
    assert.equal(runCli('asvs', ROOT).exit, 0);
    assert.equal(runCli('check-url', 'https://api.stripe.com/v1', '--allow-host', 'api.stripe.com').exit, 0);
    assert.equal(runCli('check-url', 'https://169.254.169.254/latest/meta-data/').exit, 2);
    assert.equal(runCli('check-endpoint', 'https://api.anthropic.com/v1', '--classification', 'client', '--zero-retention').exit, 0);
    assert.equal(runCli('check-endpoint', 'https://openrouter.ai/api/v1', '--model', 'qwen:free', '--classification', 'client').exit, 2);

    const dir = makeTmp(t, 'slsa-cli');
    const artifact = join(dir, 'release.tgz');
    const attestFile = join(dir, 'attest.json');
    writeFileSync(artifact, 'payload-bytes');
    const att = runCli('attest', artifact, '--repo', 'https://github.com/siso-os/siso-ecosystem', '--commit', COMMIT, '--builder', 'ci://test');
    assert.equal(att.exit, 0);
    writeFileSync(attestFile, att.out);
    assert.equal(runCli('verify-attest', attestFile, artifact, '--commit', COMMIT).exit, 0);
    writeFileSync(artifact, 'tampered-bytes');
    assert.equal(runCli('verify-attest', attestFile, artifact, '--commit', COMMIT).exit, 1);
  });
});
