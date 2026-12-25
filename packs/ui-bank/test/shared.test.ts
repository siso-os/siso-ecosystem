// Shared: pure SHA-256/HMAC (vs NIST vectors and node:crypto), canonical JSON, seals, module seals, GapReceipts.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { hmacSha256Hex, sha256Hex } from "../packages/contract/index.ts";
import { canonicalJson, checkGapInput, looksSecret, makeGapReceipt, parseGapReceipt, readModuleSeal, sealOf, stampModule,
  verifySeal } from "../packages/shared/index.ts";

test("sha256: NIST FIPS 180-4 vectors", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("sha256 + hmac: byte-identical to node:crypto across padding edges, unicode and long keys", () => {
  for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) {
    const text = "\u00e9\u{1f4b8}x".repeat(len).slice(0, len);
    assert.equal(sha256Hex(text), createHash("sha256").update(text).digest("hex"), `len ${len}`);
    for (const key of ["k", "x".repeat(64), "y".repeat(100)]) assert.equal(hmacSha256Hex(key, text), createHmac("sha256", key).update(text).digest("hex"));
  }
  const bytes = new Uint8Array([0, 255, 128, 7]);
  assert.equal(sha256Hex(bytes), createHash("sha256").update(bytes).digest("hex"));
});

test("module seal: stamped modules verify; one edited byte breaks them; unsealed text is 'none'", () => {
  const sealed = stampModule("record-table", "export const x = 1;\n<table />\n");
  assert.deepEqual(readModuleSeal(sealed), { state: "valid", organ: "record-table" });
  assert.deepEqual(readModuleSeal(sealed.replace("x = 1", "x = 2")), { state: "broken" });
  assert.deepEqual(readModuleSeal(sealed.replace(/sha256=[0-9a-f]{4}/, "sha256=0000")), { state: "broken" });
  assert.deepEqual(readModuleSeal("// siso-ui-bank:sealed organ=Bad sha256=zz\nx"), { state: "broken" });
  assert.deepEqual(readModuleSeal("export const x = 1;"), { state: "none" });
});

test("canonicalJson sorts keys at every depth and refuses non-finite numbers", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null }, u: undefined }), '{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
  assert.throws(() => canonicalJson({ x: Number.NaN }), /CANONICAL_NON_FINITE/);
});

test("seals: sha256 detects edits; hmac needs the right key", () => {
  const body = { a: 1 };
  assert.equal(verifySeal(body, sealOf(body)), true);
  assert.equal(verifySeal({ a: 2 }, sealOf(body)), false);
  const keyed = sealOf(body, "k1");
  assert.equal(verifySeal(body, keyed, "k1"), true);
  assert.equal(verifySeal(body, keyed, "k2"), false);
  assert.equal(verifySeal(body, keyed), false);
});

test("gap receipts: derived ids are content-addressed; stored receipts must keep their seal", () => {
  const input = { repoId: "house-a", screenIntent: "staff rota", reason: "no calendar organ", customLocWritten: 10 };
  const a = makeGapReceipt(input, "mcp", "2026-12-10T00:00:00Z");
  const b = makeGapReceipt(input, "mcp", "2026-12-10T00:00:00Z");
  assert.equal(a.gapId, b.gapId);
  assert.match(a.gapId, /^gap-[0-9a-f]{12}$/);
  assert.equal(parseGapReceipt(JSON.parse(JSON.stringify(a))).ok, true);
  assert.equal(parseGapReceipt({ ...a, customLocWritten: 11 }).ok, false);
  assert.throws(() => makeGapReceipt(input, "mcp", "yesterday"), /GAP_BAD_TIME/);
});

test("gap input: field errors are pinpointed and credentials are refused", () => {
  const out = checkGapInput({ repoId: "", screenIntent: "x", reason: "ok reason", customLocWritten: -1, blockedOrgan: "Not An Id", gapId: "nope" });
  assert.equal(out.ok, false);
  assert.deepEqual(out.ok ? [] : out.errors.map((e) => e.path), ["$.repoId", "$.screenIntent", "$.customLocWritten", "$.blockedOrgan", "$.gapId"]);
  assert.equal(looksSecret(`ghp_${"a".repeat(36)}`), true);
  assert.equal(looksSecret("plain words"), false);
});
