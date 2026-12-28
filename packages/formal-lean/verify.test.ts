import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditAxiomReport,
  EXPECTED_THEOREMS,
  parseAxiomLines,
  scanForbiddenTokens,
  stripLeanComments,
  verifyLeanProject,
} from './verify.ts';

const FORMAL_LEAN_DIR = dirname(fileURLToPath(import.meta.url));

test('repo Lean 4.16 sources have zero forbidden trust-breaking tokens and pin v4.16.0', () => {
  const toolchain = readFileSync(join(FORMAL_LEAN_DIR, 'lean-toolchain'), 'utf8').trim();
  assert.equal(toolchain, 'leanprover/lean4:v4.16.0');
  const hits = scanForbiddenTokens(FORMAL_LEAN_DIR);
  assert.deepEqual(hits, []);
  const gate = readFileSync(join(FORMAL_LEAN_DIR, 'FormalLean', 'AxiomGate.lean'), 'utf8');
  for (const name of EXPECTED_THEOREMS) {
    assert.ok(gate.includes(`#print axioms ${name}`), `AxiomGate.lean must audit ${name}`);
  }
});

test('planted sorry / custom axiom fails closed both statically and in axiom audit', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'siso-formal-lean-sorry-'));
  try {
    writeFileSync(
      join(scratch, 'Bad.lean'),
      [
        '-- comment mentioning sorry and axiom is fine',
        '/- nested /- block comment with native_decide -/ sorry -/',
        'theorem cheated : 1 = 2 := by sorry',
        'axiom custom_escape : False',
        '',
      ].join('\n'),
      'utf8',
    );
    const hits = scanForbiddenTokens(scratch);
    assert.equal(hits.length, 2, `expected exactly 2 forbidden tokens, got ${JSON.stringify(hits)}`);
    assert.ok(hits.some((h) => h.includes("forbidden token 'sorry'")));
    assert.ok(hits.some((h) => h.includes("forbidden token 'axiom'")));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const parsed = parseAxiomLines([
    "'Demo.good' depends on axioms: [propext, Quot.sound]",
    "'Demo.pure' does not depend on any axioms",
    "'Demo.cheated' depends on axioms: [propext, sorryAx]",
    "'Demo.reflected' depends on axioms: [propext, Lean.ofReduceBool, Quot.sound]",
    "'Demo.custom' depends on axioms: [MyCustomAxiom]",
  ].join('\n'));
  assert.equal(parsed.length, 5);
  const audit = auditAxiomReport(parsed, ['Demo.good', 'Demo.pure', 'Demo.missing']);
  assert.equal(audit.sorryCount, 1);
  assert.ok(audit.violations.some((v) => v.includes("forbidden axiom 'sorryAx'")));
  assert.ok(audit.violations.some((v) => v.includes("forbidden axiom 'Lean.ofReduceBool'")));
  assert.ok(audit.violations.some((v) => v.includes("forbidden axiom 'MyCustomAxiom'")));
  assert.ok(audit.violations.some((v) => v.includes("required theorem 'Demo.missing' missing")));
});

test('verifyLeanProject fails closed when lake fails, emits warnings, or prints forbidden axioms', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'siso-formal-lean-fake-'));
  try {
    const binDir = join(scratch, 'bin');
    const projDir = join(scratch, 'proj');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(projDir, 'FormalLean'), { recursive: true });
    writeFileSync(join(projDir, 'lean-toolchain'), 'leanprover/lean4:v4.16.0\n', 'utf8');
    writeFileSync(join(projDir, 'FormalLean', 'Ok.lean'), 'theorem ok : True := trivial\n', 'utf8');

    const fakeLake = join(binDir, 'lake');
    writeFileSync(fakeLake, '#!/bin/sh\nif [ "$1" = "build" ]; then exit 1; fi\nexit 1\n', 'utf8');
    chmodSync(fakeLake, 0o755);
    const failedBuild = verifyLeanProject({
      dir: projDir,
      expectedTheorems: ['Demo.ok'],
      env: { ...process.env, PATH: binDir, HOME: scratch },
    });
    assert.equal(failedBuild.ok, false);
    assert.ok(failedBuild.violations.some((v) => v.includes('lake build failed')));

    writeFileSync(
      fakeLake,
      "#!/bin/sh\nif [ \"$1\" = \"build\" ]; then exit 0; fi\necho \"'Demo.ok' depends on axioms: [propext, Lean.ofReduceBool]\"\n",
      'utf8',
    );
    chmodSync(fakeLake, 0o755);
    const reflected = verifyLeanProject({
      dir: projDir,
      expectedTheorems: ['Demo.ok'],
      env: { ...process.env, PATH: binDir, HOME: scratch },
    });
    assert.equal(reflected.ok, false);
    assert.ok(reflected.violations.some((v) => v.includes("forbidden axiom 'Lean.ofReduceBool'")));

    writeFileSync(
      fakeLake,
      "#!/bin/sh\nif [ \"$1\" = \"build\" ]; then exit 0; fi\necho \"'Demo.ok' depends on axioms: [propext, Quot.sound]\"\n",
      'utf8',
    );
    chmodSync(fakeLake, 0o755);
    const clean = verifyLeanProject({
      dir: projDir,
      expectedTheorems: ['Demo.ok'],
      env: { ...process.env, PATH: binDir, HOME: scratch },
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.sorryCount, 0);
    assert.deepEqual(clean.violations, []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('stripLeanComments removes comments and string literals while keeping code tokens', () => {
  const cleaned = stripLeanComments('-- sorry\n/- admit /- axiom -/ -/\n"native_decide"\ntheorem ok : True := trivial\n');
  assert.equal(cleaned.includes('sorry'), false);
  assert.equal(cleaned.includes('admit'), false);
  assert.equal(cleaned.includes('axiom'), false);
  assert.equal(cleaned.includes('native_decide'), false);
  assert.equal(cleaned.includes('theorem ok'), true);
});
