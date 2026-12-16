// verifyReceiptTrust: a receipt is trusted only when a committed Ed25519 signer verifies it and its inputs still hash
// to the digest it was signed with. Every refusal names its reason.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { SIGNER_FILES, inputsDigest, receiptPayload, verifyReceiptTrust } from './index.ts';
import type { ReadRel, ReceiptTrust } from './index.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const spki = (k: KeyObject): string => k.export({ format: 'der', type: 'spki' }).toString('base64');
const signerJson = (k: KeyObject, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ schema: 'siso.proof-signer/1', alg: 'ed25519', publicKey: spki(k), ...over });
const sha = (t: string): string => createHash('sha256').update(t).digest('hex');

const INPUTS: Readonly<Record<string, string>> = { 'src/a.ts': 'export const a = 1;\n', 'test/a.test.ts': "test('a', () => {});\n" };

function files(extra: Readonly<Record<string, string>> = {}, signerAt: string = SIGNER_FILES[0] ?? ''): Record<string, string> {
  return { ...INPUTS, [signerAt]: signerJson(publicKey), ...extra };
}
const reader = (f: Readonly<Record<string, string>>): ReadRel => (rel) => f[rel] ?? null;

function signed(body: Record<string, unknown>, key: KeyObject = privateKey, field: 'sig' | 'ed25519' = 'sig'): Record<string, unknown> {
  return { ...body, [field]: sign(null, Buffer.from(receiptPayload(body)), key).toString('base64') };
}
function base(): Record<string, unknown> {
  const inputs = Object.keys(INPUTS);
  return { mutationScore: 95, inputs, inputsSha256: inputsDigest(inputs, reader(INPUTS)) };
}
const trust = (data: unknown, f: Readonly<Record<string, string>> = files()): ReceiptTrust =>
  verifyReceiptTrust({ rel: 'receipts/mutation-receipt.json', name: 'mutation-receipt.json', data }, '/nowhere', reader(f));

describe('inputsDigest', () => {
  test('hashes sorted "<sha>  <path>" lines, so input order does not matter', () => {
    const want = sha(`${sha(INPUTS['src/a.ts'] ?? '')}  src/a.ts\n${sha(INPUTS['test/a.test.ts'] ?? '')}  test/a.test.ts\n`);
    assert.equal(inputsDigest(['test/a.test.ts', 'src/a.ts'], reader(INPUTS)), want);
    assert.equal(inputsDigest(['src/a.ts', 'test/a.test.ts'], reader(INPUTS)), want);
  });

  test('is null when any input is missing', () => {
    assert.equal(inputsDigest(['src/a.ts', 'gone.ts'], reader(INPUTS)), null);
  });
});

