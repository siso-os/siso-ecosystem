// The one truth schema (feature-map.schema.json v2): feature map, feature receipt and invariant rows.
// `proven` is never a stored field: it is derived from a receipt whose inputs hash matches the tree (featureProven).
import { err, ok } from './brand.ts';
import { parseNonEmptyString } from './parse.ts';
import type { Brand, NonEmptyString, Parsed } from './brand.ts';

export type FeatureId = Brand<string, 'FeatureId'>;
const FEATURE_KINDS = ['route', 'flow', 'invariant'] as const;
export type FeatureKind = (typeof FEATURE_KINDS)[number];
const DOOR_KINDS = ['contract', 'incident', 'seed', 'measurement'] as const;
export type Harm = 1 | 2 | 3;

export type Feature = {
  readonly id: FeatureId; readonly module: NonEmptyString; readonly kind: FeatureKind; readonly title: NonEmptyString;
  readonly owner: string | null; readonly harm: Harm; readonly paths: readonly string[]; readonly verifier: NonEmptyString;
  readonly planted: readonly string[];
};
export type FeatureMap = { readonly version: 2; readonly features: readonly Feature[] };
/** Where siso-prove leaves receipts and every reader looks: gitignored, so each checkout proves its own tree. */
export const RECEIPTS_DIR = '.siso/receipts/features';
export type Receipt = {
  readonly schema: 'siso.feature-receipt/2'; readonly feature: string; readonly verifier: string;
  readonly runs: readonly { readonly exit: number | null; readonly harnessOk: boolean; readonly tests: number | null }[];
  readonly inputs: { readonly files: number; readonly sha256: string };
  readonly planted: { readonly mutants: readonly string[]; readonly killed: readonly string[] };
  /** Wall ms of the whole proof (both runs and the planted mutants): what a live re-proof costs, the CI shard weight. */
  readonly ms?: number;
};
export type Invariant = {
  readonly id: string; readonly module: string; readonly statement: string; readonly harm: Harm;
  readonly door: { readonly kind: (typeof DOOR_KINDS)[number]; readonly ref: string };
};

const ID_RX = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;
const FEATURE_KEYS = new Set(['id', 'module', 'kind', 'title', 'owner', 'harm', 'paths', 'verifier', 'planted']);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isKind = (v: unknown): v is FeatureKind => FEATURE_KINDS.some((k) => k === v);
const isHarm = (v: unknown): v is Harm => v === 1 || v === 2 || v === 3;
const strings = (v: unknown, min: number): v is string[] => Array.isArray(v) && v.length >= min && v.every((s) => typeof s === 'string' && s.trim() !== '');

/** A direct verifier is an input even when its file lives outside the feature's source globs. */
export function verifierPaths(paths: readonly string[], args: readonly string[]): string[] {
  const files = args.map(a => a.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '')).filter(a => /\.[cm]?[jt]sx?$/.test(a) && !a.startsWith('-'));
  return [...new Set([...paths, ...files])];
}

/** Whether a verifier runs what catches a planted mistake: the same command, or `node --test` over some of its own files.
 *  A mistake then names the one file that catches it, and the rest of the verifier does not run once for each mistake. */
export function runsTest(verifier: string, test: unknown): boolean {
  if (test === verifier) return true;
  if (typeof test !== 'string') return false;
  const files = (cmd: string): readonly string[] => /^node --test((?: [\w./-]+\.test\.ts)+)$/.exec(cmd.trim())?.[1]?.trim().split(' ') ?? [];
  const ran = files(verifier), killer = files(test);
  return killer.length > 0 && killer.every((x) => ran.includes(x));
}

function parseFeature(raw: unknown, at: string): Parsed<Feature> {
  if (!isRecord(raw)) return err(`${at}: expected an object`);
  const extra = Object.keys(raw).filter((k) => !FEATURE_KEYS.has(k));
  if (extra.length) return err(`${at}: unknown field ${extra.join(', ')} (v2 derives proven from .siso/receipts/features/<id>.json; there is no proven, evidence, provenAt or flows)`);
  const id = raw['id'];
  if (typeof id !== 'string' || !ID_RX.test(id)) return err(`${at}.id: expected dotted lowercase id like "contract.parse-cents"`);
  if (!isKind(raw['kind'])) return err(`${at}.kind: expected one of ${FEATURE_KINDS.join(', ')}`);
  const module = parseNonEmptyString(raw['module']);
  if (!module.ok) return err(`${at}.module: ${module.error}`);
  const title = parseNonEmptyString(raw['title']);
  if (!title.ok) return err(`${at}.title: ${title.error}`);
  const verifier = parseNonEmptyString(raw['verifier']);
  if (!verifier.ok) return err(`${at}.verifier: ${verifier.error}`);
  if (!isHarm(raw['harm'])) return err(`${at}.harm: expected 1, 2 or 3`);
  const paths = raw['paths'];
  if (!strings(paths, 1)) return err(`${at}.paths: expected at least one repo-relative path or glob`);
  const planted = raw['planted'];
  if (!strings(planted, 0)) return err(`${at}.planted: expected an array of mutant ids`);
  const owner = raw['owner'];
  if (owner !== undefined && typeof owner !== 'string') return err(`${at}.owner: expected string`);
  return ok({ id: id as FeatureId, module: module.value, kind: raw['kind'], title: title.value, owner: owner ?? null, harm: raw['harm'],
    paths: verifierPaths(paths, verifier.value.split(/\s+/)), verifier: verifier.value, planted });
}

