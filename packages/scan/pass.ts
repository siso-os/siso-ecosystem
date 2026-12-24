// What the engine (packages/engine, `onepass gates`) says of each file: it reads, blanks and parses a file once and answers every gate
// from that. The words the rules look for go in as data. No engine is an error: there is no second reader that could say "clean".
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { onePass, type OnePass } from '../engine/index.ts';
import type { FileFacts, ScanSpec } from './facts.ts';
import { requiredRuns } from './literals.ts';

/**
 * One file and what is asked about it, a letter each: 1 the scan's facts, t for a test file, p for a pure one, c with the retired claims;
 * 2 the rules about one file, k for one of the core layer; l the live hosts; o whether ast-grep and oxlint may have something to say.
 */
export interface Ask { readonly path: string; readonly kind: string; readonly has: string }
type Told = Partial<Omit<FileFacts, 'path' | 'isTest' | 'claimHits' | 'text'>>;
/** One line of its answer; what is empty is left out. */
/** A finding in ast-grep's own words. */
export interface Hit { readonly ruleId: string; readonly line: number; readonly severity: string; readonly message: string; readonly note: string }

export interface Said extends Told {
  readonly path: string; readonly error?: true;
  /** Claims of the spec, by place in its list, that this text may repeat. */ readonly claims?: readonly number[];
  readonly rules?: readonly { readonly rule: string; readonly line: number; readonly detail: string }[];
  /** Import and export lines: name of the file, line, names, everything, types only. */
  readonly takes?: readonly (readonly [string, number, readonly string[], boolean, boolean])[];
  readonly gives?: readonly (readonly [string, number])[];
  readonly hooks?: true; readonly lexer?: number; readonly numbers?: true;
  /** Comment lines that waive something. */ readonly waivers?: readonly (readonly [number, string])[];
  /** Line, and which live host. */ readonly live?: readonly (readonly [number, number])[];
  /** Read whole: ast-grep says `hits` of it and no more, and oxlint (`ox`) nothing. */ readonly hits?: readonly Hit[];
  /** ast-grep also has something to say of an ast-grep-ignore comment. */ readonly remark?: true;
  readonly sg?: true; readonly ox?: true;
}
const isSaid = (v: unknown): v is Said => isRecord(v) && typeof v['path'] === 'string';

export const NO_WORDS: ScanSpec = {
  testPattern: '(?!)', bundleBytes: 0, maxTextBytes: 0, pureGlobs: [], keepTextKinds: [], claims: [], claimSkip: [],
  money: { words: [], notAmountWords: [], exemptMarker: '\0' }, roles: { identifierWords: [], names: [], calls: [], exemptMarker: '\0' },
  flaky: { fakeClockMarkers: [], sleepMinMs: 0 }, secrets: { allowMarker: '\0', realCreators: null },
};
/** `workerRole` and `aria-role` are no authorization. */
const NOT_AUTH = ['worker', 'node', 'replica', 'cluster', 'host', 'pod', 'relay', 'aria', 'slot', 'html', 'dom',
  'element', 'button', 'input', 'server', 'broker', 'peer'];
