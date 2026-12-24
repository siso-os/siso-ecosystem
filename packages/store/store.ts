// SISO Software Store ("SISO Blocks") Engine — zero-dep, fail-closed validator, search, inspect, and modules/2 hirer.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isRecord, parseJson, withPidLock, writeFileWhole } from '../contract/contract.api.ts';
import { resolveCorpusDir } from '../think/index.ts';

export type BlockTier = 'native' | 'adapter' | 'strangle';
export interface StoreBlock {
  readonly schema: 'siso.software-store-block/1';
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly summary: string;
  readonly tier: BlockTier;
  readonly category: string;
  readonly status: string;
  readonly residency: { readonly holdsPersonalData: boolean; readonly placement: string };
  readonly upstreamOss: null | { readonly repo: string; readonly license: string; readonly licenseVerdict: string; readonly runAs?: string };
  readonly edgBindings: { readonly entities: readonly string[]; readonly emits: readonly string[]; readonly consumes: readonly string[] };
  readonly capabilities: readonly string[];
  readonly moneyContract: { readonly touchesMoney: boolean; readonly unit: string; readonly floatsAllowed: boolean; readonly ledgerSync: string };
  readonly exitDrillCompliant: boolean;
  readonly adoptedHousesCount: number;
  readonly evidence: readonly string[];
  readonly roi90?: { readonly rank: number; readonly score: number; readonly why: string };
  readonly storefront?: { readonly visible: boolean; readonly headline: string; readonly outcome: string };
}

export interface StoreCatalog {
  readonly schema: 'siso.software-store-catalog/1';
  readonly blocks: readonly StoreBlock[];
}

export interface StoreFinding {
  readonly blockId: string;
  readonly code: string;
  readonly message: string;
}

export interface HiredModulePin {
  readonly schema: 'siso.modules/2';
  readonly id: string;
  readonly block: string;
  readonly tier: BlockTier;
  readonly mode: 'twin' | 'live';
  readonly placement: string;
  readonly capabilities: readonly string[];
  readonly touchesMoney: boolean;
  readonly exitDrillCompliant: boolean;
}

const HOME_PATH_RE = /\/(?:home|Users)\/[A-Za-z0-9._-]+/;
const ALLOWED_VERDICTS = new Set(['permissive', 'copyleft-service']);
const ALLOWED_RUN_AS = new Set(['container-image-digest', 'static-binary', 'managed-by-client']);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function resolveCatalogPath(repoDir: string, explicitPath?: string): string | null {
  if (explicitPath !== undefined) return existsSync(explicitPath) ? resolve(explicitPath) : null;
  const corpus = resolveCorpusDir(repoDir);
  if (corpus) {
    const p = join(corpus, 'store', 'starter-25-blocks.json');
    if (existsSync(p)) return p;
  }
  return null;
}

