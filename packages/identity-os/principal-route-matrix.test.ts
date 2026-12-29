// Planted-fault and clean tests for OpenAPI Principal x Route Authorization Matrix & Signature Canonicality.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-identity.ts';
import {
  checkPrincipalRouteMatrix,
  checkSignaturePolicy,
  extractRoutesFromOpenApi,
  verifySignatureTimestamp,
} from './index.ts';
import type { Finding, RouteExpectation, RouteSpec, SignatureBoundaryPolicy } from './index.ts';

const NOW_MS = Date.parse('2026-12-29T21:00:00Z');

const CLEAN_SIG_POLICY: SignatureBoundaryPolicy = {
  timestampFormat: 'iso-utc',
  maxReplayWindowSeconds: 300,
  clockSkewSeconds: 30,
  timestampIncludedInMac: true,
};

const CLEAN_ROUTES: readonly RouteSpec[] = [
  {
    method: 'GET',
    path: '/healthz',
    allowedRoles: ['anonymous', 'member', 'tenant_admin', 'support', 'system'],
    publicReason: 'liveness-probe',
    tenantScoped: false,
  },
  {
    method: 'POST',
    path: '/webhooks/stripe',
    allowedRoles: ['anonymous'],
    publicReason: 'stripe-webhook-hmac',
    tenantScoped: false,
    signature: CLEAN_SIG_POLICY,
  },
  {
    method: 'GET',
    path: '/api/tenants/{tenantId}/invoices/{invoiceId}',
    allowedRoles: ['member', 'tenant_admin', 'support'],
    tenantScoped: true,
    tenantParam: 'tenantId',
    ownershipCheck: 'invoice.tenantId === principal.tenantId',
  },
  {
    method: 'DELETE',
    path: '/api/tenants/{tenantId}/members/{memberId}',
    allowedRoles: ['tenant_admin'],
    minRole: 'tenant_admin',
    tenantScoped: true,
    tenantParam: 'tenantId',
    ownershipCheck: 'member.tenantId === principal.tenantId',
  },
  {
    method: 'POST',
    path: '/api/admin/audit-logs/export',
    allowedRoles: ['system'],
    minRole: 'system',
    privileged: true,
    tenantScoped: false,
  },
];

const CLEAN_EXPECTATIONS: readonly RouteExpectation[] = [
  {
    method: 'DELETE',
    path: '/api/tenants/{tenantId}/members/{memberId}',
    allow: ['tenant_admin'],
    deny: ['anonymous', 'member', 'support'],
  },
  {
    method: 'POST',
    path: '/api/admin/audit-logs/export',
    allow: ['system'],
    deny: ['anonymous', 'member', 'tenant_admin', 'support'],
  },
];

const rules = (findings: readonly Finding[]): string[] => findings.map((f) => f.rule);

test('clean principal x route matrix and UTC signature sample pass', () => {
  const res = checkPrincipalRouteMatrix({
    routes: CLEAN_ROUTES,
    expectations: CLEAN_EXPECTATIONS,
    signatureSamples: [{ route: 'POST /webhooks/stripe', timestamp: '2026-12-29T20:58:00Z', policy: CLEAN_SIG_POLICY }],
    nowMs: NOW_MS,
  });
  assert.deepEqual(res, []);
});

test('planted: anonymous mutating route without x-public-reason or with placeholder fails closed', () => {
  const noReason = checkPrincipalRouteMatrix({
    routes: [{ method: 'POST', path: '/api/export', allowedRoles: ['anonymous'], tenantScoped: false }],
  });
  assert.ok(rules(noReason).includes('identity/matrix-anon-mutation'));

  const placeholder = checkPrincipalRouteMatrix({
    routes: [{ method: 'DELETE', path: '/api/cache', allowedRoles: ['anonymous'], publicReason: 'todo', tenantScoped: false }],
  });
  assert.ok(rules(placeholder).includes('identity/matrix-anon-mutation'));
});

test('planted: public webhook without signature policy fails closed', () => {
  const unsigned = checkPrincipalRouteMatrix({
    routes: [
      {
        method: 'POST',
        path: '/webhooks/billing',
        allowedRoles: ['anonymous'],
        publicReason: 'billing-webhook',
        tenantScoped: false,
      },
    ],
  });
  assert.ok(rules(unsigned).includes('identity/matrix-unsigned-webhook'));
});

