// siso-vault find: what we already looked at and parked, out of the local revisit ledger. It reads two files and calls nobody.
//   siso-vault find [words...] [--trigger T] [--status S] [--platform P] [--ledger FILE] [--json]
// Each word asked for must begin a word of the item; --trigger, --status and --platform narrow it further. disambiguations.json
// beside the ledger names the repos that share a name: a search that meets such a name says so.
// Exit 0 with hits or without, 1 when a file cannot be read or is not what it should be, 2 wrong use.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, textOf } from '../../contract/contract.api.ts';

export interface VaultItem {
  readonly id: string; readonly name: string; readonly url: string; readonly license: string; readonly status: string; readonly why: string;
  readonly triggers: readonly string[]; readonly tags: readonly string[]; readonly replaces: readonly string[]; readonly platforms: readonly string[];
}
/** Repos that share one name. */
export interface Family { readonly name: string; readonly repos: readonly string[] }
export interface Ledger { readonly updated: string; readonly items: readonly VaultItem[]; readonly families: readonly Family[] }
export interface Question {
  readonly words: string; readonly trigger?: string | undefined; readonly status?: string | undefined; readonly platform?: string | undefined;
}
export interface Found {
  readonly schema: 'siso.vault-find/1'; readonly updated: string; readonly searched: number;
  readonly hits: readonly VaultItem[]; readonly families: readonly Family[];
}
export interface FindIo {
  readonly out: (line: string) => void; readonly err: (line: string) => void; readonly env: Readonly<Record<string, string | undefined>>;
}

const USAGE = 'usage: siso-vault.ts find [words...] [--trigger T] [--status S] [--platform P] [--ledger FILE] [--json]';
const HIT_LINES = 6, WIDTH = 160;
const STDIO: FindIo = { out: (l) => { process.stdout.write(`${l}\n`); }, err: (l) => { process.stderr.write(`${l}\n`); }, env: process.env };

/** Lower-case words; the names one processor or system goes by count as one. */
const wordsOf = (text: string): readonly string[] => text.toLowerCase().replace(/x86[_-]64|amd64/g, 'x64').replaceAll('aarch64', 'arm64')
  .replaceAll('macos', 'darwin').match(/[a-z0-9]+/g) ?? [];
const holds = (text: string, asked: string): boolean => {
  const has = wordsOf(text);
  return wordsOf(asked).every((w) => has.some((h) => h.startsWith(w)));
};

/** A list of texts. A trigger may also be `{ type, predicate }`. */
const list = (v: unknown): readonly string[] => (Array.isArray(v) ? v : [])
  .map((x: unknown) => (isRecord(x) ? `${textOf(x['type'])}: ${textOf(x['predicate'])}` : textOf(x)));

/** Both spellings of siso.revisit-ledger/1 are read: the snake_case one in use, and the one with typed triggers and platforms. */
function itemOf(raw: unknown, at: number): VaultItem {
  const r = isRecord(raw) ? raw : {}, id = textOf(r['id']), name = textOf(r['name']);
  if (id === '' || name === '') throw new Error(`item ${at + 1} has no id and name`);
  return {
    id, name, url: textOf(r['url'] ?? r['repo']), license: textOf(r['license']),
    status: textOf(r['verdict_today'] ?? r['status']), why: textOf(r['why_deferred'] ?? r['whyDeferred']),
    triggers: list(r['flip_triggers'] ?? r['flipTriggers']), tags: list(r['dimensions'] ?? r['tags']),
    replaces: list(r['replaces']), platforms: list(r['platforms']),
  };
}

/** `"vein (6 repos!)"` with `"a/vein (MIT, ...) · b/vein (...)"` is the name `vein` of the repos `a/vein` and `b/vein`. */
function familyOf(raw: unknown): Family {
  const r = isRecord(raw) ? raw : {}, name = textOf(r['colliding_name']).split(' ')[0]?.toLowerCase() ?? '';
  const repos = textOf(r['distinct_repos']).split(' · ').flatMap((part) => /^[\w.-]+\/[\w.-]+/.exec(part)?.[0] ?? []);
  if (name === '' || repos.length === 0) throw new Error('disambiguations.json has a family with no name or no repos');
  return { name, repos };
}

function rowsOf(file: string, schema: string, ...keys: readonly string[]): { readonly doc: Record<string, unknown>; readonly rows: readonly unknown[] } {
  const doc = parseJson(readFileSync(file, 'utf8'));
  const rows = isRecord(doc) && doc['schema'] === schema ? keys.map((k) => doc[k]).find((v) => Array.isArray(v)) : undefined;
  if (!isRecord(doc) || !Array.isArray(rows)) throw new Error(`${file} is not a ${schema} file`);
  return { doc, rows };
}

