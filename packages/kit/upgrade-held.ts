// The findings a newer Bedrock brings to code nobody touched, held in gates.upgrade.json, which only shrinks.
// A release adds checks. On a repo that was green they hit old code, and the whole upgrade then waited until every old line was
// mended: the repo stayed on old checks, with none of the new ones guarding its new code (30 Dec 2026).
//   `siso-kit.ts upgraded . --capture` writes the list in the change that moves kit.lock; `siso deliver` runs it by itself.
//   `siso-kit.ts upgraded . --lower`   takes off what was mended. What is on the list and gone is red until then.
// An entry is one finding on one line's own text, so an edited line is judged as new. Against the trunk, an entry may appear
// only where kit.lock names another Bedrock and its file is byte for byte the trunk's: a fault this change writes is never held.
// Some findings are never held, whoever wrote them: see NEVER. No trunk to compare with is red too, never a pass.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { field, parseJson, readJsonOrNull, strings } from '../contract/contract.api.ts';
import type { V2Finding as Finding } from '../gates/index.ts';

export const UPGRADE_HELD = 'gates.upgrade.json';
const UPGRADE_HELD_SCHEMA = 'siso.upgrade-held/1';
export const CAPTURE = 'node .agents/siso-kit.ts upgraded . --capture';
const LOCK = 'kit.lock', LOWER = 'node .agents/siso-kit.ts upgraded . --lower';
/** Families that are never held. A leak, money or a way in does not get safer by being old, and a check that did not run or an
 *  enforcement file that moved says nothing about old code. Any other family may be: a release's new ones have no list to be on. */
const NEVER = new Set(['secret', 'live', 'money', 'security', 'roles', 'identity', 'pii', 'exemptions', 'suppress', 'config', 'kit', 'law', 'locks', 'lint',
  'workflow', 'teeth', 'scars', 'scar', 'tool', 'typecheck', 'migrations', 'held', 'upgrade-held', 'laid', 'arrived', 'anchor-lock']);
const NEVER_GOLD = /^gold\/(?:tool-problem|not-configured|license|sql-guard|roles|ci)/;
export const mayHoldOnUpgrade = (rule: string): boolean => !NEVER.has(rule.split('/')[0] ?? '') && !NEVER_GOLD.test(rule);

const problem = (rule: string, file: string, message: string, fix: string): Finding =>
  ({ gate: 'kit', rule: `upgrade-held/${rule}`, file, line: 1, message, fix, see: 'packages/kit/upgrade-held.ts', severity: 'error', kind: 'safety' });
const some = (all: readonly string[]): string => all.slice(0, 5).join(', ') + (all.length > 5 ? ` and ${all.length - 5} more` : '');

interface Git { (...args: string[]): string | null }
const gitIn = (repo: string): Git => (...args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

function readEntries(text: string): string[] {
  const raw = parseJson(text), entries = field(raw, 'entries');
  if (field(raw, 'schema') !== UPGRADE_HELD_SCHEMA || !Array.isArray(entries)) throw new Error(`not a ${UPGRADE_HELD_SCHEMA} list`);
  return entries.map((e) => {
    if (typeof e !== 'string' || !/^[\w./-]+\|[^|]+\|[0-9a-f]{12}$/.test(e)) throw new Error(`"${String(e).slice(0, 80)}" is not rule|file|hash`);
    return e;
  });
}
/** The entries of `a` that `b` has no match for; the same entry twice needs a match twice. */
function beyond(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const e of b) left.set(e, (left.get(e) ?? 0) + 1);
  return a.filter((e) => { const n = left.get(e) ?? 0; if (n > 0) left.set(e, n - 1); return n === 0; });
}
const fileOf = (entry: string): string => entry.split('|')[1] ?? '';

