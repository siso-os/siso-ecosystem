// Fail-closed Lean 4.16 formal proof verifier & zero-sorryAx / zero-ofReduceBool axiom gate.
// Runs `lake build` (with `-DwarningAsError=true`), scans sources for forbidden trust-breaking
// tokens, executes `FormalLean/AxiomGate.lean`, and asserts every theorem depends ONLY on
// standard Lean 4 core axioms (`propext`, `Quot.sound`, `Classical.choice`, or empty).

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Standard Lean 4 kernel axioms allowed by this gate. */
export const ALLOWED_AXIOMS: ReadonlySet<string> = new Set([
  'propext',
  'Quot.sound',
  'Classical.choice',
]);

/** Theorems required to be audited by `FormalLean/AxiomGate.lean`. */
export const EXPECTED_THEOREMS: readonly string[] = [
  'FormalLean.BloodSimdMutants.gate_getElem_equiv',
  'FormalLean.BloodSimdMutants.gateOr_getElem_equiv',
  'FormalLean.BloodSimdMutants.stepBits_equiv_scalar',
  'FormalLean.BloodSimdMutants.startBits_eq_encodeBits',
  'FormalLean.BloodSimdMutants.runSimdTrace_equiv_scalar',
  'FormalLean.BloodSimdMutants.simd64x8_zero_diff',
  'FormalLean.BloodLeaksSwar.lowestFullN_spec',
  'FormalLean.BloodLeaksSwar.lowestFull32_eq_zero_iff',
  'FormalLean.BloodLeaksSwar.lowestFull32_least_full_byte',
  'FormalLean.BloodLeaksSwar.lowestFull64_eq_zero_iff',
  'FormalLean.BloodLeaksSwar.lowestFull64_least_full_byte',
  'FormalLean.BloodLeaksSwar.run16_implies_lowestFull32_ne_zero',
  'FormalLean.BloodLeaksSwar.run16_implies_lowestFull64_ne_zero',
  'FormalLean.BloodLeaksSwar.sieveWith_monotone',
  'FormalLean.BloodLeaksSwar.sieveWith_sound',
  'FormalLean.BloodLeaksSwar.gram6Mask_sound',
  'FormalLean.BloodLeaksSwar.clearLowestBit64_sound',
  'FormalLean.BijectiveShard.extGcd_bezout',
  'FormalLean.BijectiveShard.modInv_lt',
  'FormalLean.BijectiveShard.mul_modInv_eq_one',
  'FormalLean.BijectiveShard.shardUnperm_shardPerm',
  'FormalLean.BijectiveShard.shardPerm_shardUnperm',
  'FormalLean.BijectiveShard.shardPerm_injective',
  'FormalLean.BijectiveShard.shardPerm_surjective',
  'FormalLean.BijectiveShard.shardPartition_sound',
  'FormalLean.BijectiveShard.non_coprime_collides',
];

const FORBIDDEN_TOKEN_RE = /\b(sorry|admit|axiom|native_decide|unsafe|implemented_by)\b/g;
const AXIOM_ENTRY_RE = /'([^']+)'\s+(?:depends on axioms:\s*\[([^\]]*)\]|(does not depend on any axioms))/g;

export interface TheoremAxioms {
  readonly theorem: string;
  readonly axioms: readonly string[];
}

export interface VerifyOptions {
  readonly dir?: string;
  readonly axiomGateFile?: string;
  readonly expectedTheorems?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly toolchain: string;
  readonly buildMs: number;
  readonly theorems: readonly TheoremAxioms[];
  readonly sorryCount: number;
  readonly violations: readonly string[];
}

/** Strip Lean `--` line comments and nested `/- ... -/` block comments while preserving line count. */
export function stripLeanComments(source: string): string {
  const chars: string[] = [];
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth += 1;
        chars.push(' ', ' ');
        i += 2;
      } else if (ch === '-' && next === '/') {
        blockDepth -= 1;
        chars.push(' ', ' ');
        i += 2;
      } else {
        chars.push(ch === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\' && i + 1 < source.length) {
        chars.push(' ', ' ');
        i += 2;
      } else {
        if (ch === '"') inString = false;
        chars.push(ch === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '-') {
      blockDepth = 1;
      chars.push(' ', ' ');
      i += 2;
    } else if (ch === '-' && next === '-') {
      while (i < source.length && source[i] !== '\n') {
        chars.push(' ');
        i += 1;
      }
    } else if (ch === '"') {
      inString = true;
      chars.push(' ');
      i += 1;
    } else {
      chars.push(ch);
      i += 1;
    }
  }
  return chars.join('');
}

/** Recursively list all `.lean` source files under `dir`, skipping `.lake/`. */
function listLeanFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.lake' || entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.lean')) out.push(full);
    }
  };
  walk(dir);
  return out.toSorted();
}

/** Scan all `.lean` files under `dir` for forbidden trust-breaking tokens outside comments/strings. */
export function scanForbiddenTokens(dir: string): readonly string[] {
  const violations: string[] = [];
  for (const file of listLeanFiles(dir)) {
    const rel = relative(dir, file);
    const cleaned = stripLeanComments(readFileSync(file, 'utf8'));
    const lines = cleaned.split('\n');
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx] ?? '';
      for (const match of line.matchAll(FORBIDDEN_TOKEN_RE)) {
        const tok = match[1] ?? '';
        violations.push(`${rel}:${String(lineIdx + 1)}: forbidden token '${tok}'`);
      }
    }
  }
  return violations;
}