describe('verifyReceiptTrust', () => {
  test('a valid signature over bound inputs verifies, via sig or ed25519', () => {
    assert.deepEqual(trust(signed(base())), { verified: true, why: 'signed by receipt-signer.json' });
    assert.deepEqual(trust(signed(base(), privateKey, 'ed25519')), { verified: true, why: 'signed by receipt-signer.json' });
  });

  test('every committed signer location is a trust anchor', () => {
    assert.deepEqual(SIGNER_FILES, ['receipt-signer.json', 'receipts/receipt-signer.json', 'packages/teeth/proof-signer.json']);
    for (const at of SIGNER_FILES) assert.deepEqual(trust(signed(base()), files({}, at)), { verified: true, why: `signed by ${at}` });
  });

  test('unsigned, malformed and non-object receipts are refused', () => {
    assert.deepEqual(trust(base()), { verified: false, why: 'unsigned' });
    assert.deepEqual(trust({ ...base(), sig: 'not-base64!' }), { verified: false, why: 'unsigned' });
    assert.deepEqual(trust({ ...base(), sig: 12 }), { verified: false, why: 'unsigned' });
    assert.deepEqual(trust({ mutationScore: 95 }), { verified: false, why: 'unsigned' });
    assert.deepEqual(trust([1]), { verified: false, why: 'not an object' });
    assert.deepEqual(trust(null), { verified: false, why: 'not an object' });
  });

  test('a tampered score or a signature by another key does not verify', () => {
    const why = 'signature does not verify under any committed signer';
    assert.deepEqual(trust({ ...signed(base()), mutationScore: 99 }), { verified: false, why });
    assert.deepEqual(trust(signed(base(), other.privateKey)), { verified: false, why });
    assert.deepEqual(trust({ ...signed(base()), sig: `${'A'.repeat(86)}==` }), { verified: false, why });
  });

  test('no usable signer file: missing, wrong schema, wrong alg, bad key or bad JSON', () => {
    const why = 'signature does not verify under any committed signer';
    const r = signed(base());
    const without = files();
    delete without['receipt-signer.json'];
    assert.deepEqual(trust(r, without), { verified: false, why });
    for (const bad of [signerJson(publicKey, { schema: 'siso.proof-signer/2' }), signerJson(publicKey, { alg: 'rsa' }),
      signerJson(publicKey, { publicKey: 7 }), signerJson(publicKey, { publicKey: 'AAAA' }), '{not json', '[]']) {
      assert.deepEqual(trust(r, files({ 'receipt-signer.json': bad })), { verified: false, why });
    }
    // A later anchor still verifies when an earlier one is unusable.
    assert.equal(trust(r, files({ 'receipt-signer.json': '{not json' }, 'receipts/receipt-signer.json')).verified, true);
    assert.equal(trust(r, {
      ...files({ 'receipt-signer.json': signerJson(other.publicKey) }), 'receipts/receipt-signer.json': signerJson(publicKey)
    }).verified, true);
  });

  test('inputs must be bound, safe, present and unchanged', () => {
    const b = base();
    assert.deepEqual(trust(signed({ ...b, inputs: [] })), { verified: false, why: 'no inputs bound' });
    assert.deepEqual(trust(signed({ ...b, inputs: 'src/a.ts' })), { verified: false, why: 'no inputs bound' });
    assert.deepEqual(trust(signed({ ...b, inputs: [3] })), { verified: false, why: 'no inputs bound' });
    for (const p of ['../x.ts', 'a/../../x.ts', '/etc/passwd', '\\x.ts', 'a b.ts']) {
      assert.deepEqual(trust(signed({ ...b, inputs: [p] })), { verified: false, why: 'no inputs bound' });
    }
    assert.deepEqual(trust(signed({ ...b, inputsSha256: 'ABC' })), { verified: false, why: 'no inputsSha256' });
    assert.deepEqual(trust(signed({ ...b, inputsSha256: 'A'.repeat(64) })), { verified: false, why: 'no inputsSha256' });
    const noDigest = Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'inputsSha256'));
    assert.deepEqual(trust(signed(noDigest)), { verified: false, why: 'no inputsSha256' });
    assert.deepEqual(trust(signed({ ...b, inputs: ['src/a.ts', 'gone.ts'] })), { verified: false, why: 'an input is missing' });
    assert.deepEqual(trust(signed(b), files({ 'src/a.ts': 'export const a = 2;\n' })), { verified: false, why: 'stale: inputs changed since signing' });
    assert.equal(trust(signed({ ...b, inputs: ['src/a.ts', 'test/a.test.ts', 'src/..x.ts'] }), files({ 'src/..x.ts': '' })).why,
      'stale: inputs changed since signing');
  });

  test('the default reader reads the repo on disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'receipts-'));
    try {
      for (const [rel, text] of Object.entries(files())) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      const r = { rel: 'receipts/m.json', name: 'm.json', data: signed(base()) };
      assert.deepEqual(verifyReceiptTrust(r, root), { verified: true, why: 'signed by receipt-signer.json' });
      assert.deepEqual(verifyReceiptTrust(r, join(root, 'missing')), { verified: false, why: 'an input is missing' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a signer key that cannot verify Ed25519 names its file and the error; a later good anchor still wins', () => {
    const x = generateKeyPairSync('x25519').publicKey;
    const bad = files({ 'receipt-signer.json': signerJson(x) });
    const r = trust(signed(base()), bad);
    assert.equal(r.verified, false);
    assert.match(r.why, /^signature does not verify under any committed signer \(receipt-signer\.json: .*not supported.*\)$/);
    assert.deepEqual(trust(signed(base()), { ...bad, 'receipts/receipt-signer.json': signerJson(publicKey) }),
      { verified: true, why: 'signed by receipts/receipt-signer.json' });
  });

  test('the default disk reader yields UTF-8 text: a non-ASCII input hashes as its UTF-8 string', () => {
    const root = mkdtempSync(join(tmpdir(), 'receipts-utf8-'));
    try {
      const text = 'export const café = "naïve ✓";\n';
      writeFileSync(join(root, 'u.ts'), text);
      writeFileSync(join(root, 'receipt-signer.json'), signerJson(publicKey));
      const body = { mutationScore: 95, inputs: ['u.ts'], inputsSha256: sha(`${sha(text)}  u.ts\n`) };
      assert.deepEqual(verifyReceiptTrust({ rel: 'm.json', name: 'm.json', data: signed(body) }, root),
        { verified: true, why: 'signed by receipt-signer.json' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the default disk reader decodes UTF-8: an invalid byte is hashed as U+FFFD, not as the raw byte', () => {
    const root = mkdtempSync(join(tmpdir(), 'receipts-bytes-'));
    try {
      writeFileSync(join(root, 'b.bin'), Buffer.from([0x61, 0xff, 0x62]));
      writeFileSync(join(root, 'receipt-signer.json'), signerJson(publicKey));
      const asText = sha('a�b');
      assert.notEqual(asText, createHash('sha256').update(Buffer.from([0x61, 0xff, 0x62])).digest('hex'));
      const body = { mutationScore: 95, inputs: ['b.bin'], inputsSha256: sha(asText + '  b.bin\n') };
      assert.deepEqual(verifyReceiptTrust({ rel: 'm.json', name: 'm.json', data: signed(body) }, root),
        { verified: true, why: 'signed by receipt-signer.json' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the signed payload excludes only the signature fields and sorts keys', () => {
    assert.equal(receiptPayload({ b: 1, a: { d: 2, c: 3 }, sig: 'x', ed25519: 'y' }), '{"a":{"c":3,"d":2},"b":1}');
  });
});
