// Engine config: every vocabulary a gate uses (slices, role names, money words, migration folders and numbering,
// claims, secrets) comes from here. Unknown keys and wrong types are refused: a typo must never switch a gate off.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonFile } from '../contract/contract.api.ts';

export interface MigrationDir {
  readonly dir: string;
  readonly numbering: 'sequence' | 'timestamp';
  /** Duplicate numbers that shipped and are kept as history. */
  readonly pinnedDuplicates: readonly string[];
  readonly allowGaps: boolean;
  /** The runner sets lock_timeout and statement_timeout itself, so a file need not. */
  readonly runnerSetsTimeouts: boolean;
}

export interface EngineConfig {
  readonly exclude: readonly string[];
  /** v2: LIVE hosts (none built in); the hooks and the live/host-literal rule read them. */
  readonly liveHosts: readonly string[];
  /** v2: trunk branches the worktree guard protects, beyond main/master/trunk/develop/production/release. */
  readonly trunks: readonly string[];
  /** T4-REALITY + wire-reachability: declared production binary entrypoints (repo-relative). */
  readonly prodEntrypoints: readonly string[];
  /** v2: shrink-only budget of siso-exempt comments. */
  readonly exemptions: { readonly max: number };
  readonly testPattern: string;
  readonly bundleBytes: number;
  readonly maxTextBytes: number;
  readonly workers: number | null;
  /** Opt-in to the industry-gold binaries (sql, ci, api, ui, formal): opaque here, validated by packages/kit/gold-gate.ts. */
  readonly gold: Readonly<Record<string, unknown>> | null;
  readonly frozen: { readonly globs: readonly string[]; readonly lockLists: readonly string[] };
  readonly layout: {
    readonly slices: readonly string[];
    readonly manifests: readonly string[];
    readonly doors: readonly string[];
    readonly processRoots: readonly string[];
    readonly sharedRoots: readonly string[];
    readonly pureGlobs: readonly string[];
    readonly pureAllowImports: readonly string[];
    /** Kept for config compatibility; the slice budget now counts `sliceBudgetCodeLoc` (see slice-layout.ts). */
    readonly sliceBudgetBytes: number;
    /** Advisory: comment-stripped, non-blank logical lines of non-test source per slice. */
    readonly sliceBudgetCodeLoc: number;
    readonly testsMayReachInternals: boolean;
  };
  readonly money: { readonly words: readonly string[]; readonly notAmountWords: readonly string[]; readonly exemptMarker: string; readonly allow: readonly string[] };
  readonly roles: {
    readonly identifierWords: readonly string[];
    readonly names: readonly string[];
    readonly calls: readonly string[];
    readonly exemptMarker: string;
    readonly allow: readonly string[];
  };
  readonly migrations: {
    readonly discover: boolean;
    readonly dirs: readonly MigrationDir[];
    readonly allowMarker: string;
    readonly contractMarker: string;
    readonly reasonMin: number;
    /** A JSON ledger of shipped migrations: `{ "<file>": { "sha256": "<hex>", "hits": ["<rule>@<line>"] } }`. A file whose
     *  bytes still hash to its entry keeps exactly its recorded hits; a new hit, or an edited shipped file, is red. */
    readonly frozenLedger: string | null;
  };
  readonly claims: { readonly file: string | null; readonly skip: readonly string[] };
  readonly docLinks: { readonly tracked: boolean; readonly skip: readonly string[] };
  readonly secrets: {
    readonly allowMarker: string;
    readonly realCreators: { readonly listFile: string; readonly salt: string } | null;
    /** Look for real creators in every file, not only tests and fixtures. */
    readonly allFiles: boolean;
  };
  readonly audit: {
    readonly sleepMinMs: number;
    readonly fakeClockMarkers: readonly string[];
    readonly doctrineFiles: readonly string[];
    readonly reviewMaxDays: number;
    readonly factoryGlobs: readonly string[];
    readonly productGlobs: readonly string[];
    readonly factoryRatioFail: number;
  };
}

