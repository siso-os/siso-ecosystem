// Turn a CI log or receipt of any size into less than 4 KiB: which tests or checks failed, where and why, plus one
// fingerprint that stays the same when only times, order or line numbers move. Secrets and private paths never leave.
// A receipt that is cut off or contradicts itself is `invalid`, never green.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { findSecrets, isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';

export const DIGEST_SCHEMA = 'siso.ci-digest/1';
/** The JSON line and the text together stay below this. */
export const MAX_DIGEST_BYTES = 4096;
const MAX_LINE = 2000, MAX_FAILURES = 5000;

export type DigestVerdict = 'green' | 'red' | 'invalid';
export type FailureKind = 'tap' | 'node' | 'vitest' | 'pytest' | 'unittest' | 'cargo' | 'go' | 'compiler' | 'actions' | 'check' | 'output';

export interface Failure {
  readonly kind: FailureKind;
  readonly name: string;
  readonly at?: string;
  readonly message?: string;
}

export interface CiDigest {
  readonly schema: typeof DIGEST_SCHEMA;
  readonly verdict: DigestVerdict;
  /** Why an `invalid` input cannot be trusted. */
  readonly problem?: string;
  readonly stage?: string;
  readonly failures: readonly Failure[];
  readonly omitted: number;
  readonly failureFingerprint?: string;
}

export interface DigestOptions {
  readonly stage?: string;
  /** The checkout: paths inside it become relative. */
  readonly root?: string;
  /** What the process returned. A log alone cannot prove success. */
  readonly exitCode?: number;
}