export function parseFeatureMap(input: unknown): Parsed<FeatureMap> {
  if (!isRecord(input)) return err('feature-map: expected an object');
  if (input['version'] !== 2) return err('feature-map.version: expected 2 (v1 proven/evidence, kit features{} and truth-score flows[] are retired)');
  const list = input['features'];
  if (!Array.isArray(list)) return err('feature-map.features: expected an array');
  const features: Feature[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of list.entries()) {
    const f = parseFeature(raw, `feature-map.features[${i}]`);
    if (!f.ok) return f;
    if (seen.has(f.value.id)) return err(`feature-map.features[${i}].id: duplicate ${f.value.id}`);
    seen.add(f.value.id);
    features.push(f.value);
  }
  return ok({ version: 2, features });
}

export function parseReceipt(input: unknown): Parsed<Receipt> {
  if (!isRecord(input) || input['schema'] !== 'siso.feature-receipt/2') return err('receipt: expected schema siso.feature-receipt/2');
  const { feature, verifier, runs, inputs, planted } = input;
  if (typeof feature !== 'string' || typeof verifier !== 'string') return err('receipt: feature and verifier must be strings');
  if (!Array.isArray(runs) || !runs.every((r) => isRecord(r) && typeof r['harnessOk'] === 'boolean')) return err('receipt.runs: expected [{ exit, harnessOk, tests }]');
  if (!isRecord(inputs) || typeof inputs['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(inputs['sha256'])) return err('receipt.inputs.sha256: expected a sha256');
  if (!isRecord(planted) || !strings(planted['mutants'], 0) || !strings(planted['killed'], 0)) return err('receipt.planted: expected { mutants: [], killed: [] }');
  const ms = input['ms'];
  if (ms !== undefined && !(typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0)) return err('receipt.ms: expected whole milliseconds');
  return ok(input as Receipt);
}

/** Derived, never stored: GREEN on every run (>= 2), every planted mutant killed, and inputs hash equal to the tree's. */
export function featureProven(f: Feature, r: Receipt | null, currentInputsSha: string): { proven: boolean; why: string } {
  if (r === null) return { proven: false, why: 'no receipt' };
  if (r.inputs.sha256 !== currentInputsSha) return { proven: false, why: 'stale: inputs hash changed since the receipt' };
  if (r.verifier !== f.verifier) return { proven: false, why: 'receipt was made by another verifier' };
  if (r.runs.length < 2 || !r.runs.every((x) => x.exit === 0 && x.harnessOk)) return { proven: false, why: 'verifier not a clean GREEN twice' };
  if (f.planted.length === 0) return { proven: false, why: 'no planted red: a verifier that never failed proves nothing' };
  const missed = f.planted.filter((m) => !r.planted.killed.includes(m));
  if (missed.length) return { proven: false, why: `planted mutants not killed: ${missed.join(', ')}` };
  return { proven: true, why: 'green twice, planted red killed, inputs hash current' };
}

export function parseInvariants(input: unknown): Parsed<readonly Invariant[]> {
  const list = isRecord(input) ? input['invariants'] : undefined;
  if (!Array.isArray(list)) return err('INVARIANTS: expected { invariants: [...] }');
  const seen = new Set<string>();
  for (const [i, row] of list.entries()) {
    const at = `INVARIANTS.invariants[${i}]`;
    if (!isRecord(row) || typeof row['id'] !== 'string' || !ID_RX.test(row['id'])) return err(`${at}.id: expected a dotted lowercase id`);
    if (typeof row['statement'] !== 'string' || !row['statement'].trim()) return err(`${at}.statement: required (the kit template's "rule" is retired)`);
    if (typeof row['module'] !== 'string' || !row['module']) return err(`${at}.module: required`);
    if (!isHarm(row['harm'])) return err(`${at}.harm: expected 1, 2 or 3`);
    const door = row['door'];
    if (!isRecord(door) || !DOOR_KINDS.some((k) => k === door['kind']) || typeof door['ref'] !== 'string' || !door['ref']) return err(`${at}.door: expected { kind: ${DOOR_KINDS.join('|')}, ref }`);
    if (seen.has(row['id'])) return err(`${at}.id: duplicate ${row['id']}`);
    seen.add(row['id']);
  }
  return ok(list as Invariant[]);
}
