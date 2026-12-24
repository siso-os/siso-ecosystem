import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createRedactor, mayAskMemory, parseEnv, REDACTION_FAILED, secretsOf } from './env.ts';

const SPEC = {
  PORT: { kind: 'int', min: 1, max: 65_535, default: '3000' },
  LOG_LEVEL: { kind: 'enum', values: ['debug', 'info', 'warn'], default: 'info' },
  PUBLIC_URL: { kind: 'url' },
  FEATURE_X: { kind: 'bool', required: false },
  DATABASE_PASSWORD: { kind: 'secret', pattern: /^\S{12,}$/ },
} as const;

const PASSWORD = ['correct', 'horse', 'battery', '42'].join('-');

test('parseEnv: a valid environment becomes typed values; defaults fill only what is missing or empty', () => {
  const r = parseEnv(SPEC, { PUBLIC_URL: 'https://app.example.com', DATABASE_PASSWORD: PASSWORD, PORT: '', FEATURE_X: 'yes' });
  assert.ok(r.ok, r.ok ? '' : r.error);
  assert.equal(r.value.PORT, 3000);
  assert.equal(r.value.LOG_LEVEL, 'info');
  assert.equal(r.value.FEATURE_X, true);
  assert.equal(r.value.DATABASE_PASSWORD.reveal(), PASSWORD);
});

test('parseEnv: every problem at once, fail closed, and no value (least of all a secret) in the error', () => {
  const r = parseEnv(SPEC, { PORT: '70000', LOG_LEVEL: 'trace', PUBLIC_URL: `https://admin:${PASSWORD}@app.example.com`, FEATURE_X: 'maybe', DATABASE_PASSWORD: 'short' });
  assert.ok(!r.ok, 'a bad environment is refused');
  for (const want of ['PORT: above 65535', 'LOG_LEVEL: not one of debug, info, warn', 'PUBLIC_URL: a URL must not carry credentials', 'FEATURE_X: not a boolean', 'DATABASE_PASSWORD: does not match its pattern']) assert.ok(r.error.includes(want), `${want} in ${r.error}`);
  assert.ok(!r.error.includes(PASSWORD) && !r.error.includes('short') && !r.error.includes('70000'), 'values never echoed');
  const missing = parseEnv(SPEC, {});
  assert.ok(!missing.ok && /PUBLIC_URL: required and missing; DATABASE_PASSWORD: required and missing/.test(missing.error));
  assert.equal(parseEnv({ TOKEN: { kind: 'secret', default: 'abc' } }, {}).ok, false, 'a secret never has a default');
  assert.equal(parseEnv({ lower_case: { kind: 'string' } }, { lower_case: 'x' }).ok, false, 'names are UPPER_SNAKE');
  assert.equal(parseEnv({ N: { kind: 'int' } }, { N: '1e3' }).ok, false, 'an int is digits only');
});

test('a Secret never prints: String, template, JSON and inspect all give [redacted]', () => {
  const r = parseEnv(SPEC, { PUBLIC_URL: 'https://app.example.com', DATABASE_PASSWORD: PASSWORD });
  assert.ok(r.ok);
  const s = r.value.DATABASE_PASSWORD;
  for (const shown of [String(s), [s].join(''), JSON.stringify({ s }), JSON.stringify(r.value), inspect(r.value, { depth: 5 })]) assert.ok(!shown.includes(PASSWORD), shown);
  assert.deepEqual(secretsOf(r.value), [PASSWORD]);
});

test('the redactor masks known secrets, secret-shaped tokens, bearer credentials and emails, and fails CLOSED', () => {
  const ghToken = `ghp_${'a1B2c3D4'.repeat(5)}`;
  const pem = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const redact = createRedactor([PASSWORD, 'abc']);
  const lines = [
    `db login with ${PASSWORD} failed`,
    `push with ${ghToken}`,
    `header Authorization: Bearer ${'z9'.repeat(12)}`,
    `contact drill@example.com about it`,
    `${pem} found in a config dump`,
  ];
  const out = lines.map(redact);
  assert.ok(!out.join('\n').includes(PASSWORD) && !out.join('\n').includes(ghToken) && !out.join('\n').includes('z9z9z9') && !out.join('\n').includes('drill@example.com') && !out.join('\n').includes(pem), out.join('\n'));
  assert.equal(out[0], 'db login with [redacted] failed');
  assert.equal(redact('abc is too short to be a secret value'), 'abc is too short to be a secret value', 'values under 4 chars are not masked (they would eat ordinary words)');
  const broken = createRedactor([PASSWORD], () => { throw new Error('mask bug'); });
  assert.equal(broken(`login ${PASSWORD}`), REDACTION_FAILED, 'a redactor that throws drops the line, never writes it raw');
});

test('a test is not answered from memory, nor is what it starts, unless SISO_LIVE=1', () => {
  assert.equal(mayAskMemory({}), true);
  assert.equal(mayAskMemory({ SISO_LIVE: '0' }), true);
  for (const mark of [{ NODE_TEST_CONTEXT: 'child-v8' }, { SISO_LIVE_OFF: '1' }]) {
    assert.equal(mayAskMemory(mark), false);
    assert.equal(mayAskMemory({ ...mark, SISO_LIVE: '1' }), true);
  }
});
