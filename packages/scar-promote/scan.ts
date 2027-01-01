// scanScarsForPromotion: which bad scars of a repo are of a class anybody can have, and no Bedrock rule or primitive guards yet.
// Pure: the caller reads the files. Every scar gets an answer, so nothing is dropped in silence: a row that cannot be read is
// `malformed`. Nobody has to rate hundreds of rows by hand: a repo says once which folders are its own business (`own`, path
// prefixes), and a planted edit outside them is a `candidate` any app can have. Without `own`, a row with no severity is `unrated`.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';
import { PRIMITIVES, UNIVERSAL_CLASSES, type Primitive } from './classes.ts';

export type ScarVerdict = 'promote' | 'candidate' | 'guarded' | 'local' | 'minor' | 'unrated' | 'malformed';
export type ScarRating = 'high' | 'minor' | 'proven-scar' | 'own-folder' | 'unrated' | null;
export interface ScarRow {
  readonly id: string;
  readonly verdict: ScarVerdict;
  /** How the scar's priority was established (`proven-scar` for verified siso.scars/1 rows with machineGuard + plant). */
  readonly rating: ScarRating;
  readonly universalClass: string | null;
  /** `declared` by the scar, or read from its `title`. */
  readonly classFrom: 'declared' | 'title' | null;
  /** The rule id or module that guards it. */
  readonly guard: string | null;
  /** A rule for this class is ready to be scaffolded; without one the caller brings the pattern and its examples. */
  readonly hasRule: boolean;
  /** The row brings that rule itself, as `universalRule`. */
  readonly bringsRule: boolean;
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

/** Where the planted edit is made, or ''. */
const plantedIn = (scar: Record<string, unknown>): string => (isRecord(scar['plant']) ? said(scar['plant']['file']) : '');

/** True when a scar carries a non-empty `plant` (either `{ file | cmd }` or a non-empty string). */
const hasNonEmptyPlant = (scar: Record<string, unknown>): boolean => {
  const plant = scar['plant'];
  if (typeof plant === 'string') return plant.trim() !== '';
  return isRecord(plant) && (said(plant['file']) !== '' || said(plant['cmd']) !== '');
};

/** True for verified `siso.scars/1` production scars carrying both non-empty `machineGuard` and `plant`. */
export const isProvenProductionScar = (scar: Record<string, unknown>): boolean =>
  said(scar['machineGuard']) !== '' && hasNonEmptyPlant(scar);

function judge(raw: unknown, at: number, bedrock: Bedrock, own: readonly string[]): ScarRow {
  const scar = isRecord(raw) ? raw : {}, id = said(scar['id']) || `row ${at + 1}`, title = said(scar['title']);
  const row = (verdict: ScarVerdict, why: string, more: Partial<ScarRow> = {}): ScarRow =>
    ({ id, verdict, rating: null, universalClass: null, classFrom: null, guard: null, hasRule: false, bringsRule: false, why, ...more });
  if (said(scar['id']) === '' || title === '') return row('malformed', 'it has no id or no title');
  const declared = scar['universalClass'];
  if (declared !== undefined && !CLASS_ID.test(said(declared))) return row('malformed', 'universalClass must be two or more words, kebab-case');
  const bringsRule = scar['universalRule'] !== undefined;
  if (bringsRule && declared === undefined) return row('malformed', 'universalRule needs a universalClass, which names the mistake');
  if (scar['own'] !== undefined && typeof scar['own'] !== 'boolean') return row('malformed', '`own` is true or false');
  if (scar['own'] === true) {
    return declared === undefined ? row('local', "it says itself that it is this repo's own business")
      : row('malformed', 'it cannot be this repo\'s own and have a universalClass');
  }
  const severity = (said(scar['severity']) || said(scar['priority'])).toLowerCase().replaceAll(/[\s_-]/g, '');
  const known = UNIVERSAL_CLASSES.find((c) => (declared === undefined ? c.title.test(title) : c.id === said(declared)));
  const cls = declared === undefined ? known?.id ?? null : said(declared);
  const classFrom = cls === null ? null : declared === undefined ? 'title' : 'declared';
  const its = { universalClass: cls, classFrom, hasRule: bringsRule || known?.rule !== undefined, bringsRule } as const;
  const linked = said(scar['astGrepRule']);
  const guard = bedrock.ruleIds.includes(linked) ? linked : cls === null ? null : guardOf(cls, bedrock);
  const proven = severity === '' && isProvenProductionScar(scar);
  if (guard !== null) {
    const rating: ScarRating = severity !== '' ? (HIGH.has(severity) ? 'high' : 'minor') : proven ? 'proven-scar' : null;
    return row('guarded', `${guard} guards it`, { ...its, guard, rating });
  }
  if (bringsRule) {
    const rated = severity === '' ? null : HIGH.has(severity) ? 'high' : 'minor';
    return row('promote', `nothing guards ${said(declared)} yet, and it brings its rule`, { ...its, rating: rated });
  }
  if (severity !== '' && !HIGH.has(severity)) return row('minor', `its severity is ${severity}`, { ...its, rating: 'minor' });
  const file = plantedIn(scar);
  // No severity: verified production scars (machineGuard + plant) count as proven high-priority;
  // otherwise the repo's own folders and planted file are required to rate the row.
  const unread = severity === '' && !proven && (own.length === 0 || file === '');
  if (unread) return row('unrated', 'it says no severity, and no own folders or planted file say whose it is', { ...its, rating: 'unrated' });
  const rating: ScarRating = severity !== '' ? 'high' : proven ? 'proven-scar' : 'own-folder';
  if (cls !== null) {
    return row('promote', proven ? `proven-scar: nothing guards ${cls} yet` : `nothing guards ${cls} yet`, { ...its, rating });
  }
  const mine = own.find((prefix) => file.startsWith(prefix));
  if (mine !== undefined) return row('local', `its planted edit is in ${mine}, the repo's own business`, { ...its, rating });
  if (proven) {
    const where = file !== '' ? file : 'repo';
    const why = `proven-scar: planted edit in ${where} has machineGuard ${said(scar['machineGuard'])}; review for a check any app needs`;
    return row('candidate', why, { ...its, rating });
  }
  return own.length > 0 && file !== ''
    ? row('candidate', `its planted edit is in ${file}, outside the repo's own folders: read it for a check any app needs`, { ...its, rating })
    : row('local', 'no universal class is declared, and its title fits none', { ...its, rating });
}

/** `scars` is the parsed SCARS.json: `{ scars: [...], own?: [...] }` or a plain list. `own`: more path prefixes, from the caller. */
export function scanScarsForPromotion(scars: unknown, bedrock: Bedrock, own: readonly string[] = []): Parsed<readonly ScarRow[]> {
  const list = isRecord(scars) ? scars['scars'] : scars;
  if (!Array.isArray(list)) return err('SCARS.json has no list of scars');
  if (bedrock.ruleIds.length === 0) return err('no Bedrock rules were read: every scar would look unguarded');
  const declared = isRecord(scars) && scars['own'] !== undefined ? scars['own'] : [];
  if (!Array.isArray(declared) || !declared.every((p) => said(p) !== '')) return err('`own` must be a list of path prefixes');
  // An empty prefix would make every scar the repo's own.
  const mine = [...declared.map(said), ...own.map(said)].filter((p) => p !== '');
  return ok(list.map((raw: unknown, i) => judge(raw, i, bedrock, mine)));
}