test('planted: tenant-scoped route missing tenantParam (IDOR) fails closed', () => {
  const idor = checkPrincipalRouteMatrix({
    routes: [
      {
        method: 'GET',
        path: '/api/tenants/{tenantId}/invoices/{invoiceId}',
        allowedRoles: ['member'],
        tenantScoped: true,
        ownershipCheck: 'invoice.tenantId === principal.tenantId',
      },
    ],
  });
  assert.ok(rules(idor).includes('identity/matrix-missing-tenant-param'));
});

test('planted: tenant-scoped route missing ownershipCheck (BOLA) or mismatched tenantParam fails closed', () => {
  const bola = checkPrincipalRouteMatrix({
    routes: [
      {
        method: 'PATCH',
        path: '/api/orgs/{orgId}/projects/{id}',
        allowedRoles: ['member'],
        tenantParam: 'wrongParam',
      },
    ],
  });
  const got = rules(bola);
  assert.ok(got.includes('identity/matrix-invalid-tenant-param'));
  assert.ok(got.includes('identity/matrix-missing-ownership'));
});

test('planted: privileged route reachable by member or lower minRole fails closed', () => {
  const escalated = checkPrincipalRouteMatrix({
    routes: [
      {
        method: 'GET',
        path: '/api/admin/api-keys',
        allowedRoles: ['member', 'tenant_admin'],
        tenantScoped: false,
      },
      {
        method: 'POST',
        path: '/api/internal/reconcile',
        allowedRoles: ['tenant_admin', 'system'],
        minRole: 'system',
        tenantScoped: false,
      },
    ],
  });
  const got = rules(escalated);
  assert.ok(got.includes('identity/matrix-privileged-leak'));
  assert.ok(got.includes('identity/matrix-role-escalation'));
});

test('planted: explicit policy expectation violations (denied role granted, missing route) fail closed', () => {
  const res = checkPrincipalRouteMatrix({
    routes: [
      {
        method: 'DELETE',
        path: '/api/tenants/{tenantId}/members/{memberId}',
        allowedRoles: ['member', 'tenant_admin'],
        tenantScoped: true,
        tenantParam: 'tenantId',
        ownershipCheck: 'member.tenantId === principal.tenantId',
      },
    ],
    expectations: [
      {
        method: 'DELETE',
        path: '/api/tenants/{tenantId}/members/{memberId}',
        allow: ['tenant_admin', 'system'],
        deny: ['member'],
      },
      {
        method: 'POST',
        path: '/api/missing-route',
        allow: ['system'],
      },
    ],
  });
  const got = rules(res);
  assert.ok(got.includes('identity/matrix-policy-leak'));
  assert.ok(got.includes('identity/matrix-policy-drift'));
  assert.ok(got.includes('identity/matrix-missing-route'));
});

test('planted: non-UTC signature timestamps fail closed (offset, +00:00, missing Z, invalid date)', () => {
  for (const bad of ['2026-12-29T21:00:00+07:00', '2026-12-29T21:00:00+00:00', '2026-12-29T21:00:00', '2026-02-30T10:00:00Z']) {
    const got = rules(verifySignatureTimestamp(bad, NOW_MS, CLEAN_SIG_POLICY, 'webhook'));
    assert.ok(got.includes('identity/sig-non-utc-timestamp'), `expected non-utc failure for ${bad}`);
  }
});

test('planted: wide/missing replay window, expired replay, future skew, and unsigned timestamp fail closed', () => {
  const badPolicy = checkSignaturePolicy(
    { timestampFormat: 'local', maxReplayWindowSeconds: 3600, clockSkewSeconds: 180, timestampIncludedInMac: false },
    'POST /webhooks/x',
  );
  const pRules = rules(badPolicy);
  assert.ok(pRules.includes('identity/sig-non-canonical-format'));
  assert.ok(pRules.includes('identity/sig-replay-window'));
  assert.ok(pRules.includes('identity/sig-clock-skew'));
  assert.ok(pRules.includes('identity/sig-timestamp-unsigned'));

  const expired = verifySignatureTimestamp('2026-12-29T20:50:00Z', NOW_MS, CLEAN_SIG_POLICY, 'POST /webhooks/x');
  assert.ok(rules(expired).includes('identity/sig-replay-expired'));

  const future = verifySignatureTimestamp('2026-12-29T21:05:00Z', NOW_MS, CLEAN_SIG_POLICY, 'POST /webhooks/x');
  assert.ok(rules(future).includes('identity/sig-future-skew'));
});

