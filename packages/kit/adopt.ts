// Brownfield Adoption Kit (`siso adopt`): zero-rewrite grafting of standalone platform primitives into live client repos.
//   --scan <repo>                  <5s read-only baseline scan + graftable module ROI menu
//   --add <module> <repo>          vendors ONLY the selected standalone module, its test + brand-neutral `.upstream-graft.json`
//   --upgrade <repo>               refreshes grafted modules from current upstream commit cleanly
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const GRAFT_LOCK = '.upstream-graft.json';
export const GRAFT_SCHEMA = 'upstream.graft-lock/1';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface GraftModuleSpec {
  readonly id: string;
  readonly summary: string;
  readonly sourceFiles: readonly string[];
  /** Shipped beside the source and run by `ciHook`, so it may import only Node and the module itself. */
  readonly testFile: string;
  readonly targetDir: string;
  readonly ciHook: string;
}

const graftSpec = (id: string, sourceFile: string, testFile: string, summary: string, targetDir = `ops/graft/${id}`): GraftModuleSpec => {
  // Names the file: `node --test` exits 0 on a wildcard that matches nothing, and 1 on a named file that is gone.
  return { id, summary, sourceFiles: [sourceFile], testFile, targetDir, ciHook: `TZ=UTC node --test ${targetDir}/${basename(testFile)}` };
};

export const GRAFTABLE_MODULES: readonly GraftModuleSpec[] = [
  graftSpec('vaccines', 'packages/vaccines/vaccine.ts', 'packages/vaccines/vaccine.test.ts',
    'Zero-dep ScarVaccine regression runner (pins real production scars as deterministic checks)'),
  graftSpec('reality-gates', 'packages/truth/reality-gates.ts', 'packages/truth/test/reality-gates.test.ts',
    'Five Lauren Tan T4-REALITY anti-fake gates (no-prod-stubs, conformance lock, Tier A/B/C, non-vacuous parity)'),
  graftSpec('feature-parity', 'packages/truth/feature-parity.ts', 'packages/truth/test/feature-parity.test.ts',
    'Incumbent-vs-rewrite parity ledger failing closed on MISSING, STUB_503, or VACUOUS_200'),
  graftSpec('non-superuser-guard', 'packages/db/non-superuser-guard.ts', 'packages/db/non-superuser-guard.test.ts',
    'Runtime & static Postgres non-superuser role guard (catches missing GRANTs & RLS)'),
  graftSpec('business-core', 'packages/packs/horizontal-physics.ts', 'packages/packs/horizontal-physics.test.ts',
    'Whole-number money ledger, role permissions, do-it-once commits and two-person approvals',
    'packages/business-core'), // the app runs on it; under ops/ the kit's audit/factory-ratio counts it as tooling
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
    if (m.id === 'business-core' && floatMoneyHints + roleChecks > 0) {
      reason = `Detected ${floatMoneyHints} decimal money value(s) and ${roleChecks} inline role check(s); gives both one tested home.`;
    }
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
    .replace(/\.\.\/contract\/contract\.api\.ts/g, './contract-shim.ts')
    .replace(/(from ['"])\.\.\/([\w-]+\.ts['"])/g, '$1./$2'); // a test kept in test/ lands beside its module
}

const CONTRACT_SHIM = `// Minimal zero-dep type guard shim vendored alongside grafted module.
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
`;

const specOf = (id: string): GraftModuleSpec => {
  const spec = GRAFTABLE_MODULES.find((m) => m.id === id);
  if (!spec) throw new Error(`Unknown graft module "${id}". Available: ${GRAFTABLE_MODULES.map((m) => m.id).join(', ')}`);
  return spec;
};

/** Every file one graft writes, source first, keyed by its path in the client repo. */
function graftFiles(spec: GraftModuleSpec, upstreamRoot: string): ReadonlyMap<string, string> {
  const files = new Map([...spec.sourceFiles, spec.testFile].map((src) =>
    [`${spec.targetDir}/${basename(src)}`, brandNeutralBody(readFileSync(join(upstreamRoot, src), 'utf8'))]));
  if ([...files.values()].some((body) => body.includes('./contract-shim.ts'))) files.set(`${spec.targetDir}/contract-shim.ts`, CONTRACT_SHIM);
  return files;
}

/** Files a graft would overwrite that are not the copy it left there: edited since, or the client's own. */
function graftClashes(absRepo: string, files: ReadonlyMap<string, string>, locked: Readonly<Record<string, string>>): { path: string; reason: string }[] {
  const out: { path: string; reason: string }[] = [];
  for (const [path, body] of files) {
    const abs = join(absRepo, path);
    if (!existsSync(abs)) continue;
    const have = readFileSync(abs, 'utf8');
    if (have === body || sha256(have) === locked[path]) continue;
    out.push({ path, reason: locked[path] === undefined ? 'already there and not from a graft; pass force' : 'modified locally; pass force' });
  }
  return out;
}

/** Graft one standalone zero-dep module and its test into a brownfield repo with brand-neutral lockfile. */
export function addGraftModule(
  moduleId: string,
  targetRepo: string,
  upstreamRoot = ROOT,
  opts?: { readonly force?: boolean },
): { readonly moduleId: string; readonly filesWritten: readonly string[]; readonly ciHook: string; readonly lockPath: string } {
  const spec = specOf(moduleId);
  const absRepo = resolve(targetRepo);
  const lock = readGraftLock(absRepo);
  const files = graftFiles(spec, upstreamRoot);
  const clash = opts?.force === true ? undefined : graftClashes(absRepo, files, lock.modules[spec.id]?.files ?? {})[0];
  if (clash) throw new Error(`Refusing to overwrite ${clash.path}: ${clash.reason}`);
  const fileHashes: Record<string, string> = {};
  for (const [rel, body] of files) {
    const abs = join(absRepo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
    fileHashes[rel] = sha256(body);
  }
  const nextModules = { ...lock.modules, [spec.id]: { targetDir: spec.targetDir, files: fileHashes, ciHook: spec.ciHook } };
  const nextLock: GraftLockFile = { schema: GRAFT_SCHEMA, updatedAt: new Date().toISOString().slice(0, 10), modules: nextModules };
  const lockPath = join(absRepo, GRAFT_LOCK);
  writeFileSync(lockPath, `${JSON.stringify(nextLock, null, 2)}\n`);
  return { moduleId: spec.id, filesWritten: [...files.keys()], ciHook: spec.ciHook, lockPath: relative(absRepo, lockPath) || GRAFT_LOCK };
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
    const localConflicts: GraftConflict[] = opts?.force === true ? [] : [
      ...Object.keys(lockedFiles).filter((rel) => !existsSync(join(absRepo, rel))).map((path) => ({ moduleId: id, path, reason: 'missing on disk' })),
      ...graftClashes(absRepo, graftFiles(specOf(id), upstreamRoot), lockedFiles).map((c) => ({ moduleId: id, ...c })),
    ];
    if (localConflicts.length > 0) { conflicts.push(...localConflicts); continue; }
    const before = JSON.stringify(lockedFiles);
    addGraftModule(id, absRepo, upstreamRoot, { force: opts?.force === true });
    if (before === JSON.stringify(readGraftLock(absRepo).modules[id]?.files ?? {})) unchanged.push(id);
    else upgraded.push(id);
  }
  return { upgraded, unchanged, conflicts };
}
