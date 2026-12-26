// Enforces ADR-012 artifact boundaries in artifacts.manifest.json: 100% classification of packages/* and packs/*,
// zero shipsToClients on non-shipping buckets, and static import isolation with shrink-only legacy ratchets.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { lexJs } from '../packages/scan/scan.api.ts';

const ROOT = join(import.meta.dirname, '..');
const VALID_BUCKETS = new Set(['parts', 'check', 'ship', 'lab', 'extract-agent-os', 'extract-ui', 'archive']);
const NON_SHIPPING = new Set(['lab', 'extract-agent-os', 'extract-ui', 'archive']);
const CODE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const SKIP_DIRS = new Set(['node_modules', 'fixtures', '.out', '.git', 'scratch']);
const STATIC_IMP = /(?:^|[^\w$.])(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\bfrom\s*)?(['"])([^'"\n]*)\1/g;
const DYNAMIC_IMP = /(?:^|[^\w$.])(?:import|require)\s*\(\s*(['"])([^'"\n]*)\1\s*\)/g;

interface ManifestEntry {
  readonly bucket: string;
  readonly artifact: string;
  readonly shipsToClients: boolean;
  readonly reason: string;
}

interface Manifest {
  readonly schema: string;
  readonly adr: string;
  readonly ratchets: {
    readonly maxLegacyViolations: number;
    readonly legacyPartsViolations: readonly string[];
    readonly maxLegacyShippingViolations: number;
    readonly legacyShippingViolations: readonly string[];
  };
  readonly entries: Readonly<Record<string, ManifestEntry>>;
}

function assertString(v: unknown, label: string): string {
  if (typeof v !== 'string') assert.fail(`${label} must be a string`);
  return v;
}

function assertBoolean(v: unknown, label: string): boolean {
  if (typeof v !== 'boolean') assert.fail(`${label} must be a boolean`);
  return v;
}

function assertNumber(v: unknown, label: string): number {
  if (typeof v !== 'number') assert.fail(`${label} must be a number`);
  return v;
}

function stringList(v: unknown, label: string): readonly string[] {
  if (!Array.isArray(v)) assert.fail(`${label} must be an array`);
  const out: string[] = [];
  for (const item of v) out.push(assertString(item, `${label} item`));
  return out;
}

function readManifest(): Manifest {
  const raw = parseJson(readFileSync(join(ROOT, 'artifacts.manifest.json'), 'utf8'));
  assert.ok(isRecord(raw), 'artifacts.manifest.json must be a JSON object');
  const schema = assertString(raw['schema'], 'schema');
  const adr = assertString(raw['adr'], 'adr');
  assert.equal(schema, 'siso.artifacts-manifest/1');
  const ratchets = raw['ratchets'];
  assert.ok(isRecord(ratchets), 'ratchets must be an object');
  const maxLegacyViolations = assertNumber(ratchets['maxLegacyViolations'], 'maxLegacyViolations');
  const maxLegacyShippingViolations = assertNumber(ratchets['maxLegacyShippingViolations'], 'maxLegacyShippingViolations');
  const legacyPartsViolations = stringList(ratchets['legacyPartsViolations'], 'legacyPartsViolations');
  const legacyShippingViolations = stringList(ratchets['legacyShippingViolations'], 'legacyShippingViolations');
  const rawEntries = raw['entries'];
  assert.ok(isRecord(rawEntries), 'entries must be an object');
  const entries: Record<string, ManifestEntry> = {};
  for (const [key, val] of Object.entries(rawEntries)) {
    assert.ok(isRecord(val), `${key} entry must be an object`);
    entries[key] = {
      bucket: assertString(val['bucket'], `${key}.bucket`),
      artifact: assertString(val['artifact'], `${key}.artifact`),
      shipsToClients: assertBoolean(val['shipsToClients'], `${key}.shipsToClients`),
      reason: assertString(val['reason'], `${key}.reason`),
    };
  }
  return {
    schema,
    adr,
    ratchets: {
      maxLegacyViolations,
      legacyPartsViolations,
      maxLegacyShippingViolations,
      legacyShippingViolations,
    },
    entries,
  };
}

function listComponentDirs(): string[] {
  const out: string[] = [];
  for (const base of ['packages', 'packs']) {
    const dir = join(ROOT, base);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).toSorted()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) out.push(`${base}/${name}`);
    }
  }
  return out.toSorted();
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).toSorted()) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkSourceFiles(full, out);
    else if (CODE_EXT.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

function loadExportTargets(): ReadonlyMap<string, string> {
  const pkg = parseJson(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.ok(isRecord(pkg) && isRecord(pkg['exports']), 'package.json must have exports');
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(pkg['exports'])) {
    if (typeof v !== 'string' || !k.startsWith('./') || k === './package.json') continue;
    const norm = v.replace(/^\.\//, '');
    const segs = norm.split('/');
    if ((segs[0] === 'packages' || segs[0] === 'packs') && segs[1]) {
      map.set(`@siso/ecosystem/${k.slice(2)}`, `${segs[0]}/${segs[1]}`);
    }
  }
  return map;
}

function extractImportSpecifiers(rawSource: string): string[] {
  const { code } = lexJs(rawSource);
  const specs: string[] = [];
  for (const re of [STATIC_IMP, DYNAMIC_IMP]) {
    re.lastIndex = 0;
    for (const m of code.matchAll(re)) {
      const q = m[1] ?? "'";
      const endInMatch = m[0].lastIndexOf(q);
      const startInMatch = m[0].lastIndexOf(q, endInMatch - 1);
      if (startInMatch >= 0 && endInMatch > startInMatch) {
        const spec = rawSource.slice(m.index + startInMatch + 1, m.index + endInMatch);
        if (spec.length > 0) specs.push(spec);
      }
    }
  }
  return specs;
}

function targetComponentOf(spec: string, fromFile: string, exportsMap: ReadonlyMap<string, string>): string | null {
  if (spec.startsWith('@siso/ecosystem/')) {
    const exact = exportsMap.get(spec);
    if (exact !== undefined) return exact;
    const sub = spec.slice('@siso/ecosystem/'.length).split('/')[0];
    return sub ? `packages/${sub}` : null;
  }
  if (!spec.startsWith('.')) return null;
  const rel = relative(ROOT, resolve(dirname(fromFile), spec)).split('\\').join('/');
  const segs = posix.normalize(rel).split('/');
  if ((segs[0] === 'packages' || segs[0] === 'packs') && segs[1]) return `${segs[0]}/${segs[1]}`;
  return null;
}

test('artifacts.manifest.json classifies 100% of packages/* and packs/* with no drift', () => {
  const manifest = readManifest();
  assert.ok(existsSync(join(ROOT, manifest.adr)), `referenced ADR missing: ${manifest.adr}`);
  const onDisk = listComponentDirs();
  const declared = Object.keys(manifest.entries).toSorted();
  const missing = onDisk.filter((d) => !(d in manifest.entries));
  const phantom = declared.filter((d) => !onDisk.includes(d));
  assert.deepEqual(missing, [], `unclassified directories: ${missing.join(', ')}`);
  assert.deepEqual(phantom, [], `manifest entries missing on disk: ${phantom.join(', ')}`);
  for (const [key, entry] of Object.entries(manifest.entries)) {
    assert.ok(VALID_BUCKETS.has(entry.bucket), `${key} has invalid bucket ${entry.bucket}`);
    assert.equal(typeof entry.shipsToClients, 'boolean', `${key}.shipsToClients must be boolean`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 0, `${key}.reason required`);
  }
});

test('non-shipping buckets (lab, extract-agent-os, extract-ui, archive) never set shipsToClients: true', () => {
  const manifest = readManifest();
  const bad: string[] = [];
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if (NON_SHIPPING.has(entry.bucket) && entry.shipsToClients) bad.push(`${key} (${entry.bucket})`);
    if (entry.bucket === 'parts') {
      assert.equal(entry.shipsToClients, true, `${key} in parts must set shipsToClients: true`);
      assert.equal(entry.artifact, 'bedrock-parts', `${key} in parts must map to bedrock-parts`);
    }
  }
  assert.deepEqual(bad, [], `non-shipping entries marked shipsToClients: true: ${bad.join(', ')}`);
});

test('static import boundary holds for parts and shrink-only shipping ratchet', () => {
  const manifest = readManifest();
  const exportsMap = loadExportTargets();
  const partsViolations = new Set<string>();
  const shippingViolations = new Set<string>();
  for (const [comp, entry] of Object.entries(manifest.entries)) {
    if (entry.bucket !== 'parts' && entry.bucket !== 'check' && entry.bucket !== 'ship') continue;
    for (const file of walkSourceFiles(join(ROOT, comp))) {
      const src = readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(src)) {
        const target = targetComponentOf(spec, file, exportsMap);
        if (target === null || target === comp) continue;
        const targetEntry = manifest.entries[target];
        if (targetEntry === undefined) continue;
        if (entry.bucket === 'parts' && targetEntry.bucket !== 'parts') {
          partsViolations.add(`${comp} -> ${target}`);
        } else if ((entry.bucket === 'check' || entry.bucket === 'ship') && NON_SHIPPING.has(targetEntry.bucket)) {
          shippingViolations.add(`${comp} -> ${target}`);
        }
      }
    }
  }

  const { maxLegacyViolations, legacyPartsViolations, maxLegacyShippingViolations, legacyShippingViolations } = manifest.ratchets;
  assert.ok(legacyPartsViolations.length <= maxLegacyViolations, 'legacyPartsViolations exceeds maxLegacyViolations');
  const allowedParts = new Set(legacyPartsViolations);
  const freshParts = [...partsViolations].filter((e) => !allowedParts.has(e)).toSorted();
  const staleParts = legacyPartsViolations.filter((e) => !partsViolations.has(e)).toSorted();
  assert.deepEqual(freshParts, [], `parts imports outside parts: ${freshParts.join(', ')}`);
  assert.deepEqual(staleParts, [], `stale legacyPartsViolations (lower ratchet): ${staleParts.join(', ')}`);
  assert.ok(partsViolations.size <= maxLegacyViolations, `parts violations ${partsViolations.size} > max ${maxLegacyViolations}`);

  assert.ok(legacyShippingViolations.length <= maxLegacyShippingViolations, 'legacyShippingViolations exceeds max');
  const allowedShip = new Set(legacyShippingViolations);
  const freshShip = [...shippingViolations].filter((e) => !allowedShip.has(e)).toSorted();
  const staleShip = legacyShippingViolations.filter((e) => !shippingViolations.has(e)).toSorted();
  assert.deepEqual(freshShip, [], `new check/ship imports into non-shipping buckets: ${freshShip.join(', ')}`);
  assert.deepEqual(staleShip, [], `stale legacyShippingViolations (lower ratchet): ${staleShip.join(', ')}`);
});

test('import extractor detects static, dynamic, and package-door imports while ignoring comments and strings', () => {
  const sample = [
    '// import { x } from "../radar/index.ts";',
    'const s = "import { y } from \'../evolve/index.ts\'";',
    'import { a } from "../contract/index.ts";',
    'export type { B } from "../race/index.ts";',
    'const m = await import("@siso/ecosystem/radar");',
  ].join('\n');
  assert.deepEqual(extractImportSpecifiers(sample), [
    '../contract/index.ts',
    '../race/index.ts',
    '@siso/ecosystem/radar',
  ]);
});
