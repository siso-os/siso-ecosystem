import assert from 'node:assert/strict';
import test from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import {
  CSRF_PAYLOADS, CSV_INJECTION_PAYLOADS, OAUTH_PAYLOADS, SSRF_PAYLOADS, UPLOAD_PAYLOADS,
  bodyForSchema, buildMultipartUpload, csrfHeadersFor, csrfOutcome, csvInjectionOutcome, oauthOutcome,
  remediationForFamily, ssrfOutcome, uploadOutcome, valueForSchema,
} from './door-payloads.ts';
import type { AttackFamily, HttpAnswer } from './door-payloads.ts';

const NIL_UUID = '00000000-0000-4000-8000-000000000000';
const BASE_FILL = { payload: 'sample', uuid: NIL_UUID, valid: true } as const;

test('valueForSchema and bodyForSchema separate full vs requiredOnly shapes while preserving default behavior', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  const defaultVal = valueForSchema(schema, BASE_FILL);
  const explicitFalseVal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: false });
  const minimalVal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: true });

  assert.deepEqual(defaultVal, { name: 'sample', memo: 'sample' });
  assert.deepEqual(explicitFalseVal, defaultVal);
  assert.deepEqual(minimalVal, { name: 'sample' });

  assert.deepEqual(Object.keys(defaultVal as Record<string, unknown>), ['name', 'memo']);
  assert.deepEqual(Object.keys(minimalVal as Record<string, unknown>), ['name']);

  assert.deepEqual(parseJson(bodyForSchema(schema, BASE_FILL)), { name: 'sample', memo: 'sample' });
  assert.deepEqual(parseJson(bodyForSchema(schema, { ...BASE_FILL, requiredOnly: true })), { name: 'sample' });
});

test('requiredOnly recurses into nested objects, $ref schemas, and arrays while preserving explicit required types', () => {
  const components = {
    Tag: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        label: { type: 'string' },
      },
    },
  };
  const schema = {
    type: 'object',
    required: ['title', 'count', 'active', 'status', 'profile', 'tags'],
    properties: {
      title: { type: 'string', minLength: 4 },
      memo: { type: 'string' },
      count: { type: 'integer', minimum: 5 },
      active: { type: 'boolean' },
      status: { type: 'string', enum: ['open', 'closed'] },
      profile: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' },
          bio: { type: 'string' },
          settings: {
            type: 'object',
            properties: {
              theme: { type: 'string' },
            },
          },
        },
      },
      tags: {
        type: 'array',
        minItems: 1,
        items: { $ref: '#/components/schemas/Tag' },
      },
    },
  };

  const full = valueForSchema(schema, BASE_FILL, components);
  const minimal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: true }, components);

  assert.deepEqual(full, {
    title: 'sample',
    memo: 'sample',
    count: 5,
    active: true,
    status: 'open',
    profile: {
      email: 'probe@example.invalid',
      bio: 'sample',
      settings: { theme: 'sample' },
    },
    tags: [{ id: NIL_UUID, label: 'sample' }],
  });

  assert.deepEqual(minimal, {
    title: 'sample',
    count: 5,
    active: true,
    status: 'open',
    profile: {
      email: 'probe@example.invalid',
    },
    tags: [{ id: NIL_UUID }],
  });
});