interface Trunk { readonly pin: string; readonly entries: readonly string[]; readonly same: (file: string) => boolean }
const pinOf = (lock: unknown): string => [field(lock, 'kitVersion'), field(lock, 'bedrockRef')].map(String).join('@');
/** Where this change left each trunk. On the trunk itself it is HEAD, or the commit before it once HEAD `holds` this change. */
function trunkPoints(repo: string, holds: (git: Git) => boolean): readonly Trunk[] | string {
  const git = gitIn(repo), head = git('rev-parse', '-q', '--verify', 'HEAD^{commit}')?.trim();
  if (head === undefined) return 'this folder has no git commit';
  const named = strings(field(readJsonOrNull(join(repo, 'gates.config.json')), 'trunks'));
  const at = (git('remote') ?? '').split('\n').includes('origin') ? 'refs/remotes/origin/' : 'refs/heads/';
  const names = (named.length ? named : ['main']).map((t) => at + t);
  const refs = names.filter((r) => git('rev-parse', '-q', '--verify', `${r}^{commit}`) !== null);
  if (refs.length === 0) return `${names.join(', ')} is not in this clone`;
  const points = new Map<string, Trunk>();
  for (const ref of refs) {
    let base = git('merge-base', 'HEAD', ref)?.trim();
    if (!base) return `this clone is too shallow to find where HEAD left ${ref}`;
    const landed = base === head && holds(git);
    if (landed) {
      // `cat-file` names the parent even where a shallow clone cut it off; a first commit really has none.
      const parent = /^parent ([0-9a-f]+)$/m.exec((git('cat-file', 'commit', head) ?? '').split('\n\n')[0] ?? '')?.[1];
      if (parent === undefined) return 'the first commit already holds a list, and no Bedrock upgrade came before it';
      if (git('cat-file', '-e', `${parent}^{commit}`) === null) return 'this clone is too shallow to see the commit before HEAD';
      base = parent;
    }
    const was = base, list = git('show', `${was}:${UPGRADE_HELD}`);
    try {
      points.set(was, { pin: pinOf(parseJson(git('show', `${was}:${LOCK}`) ?? '{}')), entries: list === null ? [] : readEntries(list),
        same: (file) => {
          const there = git('rev-parse', '-q', '--verify', `${was}:${file}`)?.trim();
          // Once HEAD is the upgrade, what the upgrade touched is read from HEAD: an edit made since then is a later change.
          return there !== undefined && there === (landed ? git('rev-parse', '-q', '--verify', `HEAD:${file}`) : git('hash-object', '--', file))?.trim();
        } });
    } catch (e) { return `${LOCK} or ${UPGRADE_HELD} at ${was.slice(0, 12)} cannot be read (${e instanceof Error ? e.message : String(e)})`; }
  }
  return [...points.values()];
}
const noBase = (why: string): Finding => problem('no-base', UPGRADE_HELD, `${why}, so nothing shows that the list did not grow.`,
  'fetch the trunk with its history (git fetch --unshallow origin, or fetch-depth: 0 in CI) and run again.');

/** One finding as `rule|file|hash of the line it is on`, or null where it may not be held or stands on no line of a file. */
function entryMaker(repo: string): (f: Finding) => string | null {
  const texts = new Map<string, readonly string[] | null>();
  const linesOf = (file: string): readonly string[] | null => {
    const had = texts.get(file);
    if (had !== undefined) return had;
    const at = join(repo, file), lines = existsSync(at) && statSync(at).isFile() ? readFileSync(at, 'utf8').split('\n') : null;
    texts.set(file, lines);
    return lines;
  };
  return (f) => {
    const line = mayHoldOnUpgrade(f.rule) && !f.file.includes('|') ? linesOf(f.file)?.[Math.max(1, f.line) - 1] : undefined;
    return line === undefined ? null : `${f.rule}|${f.file}|${createHash('sha256').update(line.trim()).digest('hex').slice(0, 12)}`;
  };
}

