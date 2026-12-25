// scanScarsForPromotion: which bad scars of a repo are of a class anybody can have, and no Bedrock rule or primitive guards yet.
// Pure: the caller reads the files. Every scar gets an answer, so nothing is dropped in silence: a row that cannot be read is
// `malformed`, one that says no severity is `unrated`.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';
import { PRIMITIVES, UNIVERSAL_CLASSES, type Primitive } from './classes.ts';

export type ScarVerdict = 'promote' | 'guarded' | 'local' | 'minor' | 'unrated' | 'malformed';
export interface ScarRow {
  readonly id: string;
  readonly verdict: ScarVerdict;
  readonly universalClass: string | null;
  /** `declared` by the scar, or read from its `title`. */
  readonly classFrom: 'declared' | 'title' | null;
  /** The rule id or module that guards it. */
  readonly guard: string | null;
  /** A rule for this class is ready to be scaffolded; without one the caller brings the pattern and its examples. */
  readonly hasRule: boolean;
  readonly why: string;
}
export interface Bedrock {
  /** Ids of the ast-grep rules that ship. */
  readonly ruleIds: readonly string[];
  /** The primitives that are there (PRIMITIVES, less those whose module is missing). */
  readonly primitives?: readonly Primitive[];
}

export const CLASS_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){1,7}$/;
const HIGH = new Set(['p0', 'p1', 'sev0', 'sev1', 'critical', 'blocker', 'high']);
const said = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A rule guards a class when its id is the class, or ends with it after a prefix (`ban-`, `scar-034-`, `universal-`). */
export function guardOf(cls: string, bedrock: Bedrock): string | null {
  return bedrock.ruleIds.find((id) => id === cls || id.endsWith(`-${cls}`))
    ?? (bedrock.primitives ?? PRIMITIVES).find((p) => p.classes.includes(cls))?.module ?? null;
}

function judge(raw: unknown, at: number, bedrock: Bedrock): ScarRow {
  const scar = isRecord(raw) ? raw : {}, id = said(scar['id']) || `row ${at + 1}`, title = said(scar['title']);
  const row = (verdict: ScarVerdict, why: string, more: Partial<ScarRow> = {}): ScarRow =>
    ({ id, verdict, universalClass: null, classFrom: null, guard: null, hasRule: false, why, ...more });
  if (said(scar['id']) === '' || title === '') return row('malformed', 'it has no id or no title');
  const declared = scar['universalClass'];
  if (declared !== undefined && !CLASS_ID.test(said(declared))) return row('malformed', 'universalClass must be two or more words, kebab-case');
  const severity = (said(scar['severity']) || said(scar['priority'])).toLowerCase().replaceAll(/[\s_-]/g, '');
  const known = UNIVERSAL_CLASSES.find((c) => (declared === undefined ? c.title.test(title) : c.id === said(declared)));
  const cls = declared === undefined ? known?.id ?? null : said(declared);
  const classFrom = cls === null ? null : declared === undefined ? 'title' : 'declared';
  const its = { universalClass: cls, classFrom, hasRule: known?.rule !== undefined } as const;
  const linked = said(scar['astGrepRule']);
  const guard = bedrock.ruleIds.includes(linked) ? linked : cls === null ? null : guardOf(cls, bedrock);
  if (guard !== null) return row('guarded', `${guard} guards it`, { ...its, guard });
  if (severity === '') return row('unrated', 'it says no severity: rate it to have it judged', its);
  if (!HIGH.has(severity)) return row('minor', `its severity is ${severity}`, its);
  if (cls === null) return row('local', 'no universal class is declared, and its title fits none', its);
  return row('promote', `nothing guards ${cls} yet`, its);
}

/** `scars` is the parsed SCARS.json: `{ scars: [...] }` or a plain list. */
export function scanScarsForPromotion(scars: unknown, bedrock: Bedrock): Parsed<readonly ScarRow[]> {
  const list = isRecord(scars) ? scars['scars'] : scars;
  if (!Array.isArray(list)) return err('SCARS.json has no list of scars');
  if (bedrock.ruleIds.length === 0) return err('no Bedrock rules were read: every scar would look unguarded');
  return ok(list.map((raw: unknown, i) => judge(raw, i, bedrock)));
}
