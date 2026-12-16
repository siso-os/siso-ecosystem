// wg02-security: portable gates from an adversarial review of a multi-source event system (WG-02) and its fix wave
// (WI-01). Each gate is a pure function from facts to a GateReport; the caller gathers sources and rows and injects the
// date or clock. A guard counts only when it is correct under hostile input and reachable from a production caller.
import { foldForMatching } from '../contract/contract.api.ts';
import { finding, isRecord, report, stringField } from './types.ts';
import type { Finding, GateReport } from './types.ts';

// ---------------------------------------------------------------- WG02-R1 dead-gate detector

const EXPORTED_FN = /export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*[:=]/g;
const GUARD_NAME = /^assert[\w$]*Safe$|^[\w$]*Guard$/;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|fixtures?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const PACKAGE_ROOT = /^((?:.*\/)?(?:packages|apps|libs|services)\/[^/]+)\//;
const IDENT = /[A-Za-z_$][\w$]*/g;

export interface DeadGateOptions {
  /** Only files under these path prefixes define guards (policy/gate modules). Default: every non-test file. */
  readonly policyPrefixes?: readonly string[];
}

export function packageOf(path: string): string {
  const m = PACKAGE_ROOT.exec(path);
  if (m !== null && m[1] !== undefined) return m[1];
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '.' : path.slice(0, slash);
}

export function exportedGuards(text: string): readonly string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(EXPORTED_FN)) {
    const name = m[1] ?? m[2];
    if (name !== undefined && GUARD_NAME.test(name)) out.add(name);
  }
  return [...out].toSorted();
}

/** WG02-R1: every exported `assert*Safe` / `*Guard` needs a caller that is neither a test nor in its own package. */
export function checkDeadSecurityGates(sources: Readonly<Record<string, string>>, options: DeadGateOptions = {}): GateReport {
  const gate = 'wg02-dead-gate';
  const paths = Object.keys(sources).toSorted();
  const prod = paths.filter((p) => !TEST_PATH.test(p));
  const idents = new Map<string, ReadonlySet<string>>(prod.map((p) => [p, new Set((sources[p] ?? '').match(IDENT))]));
  const prefixes = options.policyPrefixes ?? [];
  const findings: Finding[] = [];
  let guards = 0;
  for (const def of prod.filter((p) => prefixes.length === 0 || prefixes.some((pre) => p.startsWith(pre)))) {
    for (const name of exportedGuards(sources[def] ?? '')) {
      guards += 1;
      const home = packageOf(def);
      const called = prod.some((p) => packageOf(p) !== home && idents.get(p)?.has(name) === true);
      if (!called) findings.push(finding(gate, 'dead-guard', 'hard', `${def}#${name}`, 'exported guard has no production caller outside its package'));
    }
  }
  return report(gate, findings, { files: paths.length, guards, dead: findings.length });
}

// ---------------------------------------------------------------- WG02-R2 / WI01 canonical-policy-key

export interface CanonicalEntity {
  readonly id: string;
  readonly aliases?: readonly string[];
}

export interface PolicyTable {
  readonly name: string;
  readonly keys: readonly string[];
  /** True when the table must classify every canonical id (no fall-through to a default). Default true. */
  readonly total?: boolean;
}

/** WG02-R2: every policy table keys on canonical ids only, and total tables cover every canonical id. */
export function checkCanonicalIdJoin(entities: readonly CanonicalEntity[], tables: readonly PolicyTable[]): GateReport {
  const gate = 'wg02-canonical-id';
  const findings: Finding[] = [];
  const canonical = new Set<string>();
  const aliasOf = new Map<string, string>();
  for (const e of entities) {
    if (canonical.has(e.id) || aliasOf.has(e.id)) findings.push(finding(gate, 'duplicate-id', 'hard', e.id, 'id declared twice'));
    canonical.add(e.id);
    for (const a of e.aliases ?? []) {
      if (canonical.has(a) || aliasOf.has(a)) findings.push(finding(gate, 'duplicate-id', 'hard', a, `alias collides (owner ${e.id})`));
      aliasOf.set(a, e.id);
    }
  }
  for (const t of tables) {
    const keys = new Set(t.keys);
    for (const k of keys) {
      const owner = aliasOf.get(k);
      if (owner !== undefined) findings.push(finding(gate, 'alias-key', 'hard', `${t.name}:${k}`, `keyed by alias; resolve to ${owner} first`));
      else if (!canonical.has(k)) findings.push(finding(gate, 'unknown-key', 'hard', `${t.name}:${k}`, 'key is not a canonical id'));
    }
    if (t.total === false) continue;
    for (const id of canonical) {
      if (!keys.has(id)) findings.push(finding(gate, 'missing-id', 'hard', `${t.name}:${id}`, 'canonical id falls through to a default'));
    }
  }
  return report(gate, findings, { entities: canonical.size, aliases: aliasOf.size, tables: tables.length });
}

/** One resolver for every table read: canonical id for an id or alias, undefined otherwise (never a default). */
export function resolveCanonicalId(entities: readonly CanonicalEntity[], raw: string): string | undefined {
  const key = foldForMatching(raw);
  for (const e of entities) if (foldForMatching(e.id) === key || (e.aliases ?? []).some((a) => foldForMatching(a) === key)) return e.id;
  return undefined;
}

