// drills: a repo that keeps passwords or takes payments must have something that tries to get round them on the running program.
// Naming the command in a README changes nothing (S19-057), and an agent told to set it up, or to correct what it set up, gives up (S19-059). So this
// needs nothing: it finds out by trying how the program is used, and writes no file.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { findSite } from './find-site.ts';
import { drillCli, formatDrill } from './lib/drill-cli.ts';
import type { DrillReport } from './lib/drill-cli.ts';
import type { Code } from './lib/read-code.ts';
import { changedSince, install } from './lib/since.ts';
import { isShop, payDrill } from './pay-drill.ts';
import { isKeeper, repeatDrill } from './repeat-drill.ts';
import { IN, isSite, isSiteFile, signInDrill, siteOf } from './sign-in-drill.ts';

/** What a report says when the drill never got as far as trying to get in. */
const STARTS = 'it starts', UNTRIED: ReadonlySet<string> = new Set([STARTS, IN]);
const EXAMPLES = join(import.meta.dirname, 'fixtures');
/** `none`: no page was found where the thing is done, and why. */
interface Tried extends DrillReport { readonly pages: string; readonly none?: string }
export interface Drill {
  /** The file in the repo that describes its program to the drill. */
  readonly file: string;
  /** What a line of code looks like that calls for it. */
  readonly sign: RegExp;
  readonly does: string;
  /** What stands in code where the thing itself is done, so that nobody can say it is not done there. */
  readonly door: RegExp;
  /** What shows a sign-in even when no hashing library is used (plain-text passwords). */
  readonly plain?: RegExp;
  /** What stands in code that has to do with it: a change to that is a reason to try it again. */
  readonly near: RegExp;
  /** Who asks for this, when nobody wrote it in the ticket. */
  readonly asks?: string;
  /** Runs it on a file that somebody wrote. */
  readonly run: (args: readonly string[]) => Promise<number>;
  /** Runs it on a repo as it is. Without it a repo hears what is missing and stays green: a red that asks for more than mending the program makes an
   * agent let go of everything (S19-059). */
  readonly here?: (repo: Repo) => Promise<Tried>;
}
interface Repo {
  readonly root: string; readonly code: Code; readonly tests: Code;
  /** What somebody wrote in the drill's file, and where that is. */
  readonly known: Readonly<Record<string, unknown>>; readonly file: string;
  /** Whether its code, or somebody in that file, says that the thing is done here. Otherwise finding no page for it means that nothing is wrong. */
  readonly sure: boolean;
  /** Whether a page in code is named like a sign-in door. */
  readonly named?: boolean;
}
const WHERE = "export default { start: 'node src/server.js', settings: ({ port, home, mail, folder }) => ({ PORT: port, DB_FILE: `${folder}/a.db` }) }";
/** What somebody wrote down goes before what was found, except a reason to leave something out: agents wrote those for what was simply wrong (S19-059). */
async function signInHere({ root, code, tests, known, file, sure, named = false }: Repo): Promise<Tried> {
  const { elsewhere: _, ...own } = known;
  try {
    const { site, pages, able } = await findSite(code, tests, startOf(root), root, own);
    if (!able && !sure) return { pages, results: [], none: 'no page was found where somebody signs in' };
    const elsewhere = Object.fromEntries(Object.entries(site.elsewhere ?? {}).filter(([part]) => !(part in own)));
    return { ...await signInDrill(siteOf({ ...site, ...own, elsewhere, file }, root)), pages };
  } catch (e) {
    const got = e instanceof Error ? e.message : String(e);
    const why = named ? 'the program did not start' : 'no page is named like one where somebody signs in';
    if (!sure) return { pages: '', results: [], none: `${why}, and ${got.split('\n')[0] ?? ''}` };
    return { pages: 'nothing yet', results: [{
      name: STARTS, about: 'the program is started for the drill', ok: false, expected: 'it answers', got,
      mend: `Mend the program, or say in ${file}: how it starts: ${WHERE}. Where nobody signs in: export const none = 'why'`,
    }] };
  }
}