export function validateBlock(raw: unknown): readonly StoreFinding[] {
  if (!isRecord(raw)) return [{ blockId: '<unknown>', code: 'INVALID_BLOCK', message: 'Block must be a JSON object.' }];
  const id = str(raw['id']) || '<missing-id>';
  const out: StoreFinding[] = [];
  if (str(raw['schema']) !== 'siso.software-store-block/1') {
    out.push({ blockId: id, code: 'BAD_SCHEMA', message: 'Expected schema "siso.software-store-block/1".' });
  }
  const tier = str(raw['tier']);
  if (tier !== 'native' && tier !== 'adapter' && tier !== 'strangle') {
    out.push({ blockId: id, code: 'BAD_TIER', message: `Invalid tier "${tier}".` });
  }
  const upstream = raw['upstreamOss'];
  if (tier === 'native' && upstream !== null && upstream !== undefined) {
    out.push({ blockId: id, code: 'NATIVE_WITH_OSS', message: 'Native blocks must not declare upstreamOss.' });
  }
  if (tier === 'adapter') {
    if (!isRecord(upstream) || !str(upstream['repo']) || !str(upstream['license'])) {
      out.push({ blockId: id, code: 'ADAPTER_MISSING_OSS', message: 'Adapter blocks must declare upstreamOss repo and license.' });
    } else if (!ALLOWED_VERDICTS.has(str(upstream['licenseVerdict']))) {
      out.push({ blockId: id, code: 'LICENSE_REJECTED', message: `Upstream license verdict "${str(upstream['licenseVerdict'])}" is refused.` });
    } else if (str(upstream['licenseVerdict']) === 'copyleft-service' && !ALLOWED_RUN_AS.has(str(upstream['runAs']))) {
      out.push({
        blockId: id, code: 'COPYLEFT_NOT_ISOLATED',
        message: 'copyleft-service must run unmodified via container-image-digest/static-binary/managed-by-client.',
      });
    }
  }
  if (tier === 'strangle') {
    const houses = typeof raw['adoptedHousesCount'] === 'number' ? raw['adoptedHousesCount'] : 0;
    if (houses < 2) out.push({ blockId: id, code: 'STRANGLE_UNDER_COLLISION', message: `Strangle requires >=2 houses (got ${houses}).` });
  }
  const money = raw['moneyContract'];
  if (!isRecord(money)) {
    out.push({ blockId: id, code: 'MISSING_MONEY_CONTRACT', message: 'Missing moneyContract.' });
  } else {
    if (money['floatsAllowed'] !== false) out.push({ blockId: id, code: 'FLOAT_MONEY_BANNED', message: 'floatsAllowed must be false.' });
    if (money['touchesMoney'] === true && (!str(money['ledgerSync']) || str(money['ledgerSync']) === 'none')) {
      out.push({ blockId: id, code: 'MISSING_LEDGER_SYNC', message: 'Money-touching blocks must declare ledgerSync.' });
    }
  }
  const res = raw['residency'];
  if (!isRecord(res) || typeof res['holdsPersonalData'] !== 'boolean' || !str(res['placement'])) {
    out.push({ blockId: id, code: 'MISSING_RESIDENCY', message: 'Missing residency.holdsPersonalData (boolean) or placement.' });
  } else if (res['holdsPersonalData'] === true && str(res['placement']) !== 'client-box-only') {
    out.push({ blockId: id, code: 'PII_OFF_CLIENT_BOX', message: 'Personal-data blocks must set residency.placement="client-box-only".' });
  }
  const ev = raw['evidence'];
  if (Array.isArray(ev)) {
    for (const p of ev) {
      if (typeof p === 'string' && (p.startsWith('/') || HOME_PATH_RE.test(p))) {
        out.push({ blockId: id, code: 'ABS_EVIDENCE_PATH', message: `Evidence path must be repo-relative: ${p}` });
      }
    }
  }
  return out;
}

function toStoreBlock(raw: unknown): StoreBlock | null {
  if (!isRecord(raw)) return null;
  const tier = str(raw['tier']);
  if (tier !== 'native' && tier !== 'adapter' && tier !== 'strangle') return null;
  const res = isRecord(raw['residency']) ? raw['residency'] : {};
  const edg = isRecord(raw['edgBindings']) ? raw['edgBindings'] : {};
  const mon = isRecord(raw['moneyContract']) ? raw['moneyContract'] : {};
  const up = isRecord(raw['upstreamOss']) ? raw['upstreamOss'] : null;
  const roi = isRecord(raw['roi90']) ? raw['roi90'] : null;
  const sf = isRecord(raw['storefront']) ? raw['storefront'] : null;
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    schema: 'siso.software-store-block/1',
    id: str(raw['id']), version: str(raw['version']), name: str(raw['name']), summary: str(raw['summary']),
    tier, category: str(raw['category']), status: str(raw['status']),
    residency: { holdsPersonalData: res['holdsPersonalData'] === true, placement: str(res['placement']) },
    upstreamOss: up ? {
      repo: str(up['repo']), license: str(up['license']),
      licenseVerdict: str(up['licenseVerdict']), ...(typeof up['runAs'] === 'string' ? { runAs: up['runAs'] } : {}),
    } : null,
    edgBindings: { entities: strs(edg['entities']), emits: strs(edg['emits']), consumes: strs(edg['consumes']) },
    capabilities: strs(raw['capabilities']),
    moneyContract: {
      touchesMoney: mon['touchesMoney'] === true, unit: str(mon['unit']),
      floatsAllowed: mon['floatsAllowed'] === true, ledgerSync: str(mon['ledgerSync']),
    },
    exitDrillCompliant: raw['exitDrillCompliant'] === true,
    adoptedHousesCount: typeof raw['adoptedHousesCount'] === 'number' ? raw['adoptedHousesCount'] : 0,
    evidence: strs(raw['evidence']),
    ...(roi ? { roi90: { rank: Number(roi['rank'] ?? 999), score: Number(roi['score'] ?? 0), why: str(roi['why']) } } : {}),
    ...(sf ? { storefront: { visible: sf['visible'] === true, headline: str(sf['headline']), outcome: str(sf['outcome']) } } : {}),
  };
}

