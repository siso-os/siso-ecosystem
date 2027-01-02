// Brownfield Adoption Kit (`siso adopt`): zero-rewrite grafting of standalone platform primitives into live client repos.
//   --scan <repo>                  <5s read-only baseline scan + graftable module ROI menu
//   --add <module> <repo>          vendors ONLY the selected standalone module, its test + brand-neutral `.upstream-graft.json`
//   --upgrade <repo>               merges what changed upstream into the client's copies and keeps the client's own edits
//   --offer <repo>                 merges the client's own edits back into this checkout, to send upstream as a normal change
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitHeadOf } from '../ci/index.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { safeRepoPath } from '../host/index.ts';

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

const graftSpec = (id: string, sourceFiles: string | readonly string[], testFile: string, summary: string, targetDir = `ops/graft/${id}`): GraftModuleSpec => {
  // Names the file: `node --test` exits 0 on a wildcard that matches nothing, and 1 on a named file that is gone.
  return { id, summary, sourceFiles: [sourceFiles].flat(), testFile, targetDir, ciHook: `TZ=UTC node --test ${targetDir}/${basename(testFile)}` };
};

export const GRAFTABLE_MODULES: readonly GraftModuleSpec[] = [
  graftSpec('vaccines', 'packages/scar-promote/vaccines/vaccine.ts', 'packages/scar-promote/vaccines/vaccine.test.ts',
    'Zero-dep ScarVaccine regression runner (pins real production scars as deterministic checks)'),
  graftSpec('reality-gates', 'packages/truth/reality-gates.ts', 'packages/truth/test/reality-gates.test.ts',
    'Five Lauren Tan T4-REALITY anti-fake gates (no-prod-stubs, conformance lock, Tier A/B/C, non-vacuous parity)'),
  graftSpec('feature-parity', 'packages/truth/feature-parity.ts', 'packages/truth/test/feature-parity.test.ts',
    'Incumbent-vs-rewrite parity ledger failing closed on MISSING, STUB_503, or VACUOUS_200'),
  graftSpec('non-superuser-guard', 'packages/db/non-superuser-guard.ts', 'packages/db/non-superuser-guard.test.ts',
    'Runtime & static Postgres non-superuser role guard (catches missing GRANTs & RLS)'),
  graftSpec('business-core', 'packages/contract/horizontal-physics.ts', 'packages/contract/horizontal-physics.test.ts',
    'Whole-number money ledger, role permissions and do-it-once commits',
    'packages/business-core'), // the app runs on it; under ops/ the kit's audit/factory-ratio counts it as tooling
  graftSpec('approvals', ['approvals.ts', 'approvals.pg.sql', 'approvals.sqlite.sql'].map((f) => `packages/app/approvals/${f}`),
    'packages/app/approvals/approvals.test.ts',
    'Someone else approves exactly what they read, and it happens once: rules in PostgreSQL or SQLite, with cases to run on your own database',
    'packages/approvals'),
  graftSpec('do-once', ['do-once.ts', 'once-sqlite.ts', 'assert.ts'].map((f) => `packages/contract/${f}`),
    'packages/contract/once-sqlite.test.ts',
    'A form, a booking or a payment that is sent twice happens once, also after a crash. The SQLite store comes with it',
    'packages/do-once'),
  graftSpec('hear-users', 'packages/app/hear-users/hear-users.ts', 'packages/app/hear-users/hear-users.test.ts',
    'Hear when something fails for a real visitor: the page, the kind, the status, how many and when. Off until you name your privacy page',
    'packages/hear-users'),
  graftSpec('usage-recorder', ['recorder.ts', 'usage.ts', 'usage.sql', 'read.ts', 'README.md'].map((f) => `packages/app/hear-users/usage-recorder/${f}`),
    'packages/app/hear-users/usage-recorder/usage.test.ts',
    'Which pages people open and which buttons they press: one import, one route, one table. Who and role from your own session, no typed text',
    'packages/usage-recorder'), // where products already hold their copy; `adopt --upgrade` finds it there
  graftSpec('edg-spec', 'packages/edg/spec.ts', 'packages/edg/spec.test.ts',
    'The reader of the EDG v2 data model, for a repo that builds something else from the same graph', 'packages/edg'),
  graftSpec('trace-lock', ['trace-lock.ts', 'compiler.ts', 'def-use.ts'].map((f) => `packages/kit/trace-compile/${f}`),
    'packages/kit/trace-compile/trace-compile.test.ts',
    'Locks a repeated green run of commands into a sealed spell that costs no tokens, and refuses one that holds a secret'),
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

/** The upstream commit a copy was taken from: with it, an upgrade can tell the client's edits from upstream's. */
export interface GraftFrom { readonly version: string; readonly ref: string }
export interface GraftLockModule {
  readonly targetDir: string;
  /** The hash of each file as upstream shipped it, so a file that differs was edited here. */
  readonly files: Readonly<Record<string, string>>;
  readonly ciHook: string;
  readonly from?: GraftFrom;
}
export interface GraftLockFile {
  readonly schema: 'upstream.graft-lock/1';
  readonly updatedAt: string;
  readonly modules: Readonly<Record<string, GraftLockModule>>;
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
  const modules: Record<string, GraftLockModule> = {};
  for (const [k, v] of Object.entries(raw['modules'])) {
    if (!isRecord(v) || typeof v['targetDir'] !== 'string' || typeof v['ciHook'] !== 'string' || !isRecord(v['files'])) {
      throw new Error(`Invalid module record "${k}" in ${GRAFT_LOCK} in ${targetRepo}`);
    }
    const files: Record<string, string> = {};
    for (const [fk, fv] of Object.entries(v['files'])) {
      if (typeof fv !== 'string') throw new Error(`Invalid file hash for "${fk}" in module "${k}" in ${GRAFT_LOCK}`);
      files[fk] = fv;
    }
    const from = v['from'];
    modules[k] = {
      targetDir: v['targetDir'], files, ciHook: v['ciHook'],
      ...(isRecord(from) && typeof from['version'] === 'string' && typeof from['ref'] === 'string'
        ? { from: { version: from['version'], ref: from['ref'] } } : {}),
    };
  }
  return { schema: GRAFT_SCHEMA, updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '', modules };
}

/** Sanitize agency brand strings from grafted file headers for white-label partner compliance. */
function brandNeutralBody(body: string): string {
  return body
    .replace(/\bSISO\b/g, 'Upstream')
    .replace(/\bsiso\b/g, 'upstream')
    .replace(/(?:\.\.\/)+contract\/contract\.api\.ts/g, './contract-shim.ts')
    .replace(/(from ['"])\.\.\/([\w-]+\.ts['"])/g, '$1./$2'); // a test kept in test/ lands beside its module
}

const CONTRACT_SHIM = `// Minimal zero-dep type guard shim vendored alongside grafted module.
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
`;

/** What the shim adds for a module that looks for secrets. The table joins the shim: as a file of its own, its name beside its hash in the
 *  lock reads as a leaked key to gitleaks, and the client cannot commit. */
const secretsShim = (read: ReadSource): string => `
import { createHash } from 'node:crypto';
export const parseJson = (text: string): unknown => JSON.parse(text) as unknown;
export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

${brandNeutralBody(read('packages/contract/secret-patterns.ts'))}`;

const specOf = (id: string): GraftModuleSpec => {
  const spec = GRAFTABLE_MODULES.find((m) => m.id === id);
  if (!spec) throw new Error(`Unknown graft module "${id}". Available: ${GRAFTABLE_MODULES.map((m) => m.id).join(', ')}`);
  return spec;
};

type ReadSource = (src: string) => string;
const sourcesOf = (spec: GraftModuleSpec): readonly string[] => [...spec.sourceFiles, spec.testFile];
const targetOf = (spec: GraftModuleSpec, src: string): string => `${spec.targetDir}/${basename(src)}`;
const fromDisk = (root: string): ReadSource => (src) => readFileSync(join(root, src), 'utf8');

/** Every file one graft writes, source first, keyed by its path in the client repo. */
function graftFiles(spec: GraftModuleSpec, read: ReadSource): ReadonlyMap<string, string> {
  const files = new Map(sourcesOf(spec).map((src) => [targetOf(spec, src), brandNeutralBody(read(src))]));
  const secrets = [...files.values()].some((body) => /\bfindSecrets\b.*contract-shim\.ts/.test(body)) ? secretsShim(read) : '';
  if ([...files.values()].some((body) => body.includes('./contract-shim.ts'))) files.set(`${spec.targetDir}/contract-shim.ts`, CONTRACT_SHIM + secrets);
  return files;
}

function git(cwd: string, ...args: string[]): string | undefined {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : undefined;
}
function upstreamAt(root: string): GraftFrom {
  const pkg = parseJson(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : '';
  return { version, ref: gitHeadOf(root) ?? git(root, 'rev-parse', 'HEAD')?.trim() ?? '' };
}

/** What the client got when it took the copy: today's version if it has not changed, else upstream's history, else undefined. */
function originalOf(spec: GraftModuleSpec, path: string, today: string, locked: GraftLockModule, root: string): string | undefined {
  if (sha256(today) === locked.files[path]) return today;
  const src = sourcesOf(spec).find((f) => targetOf(spec, f) === path);
  const body = src === undefined || !locked.from?.ref ? undefined : git(root, 'show', `${locked.from.ref}:${src}`);
  const neutral = body === undefined ? undefined : brandNeutralBody(body);
  return neutral !== undefined && sha256(neutral) === locked.files[path] ? neutral : undefined;
}

/** git's three-way merge of one file. Where both sides changed the same lines, the text holds both, marked. */
function merge3(mine: string, base: string, theirs: string, labels: readonly [string, string, string]): { readonly body: string; readonly clean: boolean } {
  const dir = mkdtempSync(join(tmpdir(), 'graft-merge-'));
  try {
    const files = [mine, base, theirs].map((body, i) => { const f = join(dir, String(i)); writeFileSync(f, body); return f; });
    const r = spawnSync('git', ['merge-file', '-p', '--diff3', ...labels.flatMap((l) => ['-L', l]), ...files], { encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status === null || r.status > 127) throw new Error(`git merge-file failed: ${r.stderr}`);
    return { body: r.stdout, clean: r.status === 0 };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Files a graft would overwrite that are not the copy it left there: edited since, or the client's own. */
function graftClash(absRepo: string, files: ReadonlyMap<string, string>, locked: GraftLockModule['files']): { path: string; reason: string } | undefined {
  for (const [path, body] of files) {
    const abs = join(absRepo, path);
    if (!existsSync(abs)) continue;
    const have = readFileSync(abs, 'utf8');
    if (have === body || sha256(have) === locked[path]) continue;
    return { path, reason: locked[path] === undefined ? 'already there and not from a graft; pass force' : 'modified locally; pass force' };
  }
  return undefined;
}

function writeAll(absRepo: string, files: Iterable<readonly [string, string]>): void {
  for (const [rel, body] of files) {
    mkdirSync(dirname(join(absRepo, rel)), { recursive: true });
    writeFileSync(join(absRepo, rel), body);
  }
}
function recordGraft(absRepo: string, spec: GraftModuleSpec, files: ReadonlyMap<string, string>, from: GraftFrom): void {
  const hashes = Object.fromEntries([...files].map(([rel, body]) => [rel, sha256(body)]));
  const mod: GraftLockModule = { targetDir: spec.targetDir, files: hashes, ciHook: spec.ciHook, from };
  const next: GraftLockFile = {
    schema: GRAFT_SCHEMA, updatedAt: new Date().toISOString().slice(0, 10), modules: { ...readGraftLock(absRepo).modules, [spec.id]: mod },
  };
  writeFileSync(join(absRepo, GRAFT_LOCK), `${JSON.stringify(next, null, 2)}\n`);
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
  const files = graftFiles(spec, fromDisk(upstreamRoot));
  const clash = opts?.force === true ? undefined : graftClash(absRepo, files, readGraftLock(absRepo).modules[spec.id]?.files ?? {});
  if (clash) throw new Error(`Refusing to overwrite ${clash.path}: ${clash.reason}`);
  writeAll(absRepo, files);
  recordGraft(absRepo, spec, files, upstreamAt(upstreamRoot));
  return { moduleId: spec.id, filesWritten: [...files.keys()], ciHook: spec.ciHook, lockPath: GRAFT_LOCK };
}

export interface GraftConflict { readonly moduleId: string; readonly path: string; readonly reason: string }
export interface GraftUpgrade {
  readonly upgraded: readonly string[];
  readonly unchanged: readonly string[];
  /** Files edited in the client: the edit is still there, on top of whatever changed upstream. */
  readonly kept: readonly string[];
  readonly conflicts: readonly GraftConflict[];
}

/**
 * Upgrade ONLY the modules already recorded in `.upstream-graft.json`. A client's edit is merged with upstream's change; where
 * both changed the same lines the module is left alone, or written with both versions marked when `markers` is set (for a
 * pull request, where a person settles it). `force` drops the client's edits.
 */
export function upgradeGraftModules(targetRepo: string, upstreamRoot = ROOT, opts?: { readonly force?: boolean; readonly markers?: boolean }): GraftUpgrade {
  const absRepo = resolve(targetRepo);
  const lock = readGraftLock(absRepo);
  const ids = Object.keys(lock.modules).toSorted();
  if (ids.length === 0) throw new Error(`No grafted modules found in ${GRAFT_LOCK}; run adopt --add first.`);
  // The lock is the client's file, and an upgrade deletes what upstream dropped: a path in it may only name the module's own files.
  for (const id of ids) {
    const { targetDir } = specOf(id);
    const stray = Object.keys(lock.modules[id]?.files ?? {}).find((path) => !safeRepoPath(path) || !path.startsWith(`${targetDir}/`));
    if (stray !== undefined) throw new Error(`${GRAFT_LOCK} names ${stray}, which is outside ${targetDir}`);
  }
  const to = upstreamAt(upstreamRoot);
  const upgraded: string[] = [], unchanged: string[] = [], kept: string[] = [], conflicts: GraftConflict[] = [];
  for (const id of ids) {
    const spec = specOf(id), files = graftFiles(spec, fromDisk(upstreamRoot)), locked = lock.modules[id] ?? { targetDir: '', files: {}, ciHook: '' };
    const write = new Map<string, string>(), mine: string[] = [], clash: GraftConflict[] = [];
    let marked = 0;
    const conflict = (path: string, reason: string): void => { clash.push({ moduleId: id, path, reason }); };
    for (const [path, body] of files) {
      const abs = join(absRepo, path), was = locked.files[path];
      const have = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
      if (opts?.force === true || have === body || (have === undefined ? was === undefined : sha256(have) === was)) { write.set(path, body); continue; }
      if (have === undefined) { conflict(path, 'missing on disk'); continue; }
      if (was === undefined) { conflict(path, 'already there and not from a graft; pass force'); continue; }
      const base = originalOf(spec, path, body, locked, upstreamRoot);
      if (base === undefined) { conflict(path, 'modified locally, and what it was copied from cannot be found; pass force'); continue; }
      const labels = ['yours', `upstream ${locked.from?.version ?? ''}`, `upstream ${to.version}`] as const;
      const merged = body === base ? { body: have, clean: true } : merge3(have, base, body, labels);
      if (merged.clean) mine.push(path);
      else { marked += 1; conflict(path, `edited here and changed in ${to.version} at the same place`); }
      write.set(path, merged.body);
    }
    const gone = Object.keys(locked.files).filter((path) => !files.has(path) && existsSync(join(absRepo, path)));
    for (const path of opts?.force === true ? [] : gone) {
      if (sha256(readFileSync(join(absRepo, path))) !== locked.files[path]) conflict(path, 'removed upstream but edited here');
    }
    conflicts.push(...clash);
    if (clash.length > (opts?.markers === true ? marked : 0)) continue;
    kept.push(...mine);
    const same = Object.keys(locked.files).length === files.size && [...files].every(([path, body]) => sha256(body) === locked.files[path]);
    if (same && opts?.force !== true) { unchanged.push(id); continue; }
    writeAll(absRepo, write);
    for (const path of gone) rmSync(join(absRepo, path));
    recordGraft(absRepo, spec, files, to);
    (same ? unchanged : upgraded).push(id);
  }
  return { upgraded, unchanged, kept, conflicts };
}

/** Merge a client's edits to its copies back into the upstream sources, ready to be checked and sent like any other change. */
export function offerGraftEdits(targetRepo: string, upstreamRoot = ROOT): { offered: readonly string[]; conflicts: readonly GraftConflict[] } {
  const absRepo = resolve(targetRepo);
  const offered: string[] = [], conflicts: GraftConflict[] = [];
  for (const [id, locked] of Object.entries(readGraftLock(absRepo).modules)) {
    const spec = specOf(id);
    for (const src of sourcesOf(spec)) {
      const path = targetOf(spec, src), abs = join(absRepo, path);
      const have = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
      if (have === undefined || locked.files[path] === undefined || sha256(have) === locked.files[path]) continue;
      const today = readFileSync(join(upstreamRoot, src), 'utf8');
      const base = originalOf(spec, path, brandNeutralBody(today), locked, upstreamRoot);
      const merged = base === undefined ? undefined : merge3(today, base, have, ['upstream', `upstream ${locked.from?.version ?? ''}`, 'client']);
      if (merged?.clean !== true) {
        conflicts.push({ moduleId: id, path, reason: merged ? `clashes with what ${src} says now` : 'what it was copied from cannot be found' });
        continue;
      }
      writeFileSync(join(upstreamRoot, src), merged.body);
      offered.push(src);
    }
  }
  return { offered, conflicts };
}
