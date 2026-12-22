// Each <root>/<owner>/<slot>.json belongs to one agent or lane. SLOT_FIELDS defines its schema.
// Refuse symlinks, cross-owner copies, stray files and private values. Atomic writes preserve the last complete document.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { findSecrets, isRecord, parseStrictJson, unknownKeys } from '../contract/contract.api.ts';
import { finding, report, type Finding, type GateReport } from '../rewrite-gates/index.ts';
import { AGENT_ID, isOneOf } from './spawn.ts';

export const OWNER_STORE_SCHEMA = 'siso.owner-store/1';
export type Slot = 'plan' | 'corrections' | 'failure-tree' | 'active-lanes' | 'decisions' | 'familiar-runs' | 'tithe' | 'scars' | 'vaccines';
export const SLOTS: readonly Slot[] = [
  'plan', 'corrections', 'failure-tree', 'active-lanes', 'decisions', 'familiar-runs', 'tithe', 'scars', 'vaccines',
];
export const SLOT_FIELDS: Readonly<Record<Slot, readonly string[]>> = {
  plan: ['step', 'status'], corrections: ['wrong', 'right'], 'failure-tree': ['node', 'parent', 'cause'], 'active-lanes': ['lane', 'status'],
  decisions: ['decision', 'why'],
  'familiar-runs': ['runId', 'objectiveId', 'prUrl', 'outcome'],
  tithe: ['cycleId', 'kind', 'tokens', 'selfPr'],
  scars: ['scarId', 'kind', 'evidenceRef', 'status'],
  vaccines: ['id', 'invariant', 'status'],
};
export interface SlotDoc { readonly schema: typeof OWNER_STORE_SCHEMA; readonly owner: string; readonly slot: Slot; readonly items: readonly unknown[] }
const GATE = 'agent-kit-owner-store', MAX_ITEMS = 500, MAX_FIELD = 2000;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const CREDENTIAL = /\b(?:passw(?:or)?d|pwd|token|secret|api[_-]?key)\b\s*[:=]\s*\S|\bbearer\s+\S{8,}/i;

/** Relative, forward-slash, no `..`, no drive, no home: the only path shape a store may name. */
const isPortableRel = (rel: string): boolean =>
  rel !== '' && !rel.startsWith('/') && !rel.startsWith('~') && !/^[A-Za-z]:/.test(rel) && !rel.includes('\\')
  && rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** Walks every ancestor from `target` down to `rel`, refusing any symlink (external OR intra-repo alias) or escape. */
function assertCleanRelPath(target: string, targetReal: string, rel: string): string {
  if (!isPortableRel(rel)) throw new Error(`agent-kit: refusing non-portable path "${rel}"`);
  let cur = target;
  for (const seg of rel.split('/')) {
    cur = join(cur, seg);
    if (!existsSync(cur)) break;
    if (lstatSync(cur).isSymbolicLink()) throw new Error(`agent-kit: ${rel} traverses symlink at ${seg}; refusing to follow it`);
    const real = realpathSync(cur);
    if (real !== targetReal && !real.startsWith(`${targetReal}${sep}`)) throw new Error(`agent-kit: ${rel} resolves outside the target`);
  }
  return join(target, rel);
}