export const DRILLS: Readonly<Record<'sign-in' | 'pay' | 'repeat', Drill>> = {
  'sign-in': {
    file: 'drills/sign-in.mjs',
    // The word passport alone is also a picture, or what somebody travels with: only the package of that name counts.
    sign: new RegExp(String.raw`\b(?:scrypt|bcrypt|argon2|pbkdf2)(?:\b|Sync\b|js\b|id\b|_)|['"](?:better-auth|next-auth|lucia|@auth/[\w-]+)(?:/[\w/-]+)?['"]`
      + String.raw`|(?:from|require\(|import)\s*['"]passport['"]`),
    does: 'keeps passwords',
    door: /['"`][\w/.-]*\/(?:log-?in|sign-?in|sign-?up|register|sessions?|accounts?)\b|['"](?:better-auth|next-auth|lucia|passport)['"/]/i,
    plain: /passw/i,
    near: /passw|session|cookie|forgot|log-?(?:in|out)|sign-?(?:in|up|out)|forwarded-for|throttl|rate-?limit|attempts/i,
    asks: 'OWASP asks this of every site that keeps passwords (ASVS 5.0), also where a ticket does not mention it.',
    run: (args) => drillCli({
      name: 'sign-in-drill', kind: 'site', example: join(EXAMPLES, 'sign-in-site/drill.mjs'),
      needs: "home and start: 'what you type to start it', and the functions signUp, signIn, signOut and whoAmI", is: (v) => isSite(v) || isSiteFile(v),
      drill: (site) => signInDrill(isSiteFile(site) ? siteOf(site, process.cwd()) : site),
    }, args),
    here: signInHere,
  },
  pay: {
    file: 'drills/pay.mjs',
    sign: /(?:from|require\()\s*['"]stripe['"]|^\s*import stripe\b|\bapi\.stripe\.com\b/,
    does: 'takes payments, and nothing here pays, fails to pay and asks for the money back',
    door: /checkout|payment_?intent|refund/i,
    near: /stripe|checkout|payment|refund|webhook/i,
    run: (args) => drillCli({
      name: 'pay-drill', kind: 'shop', example: join(EXAMPLES, 'pay-shop/drill.mjs'),
      needs: 'webhook, states { waiting, paid, cancelled }, start, order and look', is: isShop,
      drill: async (shop) => ({ results: await payDrill(shop) }),
    }, args),
  },
  repeat: {
    file: 'drills/repeat.mjs',
    sign: /idempotency[-_]?key/i,
    does: 'takes a request once, and nothing here sends one twice',
    door: /idempotency[-_]?key/i,
    near: /idempoten|dedup|request_?(?:id|key)/i,
    run: (args) => drillCli({
      name: 'repeat-drill', kind: 'program', example: join(EXAMPLES, 'repeat-site/drill.mjs'),
      needs: "start: 'what you type to start it', and the functions enter, make and list", is: isKeeper,
      drill: (keeper) => repeatDrill(keeper, process.cwd()),
    }, args),
  },
};

const CODE = /\.(?:[cm]?[jt]sx?|py)$/;
const ASIDE = /(?:^|\/)(?:tests?|__tests__|fixtures|drills|docs|examples?|vendor|node_modules|\.[\w-]+)\/|\.(?:test|spec|min|d)\.[cm]?[jt]sx?$/;
const TEST = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/, COMMENT = /^\s*(?:\/\/|\*|\/\*|#)/, BIG = 1_000_000;

/** The first line of the repo's own code that calls for this drill, as `file:line`. Tests, examples and comments do not. */
export function sees(files: Code, sign: RegExp): string | null {
  for (const [file, text] of files) {
    if (!CODE.test(file) || ASIDE.test(file) || !sign.test(text)) continue;
    const at = text.split('\n').findIndex((line) => sign.test(line) && !COMMENT.test(line));
    if (at >= 0) return `${file}:${at + 1}`;
  }
  return null;
}

/** Everything in a repo that git does not ignore, also what is not committed yet: its own code, and the tests of it. */
function codeOf(folder: string): { readonly code: Code; readonly tests: Code } {
  const listed = spawnSync('git', ['ls-files', '-coz', '--exclude-standard'], { cwd: folder, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error(`${folder} is not a git repo`);
  const files = listed.stdout.split('\0').filter((f) => CODE.test(f) && (!ASIDE.test(f) || TEST.test(f)));
  const read = files.flatMap((f): Code => {
    const at = statSync(join(folder, f), { throwIfNoEntry: false });
    return at?.isFile() === true && at.size < BIG ? [[f, readFileSync(join(folder, f), 'utf8')]] : [];
  });
  return { code: read.filter(([f]) => !ASIDE.test(f)), tests: read.filter(([f]) => ASIDE.test(f)) };
}

/** What somebody types to start the program, when its package.json says so. */
function startOf(root: string): string | undefined {
  const file = join(root, 'package.json'), said = existsSync(file) ? parseJson(readFileSync(file, 'utf8')) : {};
  const scripts = isRecord(said) ? said['scripts'] : undefined;
  return isRecord(scripts) && typeof scripts['start'] === 'string' ? 'npm start' : undefined;
}

/** What a repo's own file for a drill says: what is different about its program, or why it needs none: `export const none = '…'`. */
async function saidIn(path: string): Promise<{ readonly known: Readonly<Record<string, unknown>>; readonly none: string | null }> {
  const said: unknown = existsSync(path) ? await import(pathToFileURL(path).href) : {}, all = isRecord(said) ? said : {}, { default: known, none } = all;
  return { known: isRecord(known) ? known : {}, none: typeof none === 'string' && none.trim() !== '' ? none : null };
}

/** A warning on the page of the pull request: GitHub shows a line that starts like this. */
const notTried = (name: string, why: string): string => `::warning title=siso drills::${name} was not tried: ${why.split('\n')[0] ?? ''}`;

/** Runs every drill this repo needs. 0: all right, or none needed. 1: something is wrong.
 *
 * With `since`, the commit that a pull request leaves from, nobody has asked for it: the check that every repo gets does. Then it runs only when the
 * change touches such code, and what it cannot try is a warning. A program that cannot be started there says nothing about who gets in. */
export async function drills(folder: string, say: (line: string) => void, since?: string): Promise<number> {
  const root = resolve(folder), { code, tests } = codeOf(root), red: string[] = [], missed: string[] = [];
  let ran = 0;
  const touched = since === undefined ? null : changedSince(root, since);
  const untried = (name: string, why: string): void => { missed.push(name); say(notTried(name, why)); };
  for (const [name, d] of Object.entries(DRILLS)) {
    const file = join(root, d.file), seen = sees(code, d.sign), { known, none } = await saidIn(file), door = sees(code, d.door);
    const plain = seen === null && door !== null && d.plain !== undefined && sees(code, d.plain) !== null ? door : null;
    const found = seen ?? plain;
    if (found === null && !existsSync(file)) continue;
    // A reason counts only where the code has no such door.
    if (none !== null && door === null) { say(`${name}: not needed. ${d.file} says: ${none}`); continue; }
    if (none !== null) say(`${name}: ${d.file} says that nobody needs it, but ${String(door)} does.`);
    if (touched !== null) {
      const near = code.some(([f, text]) => touched.includes(f) && [d.sign, d.door, d.near].some((r) => r.test(text)));
      if (!near) { say(`${name}: this change does not touch it`); continue; }
      const why = install(root);
      if (why !== null) { untried(name, why); continue; }
    }
    if (d.here === undefined) {
      if (existsSync(file)) { ran += 1; if (await d.run([file]) !== 0) red.push(name); } else say(`${name}: ${found} ${d.does}. See \`siso ${name}-drill\``);
      continue;
    }
    const sure = (seen !== null && door !== null) || existsSync(file);
    const { pages, none: nowhere, ...report } = await d.here({ root, code, tests, known, file, sure, named: door !== null });
    if (nowhere !== undefined) {
      say(`${name}: ${found ?? d.file} looks as if it ${d.does}, but ${nowhere}. If it is done here, say how in ${d.file}`);
      continue;
    }
    say(`${name}: ${found ?? d.file} ${d.does}, so this starts the program and tries to get in without one. It uses ${pages}`);
    say(formatDrill(`${name}-drill`, report).trimEnd());
    const wrong = report.results.filter((r) => !r.ok), lost = wrong.find((r) => UNTRIED.has(r.name));
    if (touched !== null && lost !== undefined) { untried(name, String(lost.got)); continue; }
    ran += 1;
    red.push(...wrong.map((r) => r.name));
    if (d.asks !== undefined && report.results.some((r) => !r.ok)) say(d.asks);
  }
  // Told to report what is left, five agents of five reported it and stopped (S19-059).
  const right = missed.length > 0 ? `drills: nothing wrong was found, and nobody tried: ${missed.join(', ')}`
    : ran === 0 ? 'drills: no drill ran' : 'drills: nothing left to do';
  say(red.length === 0 ? right : `drills: red until the program does these right: ${red.join(', ')}. Mend them all, and run this again`);
  return red.length === 0 ? 0 : 1;
}

/** The exit code when it could not run at all. */
function fellOver(why: string, since: string | undefined, say: (line: string) => void, warn: (line: string) => void): number {
  // A drill that falls over by itself says nothing about somebody's change, and it must not hold up every repo at once.
  if (since !== undefined) { say(notTried('this change', why)); return 0; }
  warn(`siso drills: ${why}`);
  return 2;
}

/** `siso drills`: gives its exit code. `warn` gets what goes to stderr. */
export async function drillsCli(args: readonly string[], say: (line: string) => void, warn: (line: string) => void): Promise<number> {
  const { values: { since }, positionals: [folder = '.'] } = parseArgs({ args: [...args], options: { since: { type: 'string' } }, allowPositionals: true });
  return drills(folder, say, since).catch((e: unknown) => fellOver(e instanceof Error ? e.message : String(e), since, say, warn));
}