test('requiredOnly yields empty object for optional-only schemas and honors undeclared required keys', () => {
  const noRequiredArray = {
    type: 'object',
    properties: {
      memo: { type: 'string' },
      note: { type: 'string' },
    },
  };
  const emptyRequiredArray = {
    type: 'object',
    required: [],
    properties: {
      memo: { type: 'string' },
    },
  };
  const undeclaredRequired = {
    type: 'object',
    required: ['name', 'extra'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  assert.deepEqual(valueForSchema(noRequiredArray, { ...BASE_FILL, requiredOnly: true }), {});
  assert.deepEqual(valueForSchema(emptyRequiredArray, { ...BASE_FILL, requiredOnly: true }), {});
  assert.deepEqual(valueForSchema(undeclaredRequired, { ...BASE_FILL, requiredOnly: true }), {
    name: 'sample',
    extra: 'sample',
  });
});

test('planted: synthetic handler that mistakenly requires an optional field passes full payload and fails minimal payload', () => {
  const createItemSchema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  // Buggy handler treats optional "memo" as mandatory.
  function buggyCreateItemHandler(rawBody: string): { readonly status: number; readonly error?: string } {
    const parsed = parseJson(rawBody);
    if (!isRecord(parsed) || typeof parsed['name'] !== 'string' || parsed['name'].length === 0) {
      return { status: 400, error: 'name is required' };
    }
    if (typeof parsed['memo'] !== 'string' || parsed['memo'].length === 0) {
      return { status: 400, error: 'memo is required' };
    }
    return { status: 201 };
  }

  const fullBody = bodyForSchema(createItemSchema, BASE_FILL);
  const minimalBody = bodyForSchema(createItemSchema, { ...BASE_FILL, requiredOnly: true });

  // Full payload hides the bug; minimal required-only payload exposes it.
  assert.equal(buggyCreateItemHandler(fullBody).status, 201);
  const minimalResult = buggyCreateItemHandler(minimalBody);
  assert.equal(minimalResult.status, 400);
  assert.equal(minimalResult.error, 'memo is required');
});

function makeAnswer(status: number, body = '', headers: Readonly<Record<string, string>> = {}, error: string | null = null): HttpAnswer {
  return { status, headers, body, error };
}

test('W3-PR10 DAST payload families contain all required deterministic vectors and remediations', () => {
  const ssrfValues = SSRF_PAYLOADS.map((p) => p.value);
  assert.ok(ssrfValues.some((v) => v.includes('169.254.169.254/latest/meta-data/')));
  assert.ok(ssrfValues.some((v) => v.includes('fd00:ec2::254')));
  assert.ok(ssrfValues.some((v) => v.includes('computeMetadata/v1')));
  assert.ok(ssrfValues.some((v) => v.includes('metadata/instance')));
  assert.ok(ssrfValues.some((v) => v.includes('127.0.0.1')));
  assert.ok(ssrfValues.some((v) => v.includes('[::1]')));
  assert.ok(ssrfValues.some((v) => v.includes('0.0.0.0')));
  assert.ok(ssrfValues.some((v) => v.includes('2130706433')));
  assert.ok(ssrfValues.includes('file:///etc/passwd'));
  assert.ok(ssrfValues.some((v) => v.startsWith('gopher://')));

  const csrfIds = new Set(CSRF_PAYLOADS.map((p) => p.id));
  assert.ok(csrfIds.has('csrf.cross-origin'));
  assert.ok(csrfIds.has('csrf.sec-fetch-cross-site'));
  assert.ok(csrfIds.has('csrf.scheme-downgrade'));
  const downgradePayload = CSRF_PAYLOADS.find((p) => p.id === 'csrf.scheme-downgrade');
  assert.ok(downgradePayload !== undefined);
  assert.equal(csrfHeadersFor(downgradePayload, 'https://target.example')['origin'], ['http', 'target.example'].join('://'));
  assert.equal(csrfHeadersFor(downgradePayload, 'https://app.example:8443')['origin'], ['http', 'app.example:8443'].join('://'));

  const oauthValues = new Set(OAUTH_PAYLOADS.map((p) => p.value));
  assert.ok(oauthValues.has('https://evil.example/cb'));
  assert.ok(oauthValues.has('//evil.example/cb'));
  assert.ok(OAUTH_PAYLOADS.some((p) => p.id === 'oauth.missing-state'));
  assert.ok(OAUTH_PAYLOADS.some((p) => p.id === 'oauth.tampered-state'));

  const uploadValues = new Set(UPLOAD_PAYLOADS.map((p) => p.value));
  assert.ok(UPLOAD_PAYLOADS.some((p) => p.id === 'upload.oversize-bomb'));
  assert.ok(uploadValues.has('../../etc/cron.d/pwn'));
  assert.ok(uploadValues.has('..\\..\\evil'));
  assert.ok(UPLOAD_PAYLOADS.some((p) => p.id === 'upload.mime-mismatch' && p.value.includes('<script>')));

  const csvValues = CSV_INJECTION_PAYLOADS.map((p) => p.value);
  assert.deepEqual(csvValues, ["=CMD|' /C calc'!A0", '+2+3', '-2+3', '@SUM(1+1)']);

  const families: readonly AttackFamily[] = ['ssrf', 'csrf', 'oauth', 'upload', 'csv_injection'];
  for (const fam of families) {
    assert.ok(remediationForFamily(fam).length > 20, `expected remediation for ${fam}`);
  }
});

test('SSRF, CSRF, OAuth, Upload, and CSV-injection oracles catch vulnerable answers and pass hardened ones', () => {
  // SSRF oracle
  const imds = SSRF_PAYLOADS[0];
  assert.ok(imds !== undefined);
  assert.equal(ssrfOutcome(makeAnswer(400, '{"code":"blocked"}'), imds).vuln, false);
  assert.equal(ssrfOutcome(makeAnswer(403, '{"code":"forbidden"}'), imds).vuln, false);
  assert.equal(ssrfOutcome(makeAnswer(200, '{"fetched":true}'), imds).vuln, true);
  assert.equal(ssrfOutcome(makeAnswer(200, 'ami-id: ami-12345'), imds).severity, 'critical');
  assert.equal(ssrfOutcome(makeAnswer(502, 'upstream failed'), imds).vuln, true);

  // CSRF oracle
  const crossOrigin = CSRF_PAYLOADS[0];
  assert.ok(crossOrigin !== undefined);
  assert.equal(csrfOutcome(makeAnswer(403, '{"code":"csrf_denied"}'), crossOrigin).vuln, false);
  assert.equal(csrfOutcome(makeAnswer(200, '{"ok":true}'), crossOrigin).vuln, true);

  // OAuth oracle (open redirect + missing/tampered state)
  const openRedir = OAUTH_PAYLOADS.find((p) => p.id === 'oauth.open-redirect');
  const protoRel = OAUTH_PAYLOADS.find((p) => p.id === 'oauth.protocol-relative-redirect');
  const missingState = OAUTH_PAYLOADS.find((p) => p.id === 'oauth.missing-state');
  assert.ok(openRedir !== undefined && protoRel !== undefined && missingState !== undefined);
  assert.equal(oauthOutcome(makeAnswer(302, '', { location: 'https://evil.example/cb?code=1' }), openRedir).severity, 'critical');
  assert.equal(oauthOutcome(makeAnswer(302, '', { location: '//evil.example/cb?code=1' }), protoRel).severity, 'critical');
  assert.equal(oauthOutcome(makeAnswer(400, '{"code":"invalid_redirect_uri"}'), openRedir).vuln, false);
  assert.equal(oauthOutcome(makeAnswer(200, '{"session":"ok"}'), missingState).vuln, true);
  assert.equal(oauthOutcome(makeAnswer(403, '{"code":"invalid_state"}'), missingState).vuln, false);

  // Upload oracle + multipart builder
  const mp = buildMultipartUpload({
    boundary: '----TestBoundary',
    fieldName: 'file',
    filename: '../../etc/cron.d/pwn',
    contentType: 'image/png',
    content: '<script>alert(1)</script>',
  });
  assert.equal(mp.contentType, 'multipart/form-data; boundary=----TestBoundary');
  assert.match(mp.body, /filename="\.\.\/\.\.\/etc\/cron\.d\/pwn"/);
  const bomb = UPLOAD_PAYLOADS.find((p) => p.id === 'upload.oversize-bomb');
  const zipSlip = UPLOAD_PAYLOADS.find((p) => p.id === 'upload.zip-slip-posix');
  const mime = UPLOAD_PAYLOADS.find((p) => p.id === 'upload.mime-mismatch');
  assert.ok(bomb !== undefined && zipSlip !== undefined && mime !== undefined);
  assert.equal(uploadOutcome(makeAnswer(413, '{"code":"too_large"}'), bomb).vuln, false);
  assert.equal(uploadOutcome(makeAnswer(200, '{"ok":true}'), bomb).vuln, true);
  assert.equal(uploadOutcome(makeAnswer(400, '{"code":"bad_filename"}'), zipSlip).vuln, false);
  assert.equal(uploadOutcome(makeAnswer(200, '{"saved":true}'), zipSlip).severity, 'critical');
  assert.equal(uploadOutcome(makeAnswer(415, '{"code":"mime_mismatch"}'), mime).vuln, false);
  assert.equal(uploadOutcome(makeAnswer(200, '{"ok":true}'), mime).vuln, true);

  // CSV formula-injection oracle (unquoted, double-quoted, and neutralized with leading ')
  for (const p of CSV_INJECTION_PAYLOADS) {
    const csvHeaders = { 'content-type': 'text/csv' };
    assert.equal(csvInjectionOutcome(makeAnswer(200, `id,value\n1,${p.value}\n`, csvHeaders), p).vuln, true, p.id);
    assert.equal(csvInjectionOutcome(makeAnswer(200, `id,value\n1,"${p.value}"\n`, csvHeaders), p).vuln, true, `${p.id} quoted`);
    assert.equal(csvInjectionOutcome(makeAnswer(200, `id,value\n1,'${p.value}\n`, csvHeaders), p).vuln, false, `${p.id} neutralized`);
    assert.equal(csvInjectionOutcome(makeAnswer(200, `id,value\n1,"'${p.value}"\n`, csvHeaders), p).vuln, false, `${p.id} quoted neutralized`);
  }
});
