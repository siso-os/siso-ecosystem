// SISO Block Manifest (`siso.block-manifest/1`) — one zero-dep, fail-closed shape for a block, its graph walls and the store-block adapter.
import { isRecord } from '../../../packages/contract/contract.api.ts';
import type { BlockTier, StoreBlock, StoreFinding } from './store.ts';

export type BlockLayer = 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'L5';
export type BlockProvenance = 'public-clean' | 'client-derived' | 'internal-ops';
export type BlockDbMode = 'none' | 'pg' | 'sqlite' | 'both';
export interface BlockManifest {
  readonly schema: 'siso.block-manifest/1';
  readonly id: string;
  readonly version: string;
  readonly layer: BlockLayer;
  readonly tier: BlockTier;
  readonly provenance: BlockProvenance;
  readonly db: { readonly mode: BlockDbMode; readonly pgMigrations?: string; readonly sqliteMigrations?: string };
  readonly slots: { readonly requires: readonly string[]; readonly provides: readonly string[] };
  readonly edg: { readonly entities: readonly string[]; readonly emits: readonly string[]; readonly consumes: readonly string[] };
  readonly capabilities: Readonly<Record<string, string>>;
  readonly money: { readonly touchesMoney: boolean; readonly unit: 'integer-minor'; readonly floatsAllowed: false };
  readonly agentTools: { readonly mcp: readonly string[]; readonly defaultLeash: 'alone' | 'asks' | 'never'; readonly neverApproveSelf?: boolean };
  readonly upstreamOss?: null | {
    readonly repo: string;
    readonly license: string;
    readonly licenseVerdict: 'permissive' | 'copyleft-service';
    readonly runAs?: 'container-image-digest' | 'static-binary' | 'managed-by-client';
  };
  readonly tests: { readonly contract?: string; readonly pg?: string; readonly sqlite?: string };
  readonly replaces: readonly string[];
}

const LAYERS: readonly string[] = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5'];
const TIERS: ReadonlySet<string> = new Set(['native', 'adapter', 'strangle']);
const PROVENANCES: ReadonlySet<string> = new Set(['public-clean', 'client-derived', 'internal-ops']);
const LEASHES: ReadonlySet<string> = new Set(['alone', 'asks', 'never']);
const VERDICTS: ReadonlySet<string> = new Set(['permissive', 'copyleft-service']);
const RUN_AS: ReadonlySet<string> = new Set(['container-image-digest', 'static-binary', 'managed-by-client']);
const DB_PATHS: Readonly<Record<string, readonly string[]>> = {
  none: [], pg: ['pgMigrations'], sqlite: ['sqliteMigrations'], both: ['pgMigrations', 'sqliteMigrations'],
};
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CAPABILITY_RE = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;
const STRONG_COPYLEFT_RE = /^(?:AGPL|GPL|SSPL)/i;
const TOP_KEYS = [
  'schema', 'id', 'version', 'layer', 'tier', 'provenance', 'db', 'slots', 'edg', 'capabilities', 'money', 'agentTools',
  'upstreamOss', 'tests', 'replaces',
];

type Obj = Record<string, unknown>;
type Report = (code: string, message: string) => void;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function checkKeys(obj: Obj, allowed: readonly string[], where: string, report: Report): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) report('UNKNOWN_FIELD', `Unknown field "${where}${key}".`);
  }
}

function section(raw: Obj, name: string, allowed: readonly string[], report: Report): Obj | null {
  const value = raw[name];
  if (!isRecord(value)) {
    report(`MISSING_${name.toUpperCase()}`, `"${name}" must be an object.`);
    return null;
  }
  checkKeys(value, allowed, `${name}.`, report);
  return value;
}

function checkList(value: unknown, where: string, report: Report): void {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
    report('BAD_LIST', `"${where}" must be an array of non-empty strings.`);
  }
}

const isRepoPath = (v: unknown): boolean => typeof v === 'string' && v !== '' && !/^(?:\/|~|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)/.test(v);

