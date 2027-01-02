import { sha256 } from '../../contract/contract.api.ts';
import { canonicalJson } from '../../contract/reliability.api.ts';
import { byId, decode, fields, finite, HEX, text, type Commitment } from './receipt.ts';

export interface MetricRule {
  readonly id: string;
  readonly unit: string;
  readonly kind: 'numeric' | 'semantic' | 'hard-zero';
  readonly direction: 'min' | 'max';
  /** Immutable starting best. Replay can only tighten it. Tolerance is absolute in the named unit. */
  readonly best: number;
  readonly tolerance: number;
  readonly partnerIds: readonly string[];
}

export interface SuiteManifest {
  readonly id: string;
  readonly version: string;
  readonly cases: readonly { readonly id: string; readonly sha256: string }[];
  readonly metrics: readonly MetricRule[];
}

function rule(v: unknown): MetricRule {
  const o = fields(v, ['id', 'unit', 'kind', 'direction', 'best', 'tolerance', 'partnerIds']);
  const id = text(o['id']), unit = text(o['unit']), kind = o['kind'], direction = o['direction'];
  const best = finite(o['best']), tolerance = finite(o['tolerance']), partners = o['partnerIds'];
  if (kind !== 'numeric' && kind !== 'semantic' && kind !== 'hard-zero') throw new TypeError('invalid metric kind');
  if (direction !== 'min' && direction !== 'max') throw new TypeError('invalid direction');
  if (tolerance < 0 || (kind !== 'numeric' && tolerance !== 0)) throw new TypeError('invalid tolerance');
  if (kind === 'hard-zero' && (best !== 0 || direction !== 'min')) throw new TypeError('invalid zero invariant');
  if (!Array.isArray(partners)) throw new TypeError('expected partner ids');
  const partnerIds = Array.from(partners, p => text(p)).toSorted();
  if (partnerIds.includes(id) || new Set(partnerIds).size !== partnerIds.length) throw new TypeError('invalid partner ids');
  return { id, unit, kind, direction, best, tolerance, partnerIds };
}

/** B20 commits to B01 through B20, including every case's content digest and the exact metric policy. */
export function readSuite(manifest: SuiteManifest | string) {
  const o = fields(decode(manifest), ['id', 'version', 'cases', 'metrics']);
  const id = text(o['id'], /^[A-Z]+[1-9]\d*$/), version = text(o['version']);
  const prefix = id.replace(/\d+$/, '');
  const cases = byId(o['cases'], v => {
    const row = fields(v, ['id', 'sha256']);
    return { id: text(row['id']), sha256: text(row['sha256'], HEX) };
  });
  const caseCount = cases.length;
  if (prefix + caseCount !== id) throw new TypeError('suite case count mismatch');
  const width = Math.max(2, String(caseCount).length);
  if (cases.some((c, i) => c.id !== prefix + String(i + 1).padStart(width, '0'))) throw new TypeError('suite case id mismatch');
  const metrics = byId(o['metrics'], rule);
  const ids = new Set(metrics.map(m => m.id));
  if (metrics.some(m => m.partnerIds.some(p => !ids.has(p)))) throw new TypeError('missing partner in suite');
  const digest = sha256(canonicalJson({ id, version, cases, metrics }));
  return { commitment: { id, version, caseCount, digest }, rules: metrics };
}

export function suiteCommitment(manifest: SuiteManifest): Commitment {
  return readSuite(manifest).commitment;
}
