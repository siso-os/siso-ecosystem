// Live Lean 4.16.0 kernel verification & planted-broken-theorem check (invoked by .github/workflows/lean-proofs.yml).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPECTED_THEOREMS, verifyLeanProject } from '../verify.ts';

const FORMAL_LEAN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

const result = verifyLeanProject({ dir: FORMAL_LEAN_DIR });
assert.equal(result.ok, true, `expected ok=true, violations=${JSON.stringify(result.violations)}`);
assert.equal(result.toolchain, 'leanprover/lean4:v4.16.0');
assert.equal(result.sorryCount, 0);
assert.deepEqual(result.violations, []);
assert.equal(result.theorems.length, EXPECTED_THEOREMS.length);
for (const t of result.theorems) {
  assert.equal(t.axioms.includes('sorryAx'), false, `${t.theorem} must not use sorryAx`);
  assert.equal(t.axioms.includes('Lean.ofReduceBool'), false, `${t.theorem} must not use Lean.ofReduceBool`);
  assert.equal(t.axioms.includes('Lean.trustCompiler'), false, `${t.theorem} must not use Lean.trustCompiler`);
}

const scratch = mkdtempSync(join(tmpdir(), 'siso-formal-lean-broken-'));
try {
  mkdirSync(join(scratch, 'FormalLean'), { recursive: true });
  writeFileSync(join(scratch, 'lean-toolchain'), readFileSync(join(FORMAL_LEAN_DIR, 'lean-toolchain'), 'utf8'), 'utf8');
  writeFileSync(join(scratch, 'lakefile.toml'), readFileSync(join(FORMAL_LEAN_DIR, 'lakefile.toml'), 'utf8'), 'utf8');
  writeFileSync(
    join(scratch, 'FormalLean', 'PlantedBroken.lean'),
    [
      'namespace FormalLean.PlantedBroken',
      'theorem planted_false : (1 : Nat) = 2 := by',
      '  rfl',
      'end FormalLean.PlantedBroken',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(scratch, 'FormalLean', 'AxiomGate.lean'),
    'import FormalLean.PlantedBroken\n#print axioms FormalLean.PlantedBroken.planted_false\n',
    'utf8',
  );
  writeFileSync(
    join(scratch, 'FormalLean.lean'),
    'import FormalLean.PlantedBroken\nimport FormalLean.AxiomGate\n',
    'utf8',
  );
  const broken = verifyLeanProject({
    dir: scratch,
    expectedTheorems: ['FormalLean.PlantedBroken.planted_false'],
  });
  assert.equal(broken.ok, false, 'planted broken theorem MUST fail lake build');
  assert.ok(
    broken.violations.some((v) => v.includes('lake build failed')),
    `expected lake build failure violation, got ${JSON.stringify(broken.violations)}`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

process.stdout.write(
  `formal-lean live proof check PASS: ${String(result.theorems.length)} theorems verified (${String(result.buildMs)} ms) + planted broken theorem rejected\n`,
);