export const DEFAULTS: EngineConfig = {
  exclude: ['**/.wrangler/**', '**/.next/**', '**/coverage/**'],
  liveHosts: [],
  trunks: [],
  prodEntrypoints: [],
  exemptions: { max: 0 },
  testPattern: String.raw`(?:^|/)(?:test|tests|__tests__|fixtures?|e2e|testdata)/|\.(?:test|spec|test-util)\.[a-z]+$|(?:^|/)test-util\.[a-z]+$|(?:^|/)test_[^/]+\.py$|fixture[^/]*$`,
  bundleBytes: 400_000,
  maxTextBytes: 1_000_000,
  workers: null,
  gold: null,
  frozen: { globs: [], lockLists: [] },
  layout: {
    slices: ['apps/*', 'packages/*', 'services/*', 'libs/*', 'tools/*', 'src/*'],
    manifests: ['slice.json', 'module.json'],
    doors: ['index.*', '*.api.*'],
    processRoots: ['apps/*'],
    sharedRoots: ['packages/*'],
    pureGlobs: ['**/core/**', '**/plan.ts', '**/*-core.ts', '**/*.core.ts'],
    pureAllowImports: [],
    sliceBudgetBytes: 240_000,
    sliceBudgetCodeLoc: 12_000,
    testsMayReachInternals: true,
  },
  money: {
    words: ['amount', 'amounts', 'cents', 'price', 'prices', 'payout', 'payouts', 'fee', 'fees', 'balance', 'tip', 'tips',
      'earning', 'earnings', 'revenue', 'usd', 'eur', 'gbp', 'gross', 'net', 'paid', 'cost', 'costs', 'salary', 'wage', 'wages',
      'refund', 'refunds', 'deposit', 'money'],
    notAmountWords: ['percent', 'pct', 'rate', 'ratio', 'per', 'share', 'multiplier', 'bps'],
    exemptMarker: 'float-money:',
    allow: [],
  },
  roles: {
    identifierWords: ['role', 'roles'],
    names: ['admin', 'owner', 'manager', 'staff', 'superuser', 'root'],
    calls: ['hasRole', 'hasAnyRole', 'requireRole', 'requireRoles', 'checkRole', 'assertRole'],
    exemptMarker: 'capability-ok:',
    allow: [],
  },
  migrations: { discover: true, dirs: [], allowMarker: 'sql-lint:', contractMarker: 'contract:', reasonMin: 12, frozenLedger: null },
  claims: { file: null, skip: [] },
  docLinks: { tracked: true, skip: [] },
  secrets: { allowMarker: 'secret-scan-ok:', realCreators: null, allFiles: false },
  audit: {
    sleepMinMs: 250,
    fakeClockMarkers: ['mock.timers.enable', 'useFakeTimers', 'FakeTimers.install', 'installFakeClock'],
    doctrineFiles: ['rules.json'],
    reviewMaxDays: 90,
    factoryGlobs: ['ops/**', '.github/**', '**/scripts/**', '**/bin/**', 'tools/**'],
    productGlobs: [],
    factoryRatioFail: 0.5,
  },
};

export class ConfigError extends Error {}

const kind = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
// Keys whose default is null but which take a value.
const NULLABLE: Record<string, string> = { workers: 'number', gold: 'object', file: 'string', realCreators: 'object', frozenLedger: 'string' };