/** Exclusive atomic write (random staging name + O_CREAT|O_EXCL `wx`): cannot follow a pre-existing symlink or truncate an unrelated file. */
function safeAtomicWrite(target: string, targetReal: string, rel: string, bytes: Uint8Array, mode: number): void {
  const abs = assertCleanRelPath(target, targetReal, rel);
  mkdirSync(dirname(abs), { recursive: true });
  assertCleanRelPath(target, targetReal, rel);
  const tmp = join(dirname(abs), `.agent-kit-tmp-${randomBytes(8).toString('hex')}`);
  writeFileSync(tmp, bytes, { mode, flag: 'wx' });
  try { chmodSync(tmp, mode); renameSync(tmp, abs); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

/** `<root>/<owner>` checked: a plain slug id, an existing root, no symlink or escape. Throws a refusal. */
function ownerDir(root: string, owner: string): { readonly root: string; readonly real: string } {
  if (!AGENT_ID.test(owner)) throw new Error(`owner "${owner.slice(0, 40)}" is not a plain id (lowercase letters, digits, dashes)`);
  const abs = resolve(root);
  if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) throw new Error('store root is missing or a symlink');
  assertCleanRelPath(abs, realpathSync(abs), owner);
  return { root: abs, real: realpathSync(abs) };
}

/** Every problem with a slot document read from (or bound for) `owner`'s `slot`; values are never echoed. */
function slotProblems(raw: unknown, owner: string, slot: Slot): string[] {
  if (!isRecord(raw)) return ['document is not a JSON object'];
  const out = unknownKeys(raw, ['schema', 'owner', 'slot', 'items']).map((k) => `unknown key "${k}"`);
  if (raw['schema'] !== OWNER_STORE_SCHEMA) out.push(`schema must be ${OWNER_STORE_SCHEMA}`);
  if (raw['owner'] !== owner) out.push(`document belongs to another owner, not "${owner}": cross-owner read refused`);
  if (raw['slot'] !== slot) out.push(`document is not the ${slot} slot`);
  const items = raw['items'];
  if (!Array.isArray(items) || items.length > MAX_ITEMS) return [...out, `items must be an array of at most ${MAX_ITEMS}`];
  const fields = SLOT_FIELDS[slot];
  const nodes = new Set(items.map((x) => (isRecord(x) ? x['node'] : null)));
  for (const [i, x] of items.entries()) {
    const ks = isRecord(x) ? Object.keys(x) : [];
    const shapeless = ks.length !== fields.length || !fields.every((f) => ks.includes(f));
    if (!isRecord(x) || shapeless) { out.push(`items[${i}] needs exactly ${fields.join(', ')}`); continue; }
    for (const f of fields) {
      const v = x[f];
      if (typeof v !== 'string' || v.trim() === '' || v.length > MAX_FIELD) out.push(`items[${i}].${f} must be a non-empty string of at most ${MAX_FIELD}`);
      else if (findSecrets(v).length > 0 || EMAIL.test(v) || CREDENTIAL.test(v)) out.push(`items[${i}].${f} looks like a credential or email (withheld)`);
    }
    if (slot === 'failure-tree' && x['parent'] !== 'root' && !nodes.has(x['parent'])) out.push(`items[${i}].parent names no node (use "root")`);
  }
  return out;
}

/** Creates the owner's directory (0700) and an empty document for each missing slot; never overwrites one. */
export function initOwner(root: string, owner: string): Slot[] {
  mkdirSync(resolve(root), { recursive: true });
  const d = ownerDir(root, owner);
  mkdirSync(join(d.root, owner), { recursive: true, mode: 0o700 });
  const made = SLOTS.filter((s) => !existsSync(join(d.root, owner, `${s}.json`)));
  for (const s of made) putSlot(root, owner, s, []);
  return made;
}

/** Replaces a slot's items, atomically. Returns the problems that refused it (empty: written). */
export function putSlot(root: string, owner: string, slot: Slot, items: unknown): string[] {
  const d = ownerDir(root, owner);
  if (!existsSync(join(d.root, owner))) return [`owner "${owner}" has no store: run store init`];
  const doc = { schema: OWNER_STORE_SCHEMA, owner, slot, items };
  const problems = slotProblems(doc, owner, slot);
  if (problems.length === 0) safeAtomicWrite(d.root, d.real, `${owner}/${slot}.json`, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`), 0o600);
  return problems;
}

/** Reads one slot of one owner's store, re-validated on the way out: a tampered or cross-owner document is refused. */
export function getSlot(root: string, owner: string, slot: Slot): { readonly doc: SlotDoc } | { readonly errors: readonly string[] } {
  const d = ownerDir(root, owner);
  const abs = assertCleanRelPath(d.root, d.real, `${owner}/${slot}.json`);
  if (!existsSync(abs)) return { errors: [`${owner}/${slot}.json does not exist: run store init`] };
  const parsed = parseStrictJson(readFileSync(abs, 'utf8'));
  const errors = parsed.ok ? slotProblems(parsed.value, owner, slot) : [`not strict JSON (${parsed.error})`];
  return errors.length === 0 && parsed.ok && isRecord(parsed.value) && Array.isArray(parsed.value['items'])
    ? { doc: { schema: OWNER_STORE_SCHEMA, owner, slot, items: parsed.value['items'] } } : { errors };
}

/** Audits one owner (or every owner under root): stray files, symlinks and every slot document. Read-only. */
export function auditStore(root: string, owner?: string): GateReport {
  const abs = resolve(root), findings: Finding[] = [];
  const invalidRoot = () => report(GATE, [finding(GATE, 'STORE_ROOT_INVALID', 'hard', 'root', 'expected an accessible plain store directory')], { owners: 0 });
  let owners: string[];
  try {
    if (!lstatSync(abs).isDirectory()) return invalidRoot();
    owners = owner === undefined ? readdirSync(abs) : [owner];
  } catch { return invalidRoot(); }
  const add = (code: string, at: string, message: string): void => { findings.push(finding(GATE, code, 'hard', at, message)); };
  if (!owners.length) add('OWNER_MISSING', 'root', 'no owner store found');
  for (const o of owners) {
    try {
      ownerDir(abs, o);
      if (!lstatSync(join(abs, o), { throwIfNoEntry: false })?.isDirectory()) { add('OWNER_MISSING', o, 'not a store directory'); continue; }
      for (const f of new Set([...readdirSync(join(abs, o)), ...SLOTS.map((s) => `${s}.json`)])) {
        const slot = f.replace(/\.json$/, '');
        const r = f.endsWith('.json') && isOneOf(SLOTS, slot) ? getSlot(abs, o, slot) : { errors: ['STRAY_FILE: not a slot document'] };
        for (const e of 'errors' in r ? r.errors : []) add('SLOT_INVALID', `${o}/${f}`, e);
      }
    } catch (error) { add('OWNER_REFUSED', o.slice(0, 40), error instanceof Error ? error.message : String(error)); }
  }
  return report(GATE, findings, { owners: owners.length });
}