/** Bits a character: 24 of base64 carry at most 4.58 and hex at most 4, so a floor above those sees neither. */
const SECRET_BITS = 3.5;
const lower = (words: readonly string[]): string[] => words.map((w) => w.toLowerCase());
/** Its regexes know no lookaround and no back-reference; what it cannot search for it hands back for every text with the words in it. */
const loose = (wrong: string): string => (/\\[WSDB1-9]|\(\?/.test(wrong) ? '' : `(?i)${wrong.replaceAll('\\b', '')}`);

function wordsFor(spec: ScanSpec, hosts: readonly string[], rules: string): unknown {
  const { money, roles, flaky, secrets, claims } = spec;
  const flags = roles.names.map((n) => `is${n.replace(/[^A-Za-z0-9]/g, '')}`).filter((n) => n.length > 2);
  const cases = (w: string): string[] => [w, w.charAt(0).toUpperCase() + w.slice(1), w.toUpperCase()];
  return {
    bundle_bytes: spec.bundleBytes, max_text_bytes: spec.maxTextBytes, sleep_min_ms: flaky.sleepMinMs, fake_clocks: flaky.fakeClockMarkers,
    money: money.words, not_amount: money.notAmountWords, money_marker: money.exemptMarker,
    role_words: lower(roles.identifierWords), role_names: lower(roles.names), role_calls: roles.calls, role_is: flags,
    role_hints: [...new Set([...roles.identifierWords, ...roles.calls, ...flags].flatMap(cases))],
    role_marker: roles.exemptMarker, role_not: NOT_AUTH, secret_bits: SECRET_BITS,
    secret_marker: secrets.allowMarker, creator_salt: secrets.realCreators?.salt ?? '', creators: secrets.realCreators?.hashes ?? [],
    creators_everywhere: secrets.realCreators?.allFiles === true,
    claims: claims.map((c) => requiredRuns(c.wrong) ?? []), loose: claims.map((c) => loose(c.wrong)), hosts: lower(hosts), rules,
  };
}

const KIT = fileURLToPath(new URL('../../', import.meta.url));
/** Nothing was checked, so nothing is green. */
export class NoEngine extends Error {}
let engine: Promise<OnePass> | null = null;
async function program(): Promise<string> {
  const got = await (engine ??= onePass(KIT, null));
  if ('bin' in got) return got.bin;
  throw new NoEngine(got.stale ? `the kit's engine cannot be used: ${got.why}. That is the kit, not your code. See: node ${KIT}bin/siso-one-pass.ts why`
    : `this machine has no engine: ${got.why}. That is the machine, not your code. Mend it: cd ${KIT} && node bin/siso-one-pass.ts fetch`);
}

export interface PassInput {
  readonly root: string; readonly asks: readonly Ask[]; readonly spec: ScanSpec;
  readonly hosts?: readonly string[];
  /** A folder of ast-grep rules, for the letter o; without one every file is ast-grep's to read. */
  readonly rules?: string;
  /** The engine to ask (default: the pinned one of this kit). */ readonly bin?: string;
}
/** Every file's answer. It throws when the engine does not finish, or leaves a file out. */
export async function pass({ root, asks, spec, hosts = [], rules = '', bin: given }: PassInput): Promise<Map<string, Said>> {
  const out = new Map<string, Said>();
  if (asks.length === 0) return out;
  const odd = asks.find((a) => /[\r\n]/.test(a.path));
  if (odd) throw new Error(`a file name with a line break in it: ${JSON.stringify(odd.path)}`);
  const bin = given ?? await program(), dir = mkdtempSync(join(tmpdir(), 'gates-pass-'));
  try {
    const words = join(dir, 'words.json'), list = join(dir, 'list');
    writeFileSync(words, JSON.stringify(wordsFor(spec, hosts, rules)));
    writeFileSync(list, asks.map((a) => `${a.has} ${a.kind} ${a.path}`).join('\n'));
    const text = await run(bin, ['gates', words, list], root);
    for (const line of text.split('\n')) {
      if (line === '') continue;
      const said = parseJson(line);
      if (!isSaid(said)) throw new Error(`the engine said something odd: ${line.slice(0, 120)}`);
      out.set(said.path, said);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const missing = asks.find((a) => !out.has(a.path));
  if (missing) throw new Error(`the engine said nothing of ${missing.path}`);
  return out;
}

function run(bin: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((res, rej) => {
    const child = spawn(bin, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', rej);
    child.on('close', (code, sig) => {
      if (code === 0) res(Buffer.concat(out).toString('utf8'));
      else rej(new Error(`the engine failed (${sig ?? `exit ${String(code)}`}): ${Buffer.concat(err).toString('utf8').trim().slice(0, 300)}`));
    });
  });
}