/** Parse `#print axioms` output emitted by Lean 4 (handles multi-line wrapped axiom lists). */
export function parseAxiomLines(output: string): readonly TheoremAxioms[] {
  const out: TheoremAxioms[] = [];
  for (const match of output.matchAll(AXIOM_ENTRY_RE)) {
    const theorem = match[1] ?? '';
    const listRaw = match[2];
    if (listRaw !== undefined) {
      const axioms = listRaw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      out.push({ theorem, axioms });
    } else {
      out.push({ theorem, axioms: [] });
    }
  }
  return out;
}

/** Audit parsed `#print axioms` entries against `ALLOWED_AXIOMS` and `expectedTheorems`. */
export function auditAxiomReport(
  entries: readonly TheoremAxioms[],
  expectedTheorems: readonly string[],
): { readonly sorryCount: number; readonly violations: readonly string[] } {
  const violations: string[] = [];
  let sorryCount = 0;
  if (entries.length === 0) {
    violations.push('no #print axioms entries emitted (vacuous green refused)');
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    seen.add(entry.theorem);
    for (const ax of entry.axioms) {
      if (ax === 'sorryAx') sorryCount += 1;
      if (!ALLOWED_AXIOMS.has(ax)) {
        violations.push(`theorem '${entry.theorem}' depends on forbidden axiom '${ax}'`);
      }
    }
  }
  for (const req of expectedTheorems) {
    if (!seen.has(req)) {
      violations.push(`required theorem '${req}' missing from axiom audit`);
    }
  }
  return { sorryCount, violations };
}

function buildEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...baseEnv, TZ: 'UTC' };
  const home = env['HOME'] ?? '';
  const elanBin = home !== '' ? join(home, '.elan', 'bin') : '';
  const currentPath = env['PATH'] ?? '';
  if (elanBin !== '' && !currentPath.split(':').includes(elanBin)) {
    env['PATH'] = `${elanBin}:${currentPath}`;
  }
  return env;
}

function runCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: boolean; readonly output: string } {
  try {
    const stdout = execFileSync(cmd, [...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, output: stdout };
  } catch (err: unknown) {
    const rec = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
    const out = typeof rec['stdout'] === 'string' ? rec['stdout'] : '';
    const errOut = typeof rec['stderr'] === 'string' ? rec['stderr'] : '';
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `${out}\n${errOut}\n${msg}`.trim() };
  }
}

/**
 * Run the complete fail-closed Lean 4.16 verification gate:
 *  1. Static forbidden-token scan (`sorry`, `admit`, `axiom`, `native_decide`, `unsafe`, `implemented_by`).
 *  2. `lake build` with `-DwarningAsError=true`.
 *  3. `lake env lean -DwarningAsError=true FormalLean/AxiomGate.lean` to audit every theorem's axioms.
 */
export function verifyLeanProject(options?: VerifyOptions): VerifyResult {
  const defaultDir = dirname(fileURLToPath(import.meta.url));
  const dir = resolve(options?.dir ?? defaultDir);
  const axiomGateFile = options?.axiomGateFile ?? 'FormalLean/AxiomGate.lean';
  const expectedTheorems = options?.expectedTheorems ?? EXPECTED_THEOREMS;
  const env = buildEnv(options?.env);

  const toolchainPath = join(dir, 'lean-toolchain');
  const toolchain = existsSync(toolchainPath) ? readFileSync(toolchainPath, 'utf8').trim() : 'missing';
  const violations: string[] = [];

  if (toolchain === 'missing' || toolchain === '') {
    violations.push('missing lean-toolchain pin');
  }

  violations.push(...scanForbiddenTokens(dir));

  const startMs = Date.now();
  const build = runCommand('lake', ['build'], dir, env);
  const buildMs = Date.now() - startMs;
  if (!build.ok) {
    violations.push(`lake build failed: ${build.output.slice(0, 600)}`);
  }
  if (/^\s*warning:/m.test(build.output)) {
    violations.push('lake build emitted warnings (warnings are fatal)');
  }

  const gate = runCommand('lake', ['env', 'lean', '-DwarningAsError=true', axiomGateFile], dir, env);
  if (!gate.ok) {
    violations.push(`axiom gate check failed: ${gate.output.slice(0, 600)}`);
  }

  const theorems = parseAxiomLines(gate.output);
  const audit = auditAxiomReport(theorems, expectedTheorems);
  violations.push(...audit.violations);

  return {
    ok: violations.length === 0,
    toolchain,
    buildMs,
    theorems,
    sorryCount: audit.sorryCount,
    violations,
  };
}

function main(argv: readonly string[]): number {
  let dir: string | undefined;
  let asJson = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') asJson = true;
    else if (arg === '--dir' && i + 1 < argv.length) {
      dir = argv[i + 1];
      i += 1;
    }
  }
  const result = verifyLeanProject(dir !== undefined ? { dir } : undefined);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const summary = [
      `formal-lean: ok=${String(result.ok)}`,
      `toolchain=${result.toolchain}`,
      `theorems=${String(result.theorems.length)}`,
      `buildMs=${String(result.buildMs)}`,
      `sorryCount=${String(result.sorryCount)}`,
      `violations=${String(result.violations.length)}`,
    ].join(' ');
    process.stdout.write(`${summary}\n`);
    for (const v of result.violations) {
      process.stderr.write(`  ERROR: ${v}\n`);
    }
  }
  return result.ok ? 0 : 1;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = main(process.argv.slice(2));
}
