// Brownfield Adoption Kit (`siso adopt`): zero-rewrite grafting of standalone platform primitives into live client repos.
//   --scan <repo>                  <5s read-only baseline scan + graftable module ROI menu
//   --add <module> <repo>          vendors ONLY the selected standalone module + brand-neutral `.upstream-graft.json`
//   --upgrade <repo>               refreshes grafted modules from current upstream commit cleanly
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const GRAFT_LOCK = '.upstream-graft.json';
export const GRAFT_SCHEMA = 'upstream.graft-lock/1';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface GraftModuleSpec {
  readonly id: string;
  readonly summary: string;
  readonly sourceFiles: readonly string[];
  readonly targetDir: string;
  readonly ciHook: string;
}

export const GRAFTABLE_MODULES: readonly GraftModuleSpec[] = [
  {
    id: 'vaccines',
    summary: 'Zero-dep ScarVaccine regression runner (pins real production scars as deterministic checks)',
    sourceFiles: ['packages/vaccines/vaccine.ts'],
    targetDir: 'ops/graft/vaccines',
    ciHook: 'TZ=UTC node --test ops/graft/vaccines/*.test.ts',
  },
  {
    id: 'reality-gates',
    summary: 'Five Lauren Tan T4-REALITY anti-fake gates (no-prod-stubs, conformance lock, Tier A/B/C, non-vacuous parity)',
    sourceFiles: ['packages/truth/reality-gates.ts'],
    targetDir: 'ops/graft/reality-gates',
    ciHook: 'TZ=UTC node --test ops/graft/reality-gates/*.test.ts',
  },
  {
    id: 'feature-parity',
    summary: 'Incumbent-vs-rewrite parity ledger failing closed on MISSING, STUB_503, or VACUOUS_200',
    sourceFiles: ['packages/truth/feature-parity.ts'],
    targetDir: 'ops/graft/feature-parity',
    ciHook: 'TZ=UTC node --test ops/graft/feature-parity/*.test.ts',
  },
  {
    id: 'non-superuser-guard',
    summary: 'Runtime & static Postgres non-superuser role guard (catches missing GRANTs & RLS)',
    sourceFiles: ['packages/db/non-superuser-guard.ts'],
    targetDir: 'ops/graft/non-superuser-guard',
    ciHook: 'TZ=UTC node --test ops/graft/non-superuser-guard/*.test.ts',
  },
];

export interface ScanCounts {
  readonly filesScanned: number;
  readonly asAny: number;
  readonly fixedSleeps: number;
  readonly floatMoneyHints: number;
  readonly roleChecks: number;
  readonly pgSuperuserRefs: number;
  readonly stubSignals: number;
}

export interface AdoptScanReport {
  readonly schema: 'upstream.adopt-scan/1';
  readonly elapsedMs: number;
  readonly counts: ScanCounts;
  readonly recommended: readonly { readonly id: string; readonly summary: string; readonly reason: string; readonly ciHook: string }[];
}