const PLACES = /(?<![\w.])(?:[A-Za-z]:\\|\\\\|\/)(?:[\w.@+~-]+[\\/])+([\w.@+~-]+)/g;
const SENSITIVE = 'token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|authorization|cookie|credentials?';
const ASSIGNED = new RegExp(String.raw`\b([\w-]*(?:${SENSITIVE})["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?["']?[^\s"',;]+`, 'gi');
const RANDOM = /(?<![\w+/=-])(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{32,}/g;

/** One line without colours, secrets, links, addresses or folders of a machine. */
function cleanLabel(raw: string, max = 160, root?: string): string {
  let text = stripVTControlCharacters(raw.slice(0, MAX_LINE));
  for (const { match } of findSecrets(text)) text = text.replaceAll(match, '<secret>');
  if (root) text = text.replaceAll(root.endsWith('/') ? root : root + '/', '').replaceAll(root, '.');
  text = text.replace(/\bfile:\/\/(?=\/)/g, '').replace(/\b[a-z][a-z+.-]*:\/\/[^\s"')\]]+/gi, '<url>')
    .replace(ASSIGNED, '$1<secret>').replace(/\bbearer\s+[\w.~+/=-]+/gi, 'bearer <secret>')
    .replace(RANDOM, value => (value.includes('/') && /^[\w-]+(?:\/[\w-]+)+$/.test(value) ? value : '<id>'))
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>').replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(PLACES, '<path>/$1').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
/** Drop colours, the time GitHub writes before each line, and the job and step that `gh run view --log` adds. */
function plainLines(text: string): string[] {
  return text.split(/\r?\n|\r/).map(line => stripVTControlCharacters(line.slice(0, MAX_LINE))
    .replace(/^[^\t]{1,200}\t[^\t]{1,200}\t(?=\uFEFF?\d{4}-\d\d-\d\dT)/, '').replace(STAMP, ''));
}

interface Found { kind: FailureKind; name: string; at?: string; message?: string; wrapper?: boolean }
const LOCATION = /([\w@./\\+~-]*[\w@+~-]\.[A-Za-z]\w{0,5}:\d+(?::\d+)?)/;
const unquote = (text: string): string => text.trim().replace(/^(['"`])(.*)\1$/, '$2');

/** `- name` rows that a runner prints as one line: pattern, kind, and which group holds what. */
const ROWS: readonly (readonly [re: RegExp, kind: FailureKind, name: number, message?: number | undefined, at?: number])[] = [
  [/^(?:FAILED|ERROR) ([\w./-]+\.py(?:::\S+)?)(?: - (.*))?$/, 'pytest', 1, 2],
  [/^\s*FAIL\s+(?:\|[^|]{1,80}\|\s+|\S[^>|]{0,80}?\s{2,})??(\S+\.\w+(?: \[[^\]]+\])?(?: > .+)?)$/, 'vitest', 1],
  [/^test (.+?) \.\.\. FAILED$/, 'cargo', 1],
  [/^\s*--- FAIL: (\S+)/, 'go', 1],
  [/^((?:[A-Za-z]:)?[^\s():]+\.\w+)\((\d+),\d+\): error (\w+: .*)$/, 'compiler', 3, undefined, 1],
  [/^((?:[A-Za-z]:)?[^\s():]+\.\w+:\d+(?::\d+)?)(?: -|:)? error:? (.*)$/, 'compiler', 2, undefined, 1],
  [/^::error(?: [^:]*?file=([^,:]+)[^:]*)?::(.*)$/, 'actions', 2, undefined, 1],
  [/^##\[error\](.*)$/, 'actions', 1],
  [/^FAIL (\S+\.\w+) (?:\d+ ms\b.*|\(\d+ms\))$/, 'node', 1],
  [/^FAIL ([\w-][\w. -]*?)(?:\s+\d+ ms|: (.*))?$/, 'check', 1, 2],
];

function row(line: string): Found | undefined {
  for (const [re, kind, name, message, at] of ROWS) {
    const match = re.exec(line);
    if (!match) continue;
    const said = message === undefined ? undefined : match[message], place = at === undefined ? undefined : match[at];
    const lineNo = kind === 'compiler' && place && !/:\d/.test(place) ? `:${match[2] ?? ''}` : '';
    return { kind, name: match[name] ?? '', ...(said ? { message: said } : {}), ...(place ? { at: place + lineNo } : {}) };
  }
  return undefined;
}

/** `test (module.Class.test)`; older versions of Python leave the test out of the brackets, and a set-up that broke has none. */
function unitTest(line: string): Found | undefined {
  const [, test = '', place = '', values = ''] = /^(?:FAIL|ERROR): (\w+) \((\w+(?:\.\w+)*)\)( [([].*)?$/.exec(line) ?? [];
  if (!test || !(place.includes('.') || /^(?:setUp|tearDown)Module$/.test(test))) return undefined;
  return { kind: 'unittest', name: `${place}${place.endsWith(`.${test}`) ? '' : `.${test}`}${values}` };
}

const SAID = new RegExp(String.raw`^(?:error: (?!\|)|(?:[A-Z]\w*)?(?:Error|Exception)\b.*?: ?|E {3,}|assertion \S.* failed`
  + String.raw`|[\w./-]+_test\.go:\d+: )(.*)$`);
/** What a line below a failure adds to it. */
function detail(found: Found, line: string): void {
  const text = line.trim().replaceAll('file://', '');
  if (/^failureType: ['"]?subtestsFailed/.test(text)) found.wrapper = true;
  const panic = /^thread '(.+?)' (?:\(\d+\) )?panicked at (.+?):?$/.exec(text);
  if (panic) { found.at ??= LOCATION.exec(panic[2] ?? '')?.[1] ?? ''; return; }
  const place = /^(?:location:|at |❯|-->|[\w./-]+_test\.go:\d)/.test(text) ? LOCATION.exec(text)?.[1] : undefined;
  if (place && !place.includes('node_modules')) found.at ??= place;
  // siso-test lists the failing tests of a file below it. A parent test says only how many of its children failed.
  const listed = /^ {2}x (?!.*: \d+ subtests? failed$)(.+)$/.exec(line)?.[1];
  if (listed) { found.message ??= listed; return; }
  const said = SAID.exec(text);
  if (said) found.message ??= unquote(/^(?:error:|E {3,}|[\w./-]+_test\.go)/.test(text) ? said[1] ?? '' : text);
}

/** Every failure the known runners report, in order. */
function findFailures(lines: readonly string[]): Found[] {
  const all: Found[] = [];
  // `block`: the message is on the next line. `before`: how many failures were known when this file of a runner of files began.
  let open: Found | undefined, block = false, before = 0;
  const start = (found: Found): void => { open = found; if (all.length < MAX_FAILURES) all.push(found); };
  for (const line of lines) {
    const tap = /^\s*not ok \d+(?: - |\s+)?(.*)$/.exec(line), node = /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/.exec(line);
    const rust = /^error(?:\[(E\d+)\])?: (.+)$/.exec(line), panic = /^thread '(.+?)' (?:\(\d+\) )?panicked at /.exec(line);
    if (tap) {
      block = false;
      if (/(?<!\\)#\s*(?:SKIP|TODO)\b/i.test(tap[1] ?? '')) open = undefined;
      else start({ kind: 'tap', name: (tap[1] ?? '').replace(/\s+# (?:time|duration)\b.*$/i, '') || 'unnamed test' });
    } else if (node) { if (!/^failing tests:?$/.test(node[1] ?? '')) start({ kind: 'node', name: node[1] ?? '' }); }
    else if (rust && !/^(?:test failed|could not compile|aborting due)/.test(rust[2] ?? '')) {
      start({ kind: 'cargo', ...(rust[1] ? { name: rust[1], message: rust[2] ?? '' } : { name: rust[2] ?? 'error' }) });
    } else if (panic) {
      const known = all.find(one => one.kind === 'cargo' && one.name === panic[1]);
      if (known) open = known; else start({ kind: 'cargo', name: panic[1] ?? 'panic' });
      if (open) detail(open, line);
    } else {
      const found = unitTest(line) ?? row(line), file = /^[.\w]*?FAILED: (\w[\w ./#-]*)$/.exec(line)?.[1];
      if (found) start(found);
      else if (file) {
        // The file is the name of last resort: what failed inside it says more.
        if (all.length === before) start({ kind: 'check', name: file });
        before = all.length;
        open = undefined;
      } else if (/^== \S/.test(line)) { before = all.length; open = undefined; }
      else if (/^\s*(?:ok \d+|# Subtest|✔ |PASS |=== |Ran \d+ tests? |test .* \.\.\. ok$)/.test(line)) open = undefined;
      else if (open?.kind === 'tap' && /^\s*error: [|>]-?\s*$/.test(line)) block = true;
      else if (open && block && line.trim() !== '') { open.message ??= line.trim(); block = false; }
      else if (open) detail(open, line);
    }
  }
  return all;
}

/** One entry for each failure: a runner that repeats a failure in its summary adds what the first mention lacked. */
function merge(found: readonly Found[], root?: string): Failure[] {
  const leaves = found.some(one => !one.wrapper) ? found.filter(one => !one.wrapper) : found;
  const byName = new Map<string, Found>();
  for (const one of leaves) {
    const name = cleanLabel(one.name, 160, root) || 'unnamed';
    const at = one.at ? cleanLabel(one.at.replaceAll('\\', '/'), 120, root) : undefined, message = one.message ? cleanLabel(one.message, 200, root) : undefined;
    // Two tests may share a name in different files. A mention without a place belongs to the first one.
    const known = [...byName.values()].find(old => old.kind === one.kind && old.name === name && (!old.at || !at || old.at === at));
    if (known) { if (at !== undefined) known.at ??= at; if (message) known.message ??= message; continue; }
    byName.set(`${one.kind}\0${name}\0${at ?? ''}`, { kind: one.kind, name, ...(at ? { at } : {}), ...(message ? { message } : {}) });
  }
  return [...byName.values()].map(({ kind, name, at, message }) => ({ kind, name, ...(at ? { at } : {}), ...(message ? { message } : {}) }));
}

/** Every failure in a log, with no size limit: for a tool that counts them, not for one that shows them. */
export const logFailures = (text: string, root?: string): Failure[] => merge(findFailures(plainLines(text)), root);

/** The same text without what moves from run to run: addresses, line numbers, counts. */
export const steady = (text: string): string => text.replace(/0x[\da-f]+/gi, '#').replace(/:\d+(?::\d+)?\b/g, '').replace(/\d+(?:\.\d+)?/g, '#');
/** SHA-256 over what failed. Times, counts, line numbers and the order of parallel jobs do not change it. */
export function failureFingerprint(failures: readonly Failure[], stage = ''): string {
  const rows = failures.map(({ kind, name, at = '', message = '' }) => JSON.stringify([kind, name, steady(at), steady(message)]));
  return sha256(JSON.stringify([stage, ...[...new Set(rows)].toSorted()]));
}

const failureText = ({ kind, name, at, message }: Failure): string =>
  `- [${kind}] ${name}${at ? ` (${at})` : ''}${message ? `: ${message}` : ''}\n`;

export function formatDigest(digest: CiDigest): string {
  const { verdict, stage, problem, failures, omitted, failureFingerprint: print } = digest;
  return `CI digest: ${verdict}${stage ? ` in ${stage}` : ''}${problem ? ` (${problem})` : ''}\n${failures.map(failureText).join('')}`
    + (omitted ? `- and ${String(omitted)} more\n` : '') + (print ? `fingerprint ${print}\n` : '');
}

const size = (digest: CiDigest): number => Buffer.byteLength(JSON.stringify(digest) + '\n' + formatDigest(digest));

function seal(verdict: DigestVerdict, failures: readonly Failure[], options: DigestOptions, problem?: string): CiDigest {
  const stage = options.stage ? cleanLabel(options.stage, 60) : undefined;
  const make = (shown: number): CiDigest => ({
    schema: DIGEST_SCHEMA, verdict, ...(problem ? { problem } : {}), ...(stage ? { stage } : {}),
    failures: failures.slice(0, shown), omitted: failures.length - shown,
    ...(verdict === 'green' ? {} : { failureFingerprint: failureFingerprint(failures, stage) }),
  });
  let shown = Math.min(failures.length, 40);
  while (shown > 0 && size(make(shown)) >= MAX_DIGEST_BYTES) shown--;
  return make(shown);
}

/** Numbers a runner prints at its end: how many failed. The last statement of each runner counts. */
function claimedFailures(lines: readonly string[]): number | undefined {
  let claimed: number | undefined;
  for (const line of lines) {
    const count = /^(?:# |ℹ )fail (\d+)$/.exec(line.trim())?.[1] ?? /^=+ .*?\b(\d+) failed\b.* =+$/.exec(line)?.[1]
      ?? /^test result: \w+\. \d+ passed; (\d+) failed;/.exec(line)?.[1];
    if (count !== undefined) claimed = (claimed ?? 0) + Number(count);
  }
  return claimed;
}

/** Distil the output of any runner. Without a known failure, a red run keeps its last lines. */
export function digestLog(text: string, options: DigestOptions = {}): CiDigest {
  const lines = plainLines(text), found = findFailures(lines), claimed = claimedFailures(lines), { exitCode, root } = options;
  const failures = merge(found, root);
  if (exitCode === 0 && failures.length) return seal('invalid', failures, options, 'the process passed but its log holds failures');
  if (exitCode === 0 && claimed) return seal('invalid', failures, options, 'the process passed but its summary counts failures');
  if (failures.length) return seal('red', failures, options);
  const tail = lines.map(line => cleanLabel(line, 200, root)).filter(line => /[\p{L}\d]/u.test(line));
  if (exitCode === undefined && !claimed) {
    return seal('invalid', [], options, tail.length ? 'no failure and no exit code: a log alone cannot prove success' : 'empty log');
  }
  if (exitCode === 0) return seal('green', [], options);
  return seal('red', tail.slice(-8).map(name => ({ kind: 'output', name })), options);
}

const STATUS: Readonly<Record<string, boolean>> = { pass: true, passed: true, ok: true, held: true, skipped: true,
  fail: false, failed: false, error: false, missing: false, blocked: false };
interface Row { readonly name: string; readonly ok: boolean; readonly message?: string; readonly skipped: boolean }

function receiptRow(item: unknown): Row | null {
  if (!isRecord(item)) return null;
  const name = item['stage'] ?? item['id'] ?? item['name'] ?? item['test'], status = item['status'], said = item['detail'] ?? item['reason'] ?? item['message'];
  const ok = typeof item['ok'] === 'boolean' ? item['ok'] : typeof item['exitCode'] === 'number' ? item['exitCode'] === 0
    : typeof status === 'string' ? STATUS[status] : undefined;
  if (typeof name !== 'string' || !name || ok === undefined) return null;
  // One row that says two things about itself proves neither.
  if (typeof status === 'string' && STATUS[status] !== undefined && STATUS[status] !== ok) return null;
  return { name, ok, skipped: status === 'skipped', ...(typeof said === 'string' && said ? { message: said } : {}) };
}

/** What a whole receipt claims for itself: `ok`, `verdict` or `status`. */
function claim(receipt: Readonly<Record<string, unknown>>): boolean | undefined {
  const { ok, verdict, status } = receipt, word = typeof verdict === 'string' ? verdict : status;
  const said = typeof word === 'string' ? { green: true, red: false, ...STATUS }[word.toLowerCase()] : undefined;
  if (typeof ok !== 'boolean') return said;
  return said === undefined || said === ok ? ok : undefined;
}

function judge(receipt: Readonly<Record<string, unknown>>, rows: readonly (Row | null)[], options: DigestOptions): CiDigest {
  const said = claim(receipt), known = rows.filter(one => one !== null);
  const failures = merge(known.filter(one => !one.ok).map(({ name, message }) => ({ kind: 'check', name, ...(message ? { message } : {}) })), options.root);
  const invalid = (problem: string) => seal('invalid', failures, options, problem);
  if (said === undefined) return invalid('the receipt has no clear verdict');
  if (!known.length || known.length !== rows.length) return invalid('the receipt has missing or unreadable checks');
  if (said !== known.every(one => one.ok)) return invalid('the verdict contradicts the checks');
  const { counts } = receipt;
  if (counts !== undefined) {
    if (!isRecord(counts)) return invalid('the counts are unreadable');
    const sum = (keys: readonly string[]) => keys.reduce((n, key) => n + (typeof counts[key] === 'number' ? counts[key] : 0), 0);
    const good = sum(['pass', 'passed', 'skipped']), bad = sum(['fail', 'failed', 'missing', 'blocked', 'error']);
    if (good !== known.filter(one => one.ok).length || bad !== known.length - good) return invalid('the counts contradict the checks');
  }
  if (options.exitCode !== undefined && (options.exitCode === 0) !== said) return invalid('the exit code contradicts the receipt');
  return seal(said ? 'green' : 'red', failures, options);
}

const JSONISH = /^\s*(?:[{}[\]],?|"(?:[^"\\]|\\.)*"\s*(?::.*)?,?|(?:true|false|null|-?\d[\d.eE+-]*),?|[{}[\]\s,]+)\s*$/;
function braces(line: string): number {
  const bare = line.replace(/"(?:[^"\\]|\\.)*"/g, '');
  return bare.replace(/[^{[]/g, '').length - bare.replace(/[^}\]]/g, '').length;
}

/** JSON objects in a log, also when other output was written between their lines. `cut` when the last one never closes. */
function objectsIn(lines: readonly string[]): { objects: Record<string, unknown>[]; cut: boolean } {
  const objects: Record<string, unknown>[] = [];
  let block: string[] = [], depth = 0, cut = false;
  const keep = (text: string): void => {
    const parsed = parseStrictJson(text);
    if (parsed.ok && isRecord(parsed.value)) { objects.push(parsed.value); cut = false; } else cut = true;
  };
  for (const line of lines) {
    const text = line.trim();
    if (text.startsWith('{"')) {
      if (/^\{"(?:schema|stage)":/.test(text)) keep(text);
      // A whole receipt on one line ends whatever stood open before it, such as an object some tool printed.
      const last = objects.at(-1);
      if (!cut && last && isReceipt(last)) { block = []; depth = 0; }
      continue;
    }
    if (depth === 0 ? text !== '{' : !JSONISH.test(line)) continue;
    block.push(text);
    depth += braces(text);
    if (depth <= 0) { keep(block.join('\n')); block = []; depth = 0; }
  }
  return { objects, cut: cut || depth > 0 };
}

const isReceipt = (value: Readonly<Record<string, unknown>>): boolean => typeof value['schema'] === 'string'
  && (value['schema'] === 'siso.ci-clock/1' || Array.isArray(value['checks']) || Array.isArray(value['stages']));

/** Judge the last receipt in a file or log: either one object with `checks`, or the lines `siso ci run` prints. */
export function digestReceipt(text: string, options: DigestOptions = {}): CiDigest {
  // Receipts may hold long lines, so only colours and the prefixes GitHub adds are removed.
  const lines = text.split(/\r?\n/).map(line => stripVTControlCharacters(line).replace(/^[^\t{]{1,200}\t[^\t{]{1,200}\t/, '').replace(STAMP, ''));
  const { objects, cut } = objectsIn(lines);
  const at = objects.findLastIndex(isReceipt), receipt = objects[at];
  if (cut) return seal('invalid', [], options, 'the receipt is cut off or is not valid JSON');
  if (!receipt) return seal('invalid', [], options, 'there is no receipt');
  if (receipt['schema'] !== 'siso.ci-clock/1') {
    const rows = Array.isArray(receipt['checks']) ? receipt['checks'] : receipt['stages'];
    return judge(receipt, Array.isArray(rows) ? rows.map(receiptRow) : [], options);
  }
  // The stages of one run stand between the receipt before it and its own.
  const from = objects.findLastIndex((one, i) => i < at && one['schema'] === 'siso.ci-clock/1') + 1;
  return judge(receipt, objects.slice(from, at).filter(one => typeof one['stage'] === 'string' && one['schema'] === undefined).map(receiptRow), options);
}

export const digestExit = ({ verdict }: CiDigest): 0 | 1 | 2 => (verdict === 'green' ? 0 : verdict === 'red' ? 1 : 2);

/** `siso ci digest`: exit 0 green, 1 red, 2 for an input that proves nothing. */
export function digestMain(args: readonly string[], repo: string, out: (s: string) => void,
  read: (file: string) => string = file => readFileSync(file === '-' ? 0 : resolve(repo, file), 'utf8')): number {
  const str = { type: 'string' } as const, usage = 'usage: siso ci digest (--log FILE|- [--exit-code N] | --receipt FILE|-) [--stage NAME] [--json]\n';
  const { values: v } = parseArgs({ args: [...args], options: {
    log: str, receipt: str, stage: str, 'exit-code': str, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) { out(usage); return 0; }
  const file = v.log ?? v.receipt, code = v['exit-code'];
  if (file === undefined || (v.log !== undefined && v.receipt !== undefined) || (code !== undefined && !/^\d{1,3}$/.test(code))) throw new Error(usage.trim());
  const options = { root: repo, ...(v.stage ? { stage: v.stage } : {}), ...(code === undefined ? {} : { exitCode: Number(code) }) };
  const digest = v.log === undefined ? digestReceipt(read(file), options) : digestLog(read(file), options);
  out(v.json ? JSON.stringify(digest) + '\n' : formatDigest(digest));
  return digestExit(digest);
}