export function readLedger(file: string): Ledger {
  const { doc, rows } = rowsOf(file, 'siso.revisit-ledger/1', 'items', 'entries'), beside = join(dirname(file), 'disambiguations.json');
  const families = existsSync(beside) ? rowsOf(beside, 'siso.vault-disambiguations/1', 'families').rows.map(familyOf) : [];
  return { updated: textOf(doc['updated_at'] ?? doc['updatedAt']), items: rows.map(itemOf), families };
}

/** 0 when a word is nowhere in the item; a word in its name or in what it replaces counts for more than one in its tags or text. */
function rank(item: VaultItem, words: readonly string[]): number {
  const places = [`${item.name} ${item.replaces.join(' ')}`, item.tags.join(' '), Object.values(item).join(' ')];
  const at = words.map((w) => places.findIndex((p) => holds(p, w)));
  return at.includes(-1) ? 0 : at.reduce((sum, i) => sum + 3 - i, 1);
}

const onPlatform = (item: VaultItem, asked: string): boolean => holds(item.platforms.join(' ') || Object.values(item).join(' '), asked);

export function findInVault(ledger: Ledger, q: Question): Found {
  const words = wordsOf(q.words), named = q.words.toLowerCase().split(/\s+/);
  const hits = ledger.items.map((item) => ({ item, score: rank(item, words) }))
    .filter(({ item, score }) => score > 0 && holds(item.status, q.status ?? '') && onPlatform(item, q.platform ?? '')
      && (q.trigger === undefined || item.triggers.some((t) => holds(t, q.trigger ?? ''))))
    .toSorted((a, b) => b.score - a.score).map(({ item }) => item);
  const met = new Set([...named, ...hits.slice(0, HIT_LINES).flatMap((h) => h.name.toLowerCase().split(/[\s/]+/))]);
  const families = ledger.families.filter((f) => met.has(f.name) && !f.repos.some((r) => named.includes(r.toLowerCase())));
  return { schema: 'siso.vault-find/1', updated: ledger.updated, searched: ledger.items.length, hits, families };
}

/** Ten lines at most, whatever was found. */
export function renderFound(found: Found, q: Question): readonly string[] {
  const { hits, families } = found, few = hits.length * 3 <= HIT_LINES, more = hits.length - HIT_LINES;
  const guessed = q.platform === undefined ? 0 : hits.filter((h) => h.platforms.length === 0).length;
  const lines = [`${hits.length} of ${found.searched} parked items match (ledger of ${found.updated.slice(0, 10)})`];
  for (const h of hits.slice(0, HIT_LINES)) {
    lines.push(`${h.id} ${h.name} [${h.status}] ${h.license}, flips when: ${h.triggers.join('; ')}`);
    if (few) lines.push(`  why: ${h.why}`, `  ${h.url}`);
  }
  if (more > 0) lines.push(`${more} more: add a word, or --json for all of them`);
  if (guessed > 0) lines.push(`note: ${guessed} of these list no platforms; their text names ${q.platform}, which may be to say it is missing`);
  if (families.length > 0) lines.push(`one name, several repos (say the owner): ${families.map((f) => `${f.name} = ${f.repos.join(', ')}`).join('; ')}`);
  return lines.map((l) => l.replace(/\s*\n\s*/g, ' ')).map((l) => (l.length > WIDTH ? `${l.slice(0, WIDTH - 1)}…` : l));
}

function ask(argv: readonly string[]): { readonly q: Question; readonly ledger: string | undefined; readonly json: boolean } {
  const text = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true, options: { json: { type: 'boolean' }, ledger: text, trigger: text, status: text, platform: text },
  });
  const { json = false, ledger, trigger, status, platform } = values, words = positionals.join(' ');
  const given = [trigger, status, platform, ...(positionals.length > 0 ? [words] : [])].filter((v) => v !== undefined);
  if (given.length === 0 || given.some((v) => wordsOf(v).length === 0)) throw new Error('say what to look for');
  return { q: { words, trigger, status, platform }, ledger, json };
}

export function findMain(argv: readonly string[], io: FindIo = STDIO): number {
  let asked: ReturnType<typeof ask>, ledger: Ledger;
  try { asked = ask(argv); } catch (e) {
    io.err(`siso-vault find: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const file = asked.ledger ?? io.env['SISO_FRONTIER_LEDGER'] ?? join(homedir(), '.cache/siso/frontier-vault/REVISIT-LEDGER.json');
  try { ledger = readLedger(file); } catch (e) {
    io.err(`siso-vault find: no answer from ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const found = findInVault(ledger, asked.q);
  for (const line of asked.json ? [JSON.stringify(found, null, 2)] : renderFound(found, asked.q)) io.out(line);
  return 0;
}