/** Validate raw catalog JSON BEFORE narrowing so misspelled tiers or missing fields can never silently vanish. */
export function validateRawCatalog(rawDoc: unknown): readonly StoreFinding[] {
  if (!isRecord(rawDoc) || !Array.isArray(rawDoc['blocks'])) {
    return [{ blockId: '<catalog>', code: 'INVALID_CATALOG', message: 'Catalog must be an object with a blocks array.' }];
  }
  const seen = new Set<string>();
  const out: StoreFinding[] = [];
  for (const item of rawDoc['blocks']) {
    const id = isRecord(item) ? str(item['id']) : '';
    if (id && seen.has(id)) out.push({ blockId: id, code: 'DUPLICATE_BLOCK_ID', message: `Duplicate block id "${id}".` });
    if (id) seen.add(id);
    out.push(...validateBlock(item));
  }
  return out;
}

export function loadCatalog(catalogPath: string): StoreCatalog {
  const doc = parseJson(readFileSync(catalogPath, 'utf8'));
  const findings = validateRawCatalog(doc);
  if (findings.length > 0) {
    throw new Error(`Invalid software store catalog (${findings.length} finding(s)): ${findings[0]?.blockId} ${findings[0]?.code}: ${findings[0]?.message}`);
  }
  if (!isRecord(doc) || !Array.isArray(doc['blocks'])) throw new Error(`Invalid software store catalog at ${catalogPath}`);
  const blocks: StoreBlock[] = [];
  for (const item of doc['blocks']) {
    const b = toStoreBlock(item);
    if (!b) throw new Error('Unexpected null block after raw validation.');
    blocks.push(b);
  }
  return { schema: 'siso.software-store-catalog/1', blocks };
}

export function validateCatalog(cat: StoreCatalog): readonly StoreFinding[] {
  const seen = new Set<string>();
  const out: StoreFinding[] = [];
  for (const b of cat.blocks) {
    if (seen.has(b.id)) out.push({ blockId: b.id, code: 'DUPLICATE_BLOCK_ID', message: `Duplicate block id "${b.id}".` });
    seen.add(b.id);
    out.push(...validateBlock(b));
  }
  return out;
}

export function searchBlocks(cat: StoreCatalog, query: string, opts: { readonly tier?: BlockTier; readonly limit?: number } = {}): StoreBlock[] {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  const scored: Array<{ block: StoreBlock; score: number }> = [];
  for (const b of cat.blocks) {
    if (opts.tier && b.tier !== opts.tier) continue;
    if (terms.length === 0) { scored.push({ block: b, score: b.roi90?.score ?? 1 }); continue; }
    const title = `${b.id} ${b.name} ${b.category}`.toLowerCase();
    const hay = `${title} ${b.summary} ${b.upstreamOss?.repo ?? ''} ${b.capabilities.join(' ')}`.toLowerCase();
    let score = 0;
    for (const t of terms) { if (title.includes(t)) score += 3; if (hay.includes(t)) score += 1; }
    if (score > 0) scored.push({ block: b, score });
  }
  return scored.toSorted((a, b) => b.score - a.score || (a.block.roi90?.rank ?? 999) - (b.block.roi90?.rank ?? 999))
    .slice(0, opts.limit ?? 10).map((x) => x.block);
}

const HIRE_TRIES = 1_000;
/** Read, add and write as one step: two hires at once both read the old list, and the second write lost the first's module. */
function addToGenome(genomeDir: string, pin: HiredModulePin): void {
  const file = join(genomeDir, 'modules.json');
  withPidLock(`${file}.lock`, HIRE_TRIES, () => {
    const existing = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : { schema: 'siso.modules/2', modules: [] };
    const mods: Record<string, unknown>[] = [];
    if (isRecord(existing) && Array.isArray(existing['modules'])) {
      for (const m of existing['modules']) {
        if (isRecord(m) && m['id'] !== pin.id) mods.push(m);
      }
    }
    mods.push({ ...pin });
    writeFileWhole(file, `${JSON.stringify({ schema: 'siso.modules/2', modules: mods }, null, 2)}\n`);
  });
}

export function hireBlock(cat: StoreCatalog, blockId: string, mode: 'twin' | 'live' = 'twin', genomeDir?: string): HiredModulePin {
  const block = cat.blocks.find((b) => b.id === blockId);
  if (!block) throw new Error(`Unknown SISO Store block "${blockId}".`);
  const findings = validateBlock(block);
  if (findings.length > 0) throw new Error(`Refusing invalid block "${blockId}": ${findings[0]?.message ?? ''}`);
  const pin: HiredModulePin = {
    schema: 'siso.modules/2',
    id: block.id,
    block: `${block.id}@${block.version}`,
    tier: block.tier,
    mode,
    placement: block.residency.placement,
    capabilities: [...block.capabilities],
    touchesMoney: block.moneyContract.touchesMoney,
    exitDrillCompliant: block.exitDrillCompliant,
  };
  if (genomeDir) addToGenome(genomeDir, pin);
  return pin;
}