test('planted: unix-seconds canonical timestamp accepts valid epoch and rejects leading-zero/float strings', () => {
  const unixPolicy: SignatureBoundaryPolicy = { timestampFormat: 'unix-seconds', maxReplayWindowSeconds: 300, clockSkewSeconds: 30 };
  const epochSec = Math.floor(NOW_MS / 1000) - 10;
  assert.deepEqual(verifySignatureTimestamp(String(epochSec), NOW_MS, unixPolicy, 'wh'), []);
  const padded = verifySignatureTimestamp(`0${epochSec}`, NOW_MS, unixPolicy, 'wh');
  assert.ok(rules(padded).includes('identity/sig-non-canonical-timestamp'));
});

test('OpenAPI 3.x spec extractor catches unauthenticated mutation and passes clean spec', () => {
  const cleanOpenApi = {
    openapi: '3.1.0',
    paths: {
      '/api/tenants/{tenantId}/orders/{id}': {
        get: {
          'x-allowed-roles': ['member', 'tenant_admin'],
          'x-tenant-scoped': true,
          'x-tenant-param': 'tenantId',
          'x-ownership-check': 'order.tenantId === ctx.tenantId',
        },
      },
    },
  };
  const extractedClean = extractRoutesFromOpenApi(cleanOpenApi);
  assert.deepEqual(extractedClean.findings, []);
  assert.deepEqual(checkPrincipalRouteMatrix({ routes: extractedClean.routes }), []);

  const unsafeOpenApi = {
    openapi: '3.1.0',
    paths: {
      '/api/tenants/{tenantId}/orders': {
        post: { security: [] },
      },
    },
  };
  const extractedUnsafe = extractRoutesFromOpenApi(unsafeOpenApi);
  const got = rules(checkPrincipalRouteMatrix({ routes: extractedUnsafe.routes }));
  assert.ok(got.includes('identity/matrix-anon-mutation'));
  assert.ok(got.includes('identity/matrix-missing-tenant-param'));
  assert.ok(got.includes('identity/matrix-missing-ownership'));
});

test('CLI siso-identity matrix exits 0 on clean config and 1 on BOLA/IDOR fault', () => {
  const dir = mkdtempSync(join(tmpdir(), 'identity-matrix-cli-'));
  try {
    const cleanFile = join(dir, 'matrix-clean.json');
    writeFileSync(
      cleanFile,
      JSON.stringify({
        routes: CLEAN_ROUTES,
        expectations: CLEAN_EXPECTATIONS,
        signatureSamples: [{ route: 'POST /webhooks/stripe', timestamp: '2026-12-29T20:59:00Z', policy: CLEAN_SIG_POLICY }],
      }),
    );
    let out = '';
    const okExit = main(['matrix', '--config', cleanFile, '--now', '2026-12-29T21:00:00Z', '--json'], (t) => {
      out += t;
    });
    assert.equal(okExit, 0);
    const okDoc = parseJson(out);
    assert.ok(isRecord(okDoc) && okDoc['ok'] === true);

    const badFile = join(dir, 'matrix-bad.json');
    writeFileSync(
      badFile,
      JSON.stringify({
        routes: [{ method: 'DELETE', path: '/api/tenants/{tenantId}/invoices/{id}', allowedRoles: ['anonymous'] }],
      }),
    );
    let badOut = '';
    const badExit = main(['matrix', '--config', badFile, '--now', '2026-12-29T21:00:00Z', '--json'], (t) => {
      badOut += t;
    });
    assert.equal(badExit, 1);
    const badDoc = parseJson(badOut);
    assert.ok(isRecord(badDoc) && badDoc['ok'] === false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