export interface GraftLockFile {
  readonly schema: 'upstream.graft-lock/1';
  readonly updatedAt: string;
  readonly modules: Readonly<Record<string, { readonly targetDir: string; readonly files: Readonly<Record<string, string>>; readonly ciHook: string }>>;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.out', 'coverage', 'fixtures']);
const CODE_EXT = /\.(?:ts|tsx|mts|js|mjs|jsx)$/;
const AS_ANY_RE = /\bas\s+any\b/g;
const SLEEP_RE = /\bsetTimeout\s*\(\s*[^,]+,\s*[1-9]\d{2,}\b/g;
const FLOAT_MONEY_RE = /\b(?:price|amount|total|balance|cents|fee)\w*\s*[:=]\s*\d+\.\d+\b/gi;
const ROLE_CHECK_RE = /\.(?:role|userRole)\s*===?\s*['"][a-z]+['"]/gi;
const PG_SUPER_RE = /postgres:\/\/postgres[:@]|-U\s+postgres\b/g;
const STUB_RE = /\b(NO_[A-Z][A-Z0-9_]*|NOT_WIRED|closed[A-Z][A-Za-z0-9]*)\b/g;

function walkCodeFiles(dir: string, limit = 5000): string[] {
  const out: string[] = [];
  const stack = [resolve(dir)];
  while (stack.length > 0 && out.length < limit) {
    const cur = stack.pop();
    if (!cur || !existsSync(cur)) continue;
    const entries = readdirSync(cur, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(join(cur, e.name));
      } else if (e.isFile() && CODE_EXT.test(e.name)) {
        out.push(join(cur, e.name));
      }
    }
  }
  return out.toSorted();
}

const countMatches = (text: string, re: RegExp): number => (text.match(re) ?? []).length;
const sha256 = (buf: string | Buffer): string => createHash('sha256').update(buf).digest('hex');

/** Read-only <5s brownfield repo scan producing measured baseline counts + recommended standalone grafts. */
export function scanBrownfieldRepo(targetRepo: string): AdoptScanReport {
  const t0 = performance.now();
  const files = walkCodeFiles(targetRepo);
  let asAny = 0;
  let fixedSleeps = 0;
  let floatMoneyHints = 0;
  let roleChecks = 0;
  let pgSuperuserRefs = 0;
  let stubSignals = 0;
  for (const abs of files) {
    const text = readFileSync(abs, 'utf8');
    asAny += countMatches(text, AS_ANY_RE);
    fixedSleeps += countMatches(text, SLEEP_RE);
    floatMoneyHints += countMatches(text, FLOAT_MONEY_RE);
    roleChecks += countMatches(text, ROLE_CHECK_RE);
    pgSuperuserRefs += countMatches(text, PG_SUPER_RE);
    stubSignals += countMatches(text, STUB_RE);
  }
  const counts: ScanCounts = { filesScanned: files.length, asAny, fixedSleeps, floatMoneyHints, roleChecks, pgSuperuserRefs, stubSignals };
  const recommended = GRAFTABLE_MODULES.map((m) => {
    let reason = 'Zero-dependency standalone safety upgrade (no rewrite required).';
    if (m.id === 'reality-gates' && stubSignals > 0) reason = `Detected ${stubSignals} stub signal(s) in code; blocks fake green merges.`;
    if (m.id === 'non-superuser-guard' && pgSuperuserRefs > 0) reason = `Detected ${pgSuperuserRefs} postgres superuser ref(s); catches missing GRANTs.`;
    if (m.id === 'vaccines') reason = 'Pins every production incident as a permanent <10ms regression vaccine.';
    return { id: m.id, summary: m.summary, reason, ciHook: m.ciHook };
  });
  return {
    schema: 'upstream.adopt-scan/1',
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
    counts,
    recommended,
  };
}

function readGraftLock(targetRepo: string): GraftLockFile {
  const p = join(targetRepo, GRAFT_LOCK);
  if (!existsSync(p)) return { schema: GRAFT_SCHEMA, updatedAt: new Date().toISOString().slice(0, 10), modules: {} };
  const raw = parseJson(readFileSync(p, 'utf8'));
  if (!isRecord(raw) || !isRecord(raw['modules'])) throw new Error(`Invalid ${GRAFT_LOCK} in ${targetRepo}`);
  const modules: Record<string, { targetDir: string; files: Record<string, string>; ciHook: string }> = {};
  for (const [k, v] of Object.entries(raw['modules'])) {
    if (!isRecord(v) || typeof v['targetDir'] !== 'string' || typeof v['ciHook'] !== 'string' || !isRecord(v['files'])) {
      throw new Error(`Invalid module record "${k}" in ${GRAFT_LOCK} in ${targetRepo}`);
    }
    const files: Record<string, string> = {};
    for (const [fk, fv] of Object.entries(v['files'])) {
      if (typeof fv !== 'string') throw new Error(`Invalid file hash for "${fk}" in module "${k}" in ${GRAFT_LOCK}`);
      files[fk] = fv;
    }
    modules[k] = { targetDir: v['targetDir'], files, ciHook: v['ciHook'] };
  }
  return { schema: GRAFT_SCHEMA, updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '', modules };
}

/** Sanitize agency brand strings from grafted file headers for white-label partner compliance. */
function brandNeutralBody(body: string): string {
  return body
    .replace(/\bSISO\b/g, 'Upstream')
    .replace(/\bsiso\b/g, 'upstream')
    .replace(/\.\.\/contract\/contract\.api\.ts/g, './contract-shim.ts');
}

const CONTRACT_SHIM = `// Minimal zero-dep type guard shim vendored alongside grafted module.
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
`;

/** Graft one standalone zero-dep module into a brownfield repo with brand-neutral lockfile. */
export function addGraftModule(
  moduleId: string,
  targetRepo: string,
  upstreamRoot = ROOT,
  opts?: { readonly force?: boolean },
): { readonly moduleId: string; readonly filesWritten: readonly string[]; readonly ciHook: string; readonly lockPath: string } {
  const spec = GRAFTABLE_MODULES.find((m) => m.id === moduleId);
  if (!spec) throw new Error(`Unknown graft module "${moduleId}". Available: ${GRAFTABLE_MODULES.map((m) => m.id).join(', ')}`);
  const absRepo = resolve(targetRepo);
  const lock = readGraftLock(absRepo);
  const existing = lock.modules[spec.id];
  if (existing && opts?.force !== true) {
    for (const [rel, wantHash] of Object.entries(existing.files)) {
      const abs = join(absRepo, rel);
      if (existsSync(abs) && sha256(readFileSync(abs, 'utf8')) !== wantHash) {
        throw new Error(`Refusing to overwrite locally modified graft file ${rel}; pass force`);
      }
    }
  }
  const filesWritten: string[] = [];
  const fileHashes: Record<string, string> = {};
  let needsShim = false;

  for (const srcRel of spec.sourceFiles) {
    const raw = readFileSync(join(upstreamRoot, srcRel), 'utf8');
    if (raw.includes('../contract/contract.api.ts')) needsShim = true;
    const clean = brandNeutralBody(raw);
    const dstRel = join(spec.targetDir, srcRel.split('/').pop() ?? 'module.ts').split('\\').join('/');
    const dstAbs = join(absRepo, dstRel);
    mkdirSync(dirname(dstAbs), { recursive: true });
    writeFileSync(dstAbs, clean);
    filesWritten.push(dstRel);
    fileHashes[dstRel] = sha256(clean);
  }
  if (needsShim) {
    const shimRel = join(spec.targetDir, 'contract-shim.ts').split('\\').join('/');
    const shimAbs = join(absRepo, shimRel);
    writeFileSync(shimAbs, CONTRACT_SHIM);
    filesWritten.push(shimRel);
    fileHashes[shimRel] = sha256(CONTRACT_SHIM);
  }
  const nextModules = { ...lock.modules, [spec.id]: { targetDir: spec.targetDir, files: fileHashes, ciHook: spec.ciHook } };
  const nextLock: GraftLockFile = { schema: GRAFT_SCHEMA, updatedAt: new Date().toISOString().slice(0, 10), modules: nextModules };
  const lockPath = join(absRepo, GRAFT_LOCK);
  writeFileSync(lockPath, `${JSON.stringify(nextLock, null, 2)}\n`);
  return { moduleId: spec.id, filesWritten, ciHook: spec.ciHook, lockPath: relative(absRepo, lockPath) || GRAFT_LOCK };
}

interface GraftConflict { readonly moduleId: string; readonly path: string; readonly reason: string }

/** Upgrade ONLY the modules already recorded in `.upstream-graft.json`; preserves local edits unless `force` is true. */
export function upgradeGraftModules(
  targetRepo: string,
  upstreamRoot = ROOT,
  opts?: { readonly force?: boolean },
): { readonly upgraded: readonly string[]; readonly unchanged: readonly string[]; readonly conflicts: readonly GraftConflict[] } {
  const absRepo = resolve(targetRepo);
  const lock = readGraftLock(absRepo);
  const ids = Object.keys(lock.modules).toSorted();
  if (ids.length === 0) throw new Error(`No grafted modules found in ${GRAFT_LOCK}; run adopt --add first.`);
  const upgraded: string[] = [];
  const unchanged: string[] = [];
  const conflicts: GraftConflict[] = [];
  for (const id of ids) {
    const lockedFiles = lock.modules[id]?.files ?? {};
    const localConflicts: GraftConflict[] = [];
    if (opts?.force !== true) {
      for (const [rel, wantHash] of Object.entries(lockedFiles)) {
        const abs = join(absRepo, rel);
        if (!existsSync(abs)) localConflicts.push({ moduleId: id, path: rel, reason: 'missing on disk' });
        else if (sha256(readFileSync(abs, 'utf8')) !== wantHash) localConflicts.push({ moduleId: id, path: rel, reason: 'modified locally; pass force' });
      }
    }
    if (localConflicts.length > 0) { conflicts.push(...localConflicts); continue; }
    const before = JSON.stringify(lockedFiles);
    addGraftModule(id, absRepo, upstreamRoot, { force: opts?.force === true });
    if (before === JSON.stringify(readGraftLock(absRepo).modules[id]?.files ?? {})) unchanged.push(id);
    else upgraded.push(id);
  }
  return { upgraded, unchanged, conflicts };
}