// ---------------------------------------------------------------- WG02-R8 policy-row expiry

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDay(text: string): boolean {
  const m = ISO_DAY.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** WG02-R8: rows quoted from external terms fail closed when undated, malformed, inverted or expired (`expiresAt <= today`). */
export function checkPolicyRowExpiry(rows: readonly unknown[], todayIso: string): GateReport {
  const gate = 'wg02-row-expiry';
  if (!isIsoDay(todayIso)) return report(gate, [finding(gate, 'bad-today', 'hard', todayIso, 'todayIso must be YYYY-MM-DD')], { rows: rows.length });
  const findings: Finding[] = [];
  for (const [i, row] of rows.entries()) {
    const rec = isRecord(row) ? row : {};
    const id = stringField(rec, 'id') ?? `#${i}`;
    const verified = stringField(rec, 'verifiedOn');
    const expires = stringField(rec, 'expiresAt');
    const add = (code: string, msg: string): void => {
      findings.push(finding(gate, code, 'hard', id, msg));
    };
    if (verified === undefined || expires === undefined) add('missing-date', 'row needs verifiedOn and expiresAt');
    else if (!isIsoDay(verified) || !isIsoDay(expires)) add('bad-date', 'dates must be YYYY-MM-DD');
    else if (verified > todayIso) add('future-verified', `verifiedOn ${verified} is after ${todayIso}`);
    else if (verified >= expires) add('inverted-window', `verifiedOn ${verified} is not before expiresAt ${expires}`);
    else if (expires <= todayIso) add('expired', `expired ${expires}; degrade to the strictest policy`);
  }
  return report(gate, findings, { rows: rows.length, failClosed: findings.length });
}

// ---------------------------------------------------------------- WG02-R11 expected-red ledger

export type TestOutcome = 'pass' | 'fail';
const LEDGER_STATUS: ReadonlySet<string> = new Set(['red', 'fixed']);

/**
 * WG02-R11: pinned bugs stay red until untagged. Entries need bugId, test and status ('red' | 'fixed'); owner and since
 * are expected. Fails when a red entry passes, a fixed entry fails, a listed test did not run, or an unlisted test fails.
 */
export function evaluateExpectedRedLedger(entries: readonly unknown[], results: Readonly<Record<string, TestOutcome>>): GateReport {
  const gate = 'wg02-expected-red';
  const findings: Finding[] = [];
  const listed = new Set<string>();
  let red = 0;
  for (const [i, raw] of entries.entries()) {
    const rec = isRecord(raw) ? raw : {};
    const bugId = (stringField(rec, 'bugId') ?? '').trim();
    const test = (stringField(rec, 'test') ?? '').trim();
    const status = stringField(rec, 'status') ?? '';
    const subject = test === '' ? `#${i}` : test;
    const hard = (code: string, msg: string): void => {
      findings.push(finding(gate, code, 'hard', subject, msg));
    };
    if (bugId === '') hard('missing-bug-id', 'entry needs a non-empty bugId');
    if (test === '') hard('missing-test', 'entry needs the repro test name');
    if (!LEDGER_STATUS.has(status)) hard('bad-status', `status must be red or fixed, got "${status}"`);
    if ((stringField(rec, 'owner') ?? '').trim() === '' || !isIsoDay(stringField(rec, 'since') ?? '')) {
      findings.push(finding(gate, 'missing-owner-date', 'soft', subject, 'entry should name an owner and a since date'));
    }
    if (test === '') continue;
    if (listed.has(test)) hard('duplicate-entry', 'test listed twice');
    listed.add(test);
    const outcome = results[test];
    if (outcome === undefined) hard('not-run', 'listed test did not run; a pinned bug cannot rot silently');
    else if (status === 'red' && outcome === 'pass') hard('turned-green', `${bugId} now passes; flip status to fixed`);
    else if (status === 'fixed' && outcome === 'fail') hard('regressed', `${bugId} was fixed and fails again`);
    if (status === 'red' && outcome === 'fail') red += 1;
  }
  for (const [test, outcome] of Object.entries(results)) {
    if (outcome === 'fail' && !listed.has(test)) findings.push(finding(gate, 'unlisted-red', 'hard', test, 'failing test is not in the ledger'));
  }
  return report(gate, findings, { entries: entries.length, red });
}

// ---------------------------------------------------------------- WI-01 destination-bound links and public copy

export interface LinkField {
  readonly field: string;
  readonly url: string;
  readonly destination: string;
}

/** WI01 destination-bound-link: parse once; https only; no credentials or port; host equals the destination's host. */
export function checkDestinationLinks(links: readonly LinkField[], hosts: Readonly<Record<string, string>>): GateReport {
  const gate = 'wi01-destination-link';
  const findings: Finding[] = [];
  for (const l of links) {
    const hard = (code: string, msg: string): void => {
      findings.push(finding(gate, code, 'hard', l.field, msg));
    };
    const expected = Object.hasOwn(hosts, l.destination) ? hosts[l.destination] : undefined;
    if (expected === undefined) {
      hard('unknown-destination', `no host registered for "${l.destination}"`);
      continue;
    }
    const url = URL.canParse(l.url) ? new URL(l.url) : undefined;
    if (url === undefined) hard('malformed-url', 'url does not parse');
    else if (url.protocol !== 'https:') hard('bad-scheme', `scheme ${url.protocol} is not https`);
    else if (url.username !== '' || url.password !== '') hard('credentials', 'url carries credentials');
    else if (url.port !== '') hard('nonstandard-port', `port ${url.port} is not allowed`);
    else if (url.hostname !== new URL(`https://${expected}`).hostname) hard('host-mismatch', `host ${url.hostname} is not ${expected}`);
  }
  return report(gate, findings, { links: links.length });
}

export { admitEventAmount, checkPublicCopy, gaugeIsFresh, matchTokens, scopedReplayKey, type Admission, type CopyField } from './wi01-runtime-guards.ts';