function checkIdentity(raw: Obj, report: Report): void {
  if (raw['schema'] !== 'siso.block-manifest/1') report('BAD_SCHEMA', 'Expected schema "siso.block-manifest/1".');
  if (!ID_RE.test(str(raw['id']))) report('BAD_ID', 'id must be lower-case kebab-case.');
  if (!SEMVER_RE.test(str(raw['version']))) report('BAD_VERSION', `version "${str(raw['version'])}" is not semver.`);
  if (!LAYERS.includes(str(raw['layer']))) report('BAD_LAYER', `Invalid layer "${str(raw['layer'])}".`);
  if (!TIERS.has(str(raw['tier']))) report('BAD_TIER', `Invalid tier "${str(raw['tier'])}".`);
  if (!PROVENANCES.has(str(raw['provenance']))) report('BAD_PROVENANCE', `Invalid provenance "${str(raw['provenance'])}".`);
}

function checkDb(raw: Obj, report: Report): void {
  const db = section(raw, 'db', ['mode', 'pgMigrations', 'sqliteMigrations'], report);
  if (!db) return;
  const mode = str(db['mode']);
  if (!Object.hasOwn(DB_PATHS, mode)) return report('BAD_DB_MODE', `Invalid db.mode "${mode}".`);
  const wanted = DB_PATHS[mode] ?? [];
  for (const key of ['pgMigrations', 'sqliteMigrations']) {
    const declared = db[key] !== undefined;
    if (declared !== wanted.includes(key)) report('DB_MODE_MISMATCH', `db.mode "${mode}" ${declared ? 'does not allow' : 'requires'} db.${key}.`);
    if (declared && !isRepoPath(db[key])) report('BAD_PATH', `db.${key} must be a repo-relative path.`);
  }
}

function checkSurface(raw: Obj, report: Report): void {
  const slots = section(raw, 'slots', ['requires', 'provides'], report);
  if (slots) for (const key of ['requires', 'provides']) checkList(slots[key], `slots.${key}`, report);
  const edg = section(raw, 'edg', ['entities', 'emits', 'consumes'], report);
  if (edg) for (const key of ['entities', 'emits', 'consumes']) checkList(edg[key], `edg.${key}`, report);
  checkList(raw['replaces'], 'replaces', report);
  const caps = raw['capabilities'];
  if (!isRecord(caps)) return report('MISSING_CAPABILITIES', '"capabilities" must be an object of name to description.');
  for (const [name, about] of Object.entries(caps)) {
    if (!CAPABILITY_RE.test(name)) report('BAD_CAPABILITY', `Invalid capability name "${name}".`);
    if (str(about) === '') report('BAD_CAPABILITY', `Capability "${name}" needs a description.`);
  }
}

function checkMoneyAndTools(raw: Obj, report: Report): void {
  const money = section(raw, 'money', ['touchesMoney', 'unit', 'floatsAllowed'], report);
  if (money) {
    if (typeof money['touchesMoney'] !== 'boolean') report('BAD_MONEY', 'money.touchesMoney must be a boolean.');
    if (money['unit'] !== 'integer-minor') report('BAD_MONEY', 'money.unit must be "integer-minor".');
    if (money['floatsAllowed'] !== false) report('FLOAT_MONEY_BANNED', 'money.floatsAllowed must be false.');
  }
  const tools = section(raw, 'agentTools', ['mcp', 'defaultLeash', 'neverApproveSelf'], report);
  if (!tools) return;
  checkList(tools['mcp'], 'agentTools.mcp', report);
  if (!LEASHES.has(str(tools['defaultLeash']))) report('BAD_LEASH', `Invalid defaultLeash "${str(tools['defaultLeash'])}".`);
  const self = tools['neverApproveSelf'];
  if (self !== undefined && typeof self !== 'boolean') report('BAD_LEASH', 'agentTools.neverApproveSelf must be a boolean.');
  if (raw['id'] === 'approvals' && self !== true) report('SELF_APPROVAL_ALLOWED', 'The approvals block must set neverApproveSelf: true.');
}