export interface UpgradeHeld { readonly findings: Finding[]; readonly problems: Finding[]; readonly held: number; readonly lines: readonly string[] }
/** Takes the held findings out and counts them. Without a list it changes nothing. */
export function applyUpgradeHeld(repo: string, findings: readonly Finding[]): UpgradeHeld {
  const at = join(repo, UPGRADE_HELD), none = { findings: [...findings], held: 0, lines: [] };
  if (!existsSync(at)) return { ...none, problems: [] };
  const text = readFileSync(at, 'utf8');
  let list: string[];
  try { list = readEntries(text); } catch (e) {
    const why = `${UPGRADE_HELD}: ${e instanceof Error ? e.message : String(e)}.`;
    return { ...none, problems: [problem('invalid', UPGRADE_HELD, why, 'restore it from the trunk.')] };
  }
  const committed = (git: Git): boolean => [UPGRADE_HELD, LOCK].every((f) => git('show', `HEAD:${f}`) === readFileSync(join(repo, f), 'utf8'));
  const trunks = trunkPoints(repo, committed);
  if (typeof trunks === 'string') return { ...none, problems: [noBase(trunks)] };
  const pin = pinOf(readJsonOrNull(join(repo, LOCK))), grown = new Set<string>();
  for (const t of trunks) for (const e of beyond(list, t.entries)) if (t.pin === pin || !t.same(fileOf(e))) grown.add(e);
  const problems = grown.size === 0 ? [] : [problem('raised', UPGRADE_HELD,
    `the list grew by ${grown.size} that no Bedrock upgrade brought to untouched code: `
      + `${some([...grown].map((e) => e.replace(/\|[^|]*$/, '').replace('|', ' ')))}.`,
    'mend those findings and restore the list from the trunk; it only goes down. A file the upgrade itself edits is judged whole.')];
  const usable = list.filter((e) => !grown.has(e)), entry = entryMaker(repo), left = new Map<string, number>();
  for (const e of usable) left.set(e, (left.get(e) ?? 0) + 1);
  const kept = findings.filter((f) => {
    const e = entry(f), n = e === null ? 0 : left.get(e) ?? 0;
    if (e !== null && n > 0) left.set(e, n - 1);
    return n === 0;
  });
  const gone = [...left].filter(([, n]) => n > 0).map(([e]) => `${e.split('|')[0] ?? ''} ${fileOf(e)}`), held = findings.length - kept.length;
  if (gone.length > 0) problems.push(problem('lower', UPGRADE_HELD,
    `${gone.length} held finding(s) are mended or moved: ${some(gone)}.`, `take them off: ${LOWER}`));
  const line = `upgrade: ${held} finding(s) a newer Bedrock brought to old code, on ${UPGRADE_HELD}, which only goes down`;
  return { findings: kept, problems, held, lines: held ? [line] : [] };
}

/** `siso-kit.ts upgraded <dir> --capture|--lower`. `raw` runs doctor without this list; `mark` puts in kit.lock whether there is one,
 *  so that CI fetches the history the list is compared with. Exit 0 written or nothing to do, 1 refused, 2 usage. */
export async function upgradedMain(
  repo: string, mode: string | undefined, raw: () => Promise<readonly Finding[]>, mark: (listed: boolean) => void,
): Promise<number> {
  const say = (line: string): void => { process.stdout.write(`upgraded: ${line}\n`); };
  if (mode !== '--capture' && mode !== '--lower') { process.stderr.write('usage: siso-kit.ts upgraded <dir> --capture|--lower\n'); return 2; }
  const at = join(repo, UPGRADE_HELD), text = existsSync(at) ? readFileSync(at, 'utf8') : null;
  let list: string[];
  try { list = text === null ? [] : readEntries(text); } catch (e) { say(`refused: ${UPGRADE_HELD}: ${e instanceof Error ? e.message : String(e)}`); return 1; }
  const trunks = mode === '--capture' ? trunkPoints(repo, () => false) : [];
  if (typeof trunks === 'string') { say(`refused: ${trunks}`); return 1; }
  const pin = pinOf(readJsonOrNull(join(repo, LOCK)));
  if (trunks.some((t) => t.pin === pin)) { say(`refused: ${LOCK} names the trunk's own Bedrock (${pin}); only an upgrade brings findings to hold`); return 1; }
  const all = await raw(), failed = all.filter((f) => f.rule.startsWith('tool/') || f.rule === 'gold/tool-problem');
  if (failed.length) { say(`refused: a check did not run, so its findings are unknown: ${some(failed.map((f) => f.message))}`); return 1; }
  const entry = entryMaker(repo), live = all.flatMap((f) => { const e = entry(f); return e === null ? [] : [e]; });
  const fresh = beyond(live, list), kept = beyond(live, fresh);
  const took = mode === '--lower' ? [] : fresh.filter((e) => trunks.every((t) => t.same(fileOf(e))));
  const next = [...kept, ...took].toSorted();
  if (next.length === 0) rmSync(at, { force: true });
  else writeFileSync(at, `${JSON.stringify({ schema: UPGRADE_HELD_SCHEMA, entries: next }, null, 2)}\n`);
  mark(next.length > 0);
  say(next.length === 0 ? 'nothing to hold'
    : `${next.length} held in ${UPGRADE_HELD} (${took.length} new, ${list.length - kept.length} taken off); commit it with ${LOCK}`);
  const open = new Map<string, number>(), holds = new Set(next);
  for (const f of all) { const e = entry(f); if (e === null || !holds.has(e)) open.set(f.rule, (open.get(f.rule) ?? 0) + 1); }
  if (open.size) say(`not held, mend these: ${[...open].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([rule, n]) => `${rule} ${n}`).join(', ')}`);
  return 0;
}