function merge(base: unknown, user: unknown, where: string): unknown {
  if (kind(user) !== 'object' || kind(base) !== 'object') throw new ConfigError(`${where}: must be an object`);
  const b = base as Record<string, unknown>;
  const out: Record<string, unknown> = { ...b };
  for (const [key, value] of Object.entries(user as Record<string, unknown>)) {
    if (key.startsWith('$') || key === '_about') continue;
    if (!(key in b)) throw new ConfigError(`${where}: unknown key "${key}" (known: ${Object.keys(b).join(', ')})`);
    const want = kind(b[key]);
    const got = kind(value);
    if (want === 'null') {
      if (got !== 'null' && got !== NULLABLE[key]) throw new ConfigError(`${where}.${key}: must be ${NULLABLE[key] ?? 'null'} or null, got ${got}`);
      out[key] = value;
    } else if (want !== got) {
      throw new ConfigError(`${where}.${key}: must be ${want}, got ${got}`);
    } else if (want === 'object') {
      out[key] = merge(b[key], value, `${where}.${key}`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const MIGRATION_DIR_KEYS = new Set(['dir', 'numbering', 'pinnedDuplicates', 'allowGaps', 'runnerSetsTimeouts']);

function migrationDir(raw: unknown, i: number): MigrationDir {
  if (kind(raw) !== 'object') throw new ConfigError(`migrations.dirs[${i}]: must be an object`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!MIGRATION_DIR_KEYS.has(k)) throw new ConfigError(`migrations.dirs[${i}]: unknown key "${k}"`);
  if (typeof r['dir'] !== 'string') throw new ConfigError(`migrations.dirs[${i}].dir: must be string`);
  const numbering = r['numbering'] ?? 'sequence';
  if (numbering !== 'sequence' && numbering !== 'timestamp') throw new ConfigError(`migrations.dirs[${i}].numbering: "sequence" or "timestamp"`);
  const pinned = r['pinnedDuplicates'] ?? [];
  if (!Array.isArray(pinned) || !pinned.every((p) => typeof p === 'string')) throw new ConfigError(`migrations.dirs[${i}].pinnedDuplicates: string array`);
  return {
    dir: r['dir'].replace(/\/$/, ''),
    numbering,
    pinnedDuplicates: pinned,
    allowGaps: r['allowGaps'] === true,
    runnerSetsTimeouts: r['runnerSetsTimeouts'] === true,
  };
}

export function parseConfig(user: unknown, where = 'config'): EngineConfig {
  const u = { ...(user as Record<string, unknown>) };
  const migrations = kind(u['migrations']) === 'object' ? { ...(u['migrations'] as Record<string, unknown>) } : null;
  const dirs = migrations?.['dirs'];
  if (migrations) delete migrations['dirs'];
  if (migrations) u['migrations'] = migrations;
  const merged = merge(DEFAULTS, u, where) as EngineConfig;
  if (dirs === undefined) return merged;
  if (!Array.isArray(dirs)) throw new ConfigError(`${where}.migrations.dirs: must be array`);
  return { ...merged, migrations: { ...merged.migrations, dirs: dirs.map(migrationDir) } };
}

export function loadConfig(path: string | null): EngineConfig {
  if (!path) return DEFAULTS;
  let raw: unknown;
  try {
    raw = readJsonFile(path);
  } catch (e) {
    throw new ConfigError(`cannot read config ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseConfig(raw, path);
}

// ---- gates.local.json: the repo's own vocabulary, merged on top of the kit-owned gates.config.json ------------------
// A stamped repo cannot edit gates.config.json (kit.lock hashes it), so its slices, process roots, money and role
// words, LIVE hosts, frozen lists and migration folders go in gates.local.json. The merge may only ADD or TIGHTEN:
//   arrays           union (local entries appended), except the escape hatches below
//   numbers          only in the strict direction (a lower byte budget, a lower sleep floor, a higher reason minimum ...)
//   booleans         only to the strict value;  null (realCreators, gold, claims.file, workers, migrations.frozenLedger) may be set when the base is null
//   strings          never (markers and patterns stay the kit's)
// Refused outright, because each one turns a check off: exclude, claims.skip, docLinks.skip, layout.pureAllowImports,
// money.notAmountWords, audit.fakeClockMarkers. A refused key is a ConfigError (exit 2): the gate never runs weaker.
const LOCAL_CONFIG = 'gates.local.json';
const WEAKENING = new Set(['exclude', 'claims.skip', 'docLinks.skip', 'layout.pureAllowImports', 'money.notAmountWords', 'audit.fakeClockMarkers']);
/** Numbers where a SMALLER value is stricter; every other number is stricter when larger. */
const LOWER_IS_STRICTER = new Set(['bundleBytes', 'maxTextBytes', 'layout.sliceBudgetBytes', 'layout.sliceBudgetCodeLoc',
  'audit.sleepMinMs', 'audit.reviewMaxDays', 'audit.factoryRatioFail', 'exemptions.max']);
/** Booleans and the value that is strict. */
const STRICT_BOOL: Readonly<Record<string, boolean>> = { 'layout.testsMayReachInternals': false, 'migrations.discover': true, 'docLinks.tracked': true, 'secrets.allFiles': true };

function mergeLocal(base: unknown, local: unknown, where = LOCAL_CONFIG, path = ''): unknown {
  if (kind(local) !== 'object') throw new ConfigError(`${where}${path ? `.${path}` : ''}: must be an object`);
  const b = kind(base) === 'object' ? (base as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...b };
  for (const [key, value] of Object.entries(local as Record<string, unknown>)) {
    if (key.startsWith('$') || key === '_about') continue;
    const at = path ? `${path}.${key}` : key;
    if (WEAKENING.has(at)) throw new ConfigError(`${where}: "${at}" would turn a check off; it stays kit-owned (edit it through the kit, not ${LOCAL_CONFIG})`);
    const have = b[key] ?? lookup(DEFAULTS, at);
    const got = kind(value);
    if (got === 'object' && at !== 'secrets.realCreators' && at !== 'gold') out[key] = mergeLocal(have, value, where, at);
    else if (got === 'array') {
      if (have !== undefined && kind(have) !== 'array') throw new ConfigError(`${where}.${at}: must be ${kind(have)}`);
      const prev = (have ?? []) as unknown[];
      const seen = new Set(prev.map((x) => JSON.stringify(x)));
      out[key] = [...prev, ...(value as unknown[]).filter((x) => !seen.has(JSON.stringify(x)))];
    } else if (got === 'number') {
      const n = value as number;
      if (typeof have === 'number' && (LOWER_IS_STRICTER.has(at) ? n > have : n < have)) throw new ConfigError(`${where}.${at}: ${n} is weaker than the kit's ${have}`);
      out[key] = n;
    } else if (got === 'boolean') {
      const strict = STRICT_BOOL[at];
      if (strict === undefined || (value !== strict && have !== value)) throw new ConfigError(`${where}.${at}: a boolean may only move to its strict value`);
      out[key] = value;
    } else if (have === null || have === undefined) out[key] = value;
    else if (JSON.stringify(have) !== JSON.stringify(value)) throw new ConfigError(`${where}.${at}: a ${got} set by the kit cannot be changed locally`);
  }
  return out;
}

function lookup(o: unknown, dotted: string): unknown {
  let cur: unknown = o;
  for (const k of dotted.split('.')) cur = kind(cur) === 'object' ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
}

/** The repo's raw config: gates.config.json (or {}), with gates.local.json merged on top when present. */
export function readRepoConfigRaw(repo: string, configPath: string | null = join(repo, 'gates.config.json')): Record<string, unknown> {
  const read = (p: string): unknown => {
    try { return readJsonFile(p); } catch (e) { throw new ConfigError(`cannot read config ${p}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  const base = configPath !== null && existsSync(configPath) ? read(configPath) : {};
  const localPath = join(repo, LOCAL_CONFIG);
  const merged = existsSync(localPath) ? mergeLocal(base, read(localPath)) : base;
  return kind(merged) === 'object' ? (merged as Record<string, unknown>) : {};
}

/** The engine config for a repo: kit config + local vocabulary, parsed and validated (unknown keys refused). */
export function loadRepoConfig(repo: string, configPath: string | null = join(repo, 'gates.config.json')): EngineConfig {
  return parseConfig(readRepoConfigRaw(repo, configPath), existsSync(join(repo, LOCAL_CONFIG)) ? `${configPath ?? 'defaults'} + ${LOCAL_CONFIG}` : configPath ?? 'defaults');
}