function checkUpstream(raw: Obj, report: Report): void {
  const up = raw['upstreamOss'];
  if (up === null || up === undefined) {
    if (raw['tier'] === 'adapter') report('ADAPTER_MISSING_OSS', 'Adapter blocks must declare upstreamOss.');
    return;
  }
  if (raw['tier'] === 'native') report('NATIVE_WITH_OSS', 'Native blocks must not declare upstreamOss.');
  if (!isRecord(up)) return report('BAD_UPSTREAM', 'upstreamOss must be an object or null.');
  checkKeys(up, ['repo', 'license', 'licenseVerdict', 'runAs'], 'upstreamOss.', report);
  if (!str(up['repo']) || !str(up['license'])) report('BAD_UPSTREAM', 'upstreamOss needs repo and license.');
  const verdict = str(up['licenseVerdict']);
  const runAs = up['runAs'];
  if (!VERDICTS.has(verdict)) report('LICENSE_REJECTED', `Upstream license verdict "${verdict}" is refused.`);
  if (verdict === 'permissive' && STRONG_COPYLEFT_RE.test(str(up['license']))) {
    report('COPYLEFT_MISLABELLED', `License "${str(up['license'])}" is copyleft, not permissive.`);
  }
  if (runAs !== undefined && !RUN_AS.has(str(runAs))) report('BAD_RUN_AS', `Invalid runAs "${str(runAs)}".`);
  if (verdict === 'copyleft-service' && !RUN_AS.has(str(runAs))) {
    report('COPYLEFT_NOT_ISOLATED', 'copyleft-service must run unmodified via container-image-digest/static-binary/managed-by-client.');
  }
}

export function validateBlockManifest(raw: unknown): readonly StoreFinding[] {
  if (!isRecord(raw)) return [{ blockId: '<unknown>', code: 'INVALID_MANIFEST', message: 'Manifest must be a JSON object.' }];
  const blockId = str(raw['id']) || '<missing-id>';
  const out: StoreFinding[] = [];
  const report: Report = (code, message) => { out.push({ blockId, code, message }); };
  checkKeys(raw, TOP_KEYS, '', report);
  checkIdentity(raw, report);
  checkDb(raw, report);
  checkSurface(raw, report);
  checkMoneyAndTools(raw, report);
  checkUpstream(raw, report);
  const tests = section(raw, 'tests', ['contract', 'pg', 'sqlite'], report);
  if (tests) {
    for (const [key, path] of Object.entries(tests)) if (!isRepoPath(path)) report('BAD_PATH', `tests.${key} must be a repo-relative path.`);
  }
  return out;
}

function findCycles(edges: ReadonlyMap<string, ReadonlySet<string>>): readonly (readonly string[])[] {
  const done = new Set<string>();
  const path: string[] = [];
  const cycles: string[][] = [];
  const visit = (id: string): void => {
    const at = path.indexOf(id);
    if (at >= 0) { cycles.push([...path.slice(at), id]); return; }
    if (done.has(id)) return;
    path.push(id);
    for (const next of edges.get(id) ?? []) visit(next);
    path.pop();
    done.add(id);
  };
  for (const id of edges.keys()) visit(id);
  return cycles;
}

function slotProviders(blocks: readonly BlockManifest[], out: StoreFinding[]): ReadonlyMap<string, BlockManifest> {
  const providers = new Map<string, BlockManifest>();
  for (const block of blocks) {
    for (const slot of block.slots.provides) {
      const first = providers.get(slot);
      if (!first) providers.set(slot, block);
      else out.push({ blockId: block.id, code: 'DUPLICATE_SLOT_PROVIDER', message: `Slot "${slot}" is already provided by "${first.id}".` });
    }
  }
  return providers;
}

/**
 * Walls across a set of manifests. A required slot must come from a strictly lower layer (or from an L0 contract), and the
 * dependency graph must be acyclic. The audience is "public" unless the caller says "private".
 */
export function validateManifestGraph(
  manifests: readonly BlockManifest[],
  opts: { readonly audience?: 'public' | 'private' } = {},
): readonly StoreFinding[] {
  const out: StoreFinding[] = [];
  const blocks: BlockManifest[] = [];
  const seen = new Set<string>();
  for (const manifest of manifests) {
    const findings = validateBlockManifest(manifest);
    out.push(...findings);
    if (findings.length > 0) continue;
    if (seen.has(manifest.id)) out.push({ blockId: manifest.id, code: 'DUPLICATE_BLOCK_ID', message: `Duplicate block id "${manifest.id}".` });
    else blocks.push(manifest);
    seen.add(manifest.id);
    if (opts.audience !== 'private' && manifest.provenance !== 'public-clean') {
      out.push({ blockId: manifest.id, code: 'PRIVATE_IN_PUBLIC', message: `Provenance "${manifest.provenance}" cannot ship to a public audience.` });
    }
  }
  const providers = slotProviders(blocks, out);
  const edges = new Map<string, Set<string>>();
  for (const block of blocks) {
    const deps = new Set<string>();
    edges.set(block.id, deps);
    for (const slot of block.slots.requires) {
      const provider = providers.get(slot);
      if (!provider) {
        out.push({ blockId: block.id, code: 'UNPROVIDED_SLOT', message: `No block provides required slot "${slot}".` });
        continue;
      }
      deps.add(provider.id);
      if (provider.layer !== 'L0' && LAYERS.indexOf(provider.layer) >= LAYERS.indexOf(block.layer)) {
        const message = `${block.layer} may not require "${slot}" from ${provider.layer} block "${provider.id}".`;
        out.push({ blockId: block.id, code: 'LAYER_VIOLATION', message });
      }
    }
  }
  for (const cycle of findCycles(edges)) {
    out.push({ blockId: cycle[0] ?? '<unknown>', code: 'DEPENDENCY_CYCLE', message: `Dependency cycle: ${cycle.join(' -> ')}.` });
  }
  return out;
}

const FOUNDATION_BLOCKS = new Set(['ledger', 'capability-rbac', 'outbox-events']);
function defaultLayer(block: StoreBlock): BlockLayer {
  if (FOUNDATION_BLOCKS.has(block.id)) return 'L1';
  return block.tier === 'native' ? 'L2' : 'L3';
}

/**
 * Store block to manifest. Slots are the block's capabilities (events stay in `edg`, where two blocks may listen to each other);
 * a money-touching block also requires the ledger. The catalog declares no database, MCP tools or tests, so those start empty.
 * Money and licence values pass through unchanged, so a bad block stays bad.
 */
export function fromStoreBlock(block: StoreBlock, overrides: Partial<BlockManifest> = {}): BlockManifest {
  const up = block.upstreamOss;
  return {
    schema: 'siso.block-manifest/1',
    id: block.id,
    version: block.version,
    layer: defaultLayer(block),
    tier: block.tier,
    provenance: 'public-clean',
    db: { mode: 'none' },
    slots: {
      requires: block.moneyContract.touchesMoney && block.id !== 'ledger' ? ['ledger.post'] : [],
      provides: [...block.capabilities],
    },
    edg: {
      entities: [...block.edgBindings.entities],
      emits: [...block.edgBindings.emits],
      consumes: [...block.edgBindings.consumes],
    },
    capabilities: Object.fromEntries(block.capabilities.map((name) => [name, `${block.name}: ${name.split('.').slice(1).join(' ')}`])),
    money: {
      touchesMoney: block.moneyContract.touchesMoney,
      unit: block.moneyContract.unit as 'integer-minor',
      floatsAllowed: block.moneyContract.floatsAllowed as false,
    },
    agentTools: { mcp: [], defaultLeash: 'asks', ...(block.id === 'approvals' ? { neverApproveSelf: true } : {}) },
    upstreamOss: up ? { ...(up as NonNullable<BlockManifest['upstreamOss']>) } : null,
    tests: {},
    replaces: [],
    ...overrides,
  };
}
