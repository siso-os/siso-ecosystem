// siso-unsourced-numbers: a plan or doc that claims a multiplier, a speed bound or a percentage must carry its grade.
// Claim shapes: `10x` `4,029x` `10-30x` `1.5×`; `<5 ms` `≤ 2 s`; `99%`.
// A claim is sourced when the same line, or the next line, holds one of
//   [MEASURED: <receipt path or command>]  [PRIMARY: <path:line or URL>]  [DERIVED: <formula>]
//   [VENDOR_CLAIM]  [VENDOR_CLAIM: <who>]  [UNVERIFIED]
// MEASURED, PRIMARY and DERIVED need a non-empty reference after the colon: a grade with no receipt is still unsourced.
// Inline `code` spans, fenced blocks and HTML comments are not scanned (they quote a claim, they do not make it).
// Markdown only; JSON registries are checked structurally by their own validators.
//
//   siso-unsourced-numbers.ts [--check] [--retired corpus/RETIRED-CLAIMS.json] [--baseline f.json] [--write-baseline f.json] <file|dir>...
// Exit: 0 clean, 1 findings, 2 bad usage or unreadable input (never reported as 0).
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile } from '../packages/contract/contract.api.ts';

import { lintText as lintProse, type UnsourcedFinding as Finding, type Retired } from '../packages/scan/scan.api.ts';

export type { Finding, Retired };

const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
/** `[id]: dest "optional title"` on its own line: the label stays, the destination and title are not prose. */
const REFERENCE_DEFINITION = /^( {0,3}\[[^\]\n]+\]:)([ \t]*<?\S+>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$/gm;

/**
 * The text a reader sees as prose: every link destination is blanked to the same length (line and column numbers are
 * kept), the visible label stays. A URL names a place, it makes no claim: `[spec](https://host/pull/1234#L45)` or
 * `![chart](./figures/20x.svg)` used to read as a `20x` claim. Covers inline links and images `[t](dest "title")` (nested
 * parentheses included), reference definitions `[id]: dest`, autolinks `<https://..>` and bare http(s) URLs.
 */
export function maskLinkDestinations(text: string): string {
  let out = '';
  let i = 0;
  for (let at = text.indexOf('](', i); at >= 0; at = text.indexOf('](', i)) {
    let depth = 1;
    let j = at + 2;
    for (; j < text.length && depth > 0 && text.charAt(j) !== '\n'; j++) depth += text.charAt(j) === '(' ? 1 : text.charAt(j) === ')' ? -1 : 0;
    if (depth > 0) { out += text.slice(i, at + 2); i = at + 2; continue; }
    out += text.slice(i, at + 2) + blank(text.slice(at + 2, j - 1));
    i = j - 1;
  }
  out += text.slice(i);
  return out
    .replace(REFERENCE_DEFINITION, (_m, head: string, rest: string) => head + blank(rest))
    .replace(/<https?:\/\/[^>\s]*>/g, blank)
    .replace(/\bhttps?:\/\/[^\s)\]>]+/g, blank);
}

/** The unsourced-number findings of one Markdown text, link destinations excluded (see maskLinkDestinations). */
export function lintText(text: string, file: string, retired: readonly Retired[] = []): Finding[] {
  return lintProse(maskLinkDestinations(text), file, retired);
}

const SKIP = new Set(['node_modules', '.git', '.out']);
export function collectMarkdown(target: string): string[] {
  const st = statSync(target);
  if (st.isFile()) return [target];
  const out: string[] = [];
  for (const name of readdirSync(target).toSorted()) {
    if (SKIP.has(name)) continue;
    const p = join(target, name);
    if (statSync(p).isDirectory()) out.push(...collectMarkdown(p));
    else if (name.endsWith('.md')) out.push(p);
  }
  return out;
}

const keyOf = (f: Finding): string => `${f.file}::${f.kind}::${f.claim}`;

/** Findings minus a shrink-only baseline; entries the tree no longer needs are reported as stale. */
export function applyBaseline(findings: readonly Finding[], baseline: readonly string[]): { fresh: Finding[]; stale: string[] } {
  const budget = new Map<string, number>();
  for (const k of baseline) budget.set(k, (budget.get(k) ?? 0) + 1);
  const fresh: Finding[] = [];
  for (const f of findings) {
    const k = keyOf(f);
    const left = budget.get(k) ?? 0;
    if (left > 0) budget.set(k, left - 1); else fresh.push(f);
  }
  const stale = [...budget].filter(([, n]) => n > 0).map(([k]) => k).toSorted();
  return { fresh, stale };
}

function main(argv: string[]): number {
  const targets: string[] = [];
  let retiredFile: string | undefined;
  let baselineFile: string | undefined;
  let writeBaseline: string | undefined;
  let checkFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--check') { checkFlag = true; continue; }
    else if (a === '--retired') retiredFile = argv[++i];
    else if (a === '--baseline') baselineFile = argv[++i];
    else if (a === '--write-baseline') writeBaseline = argv[++i];
    else if (a.startsWith('--')) { process.stderr.write(`siso-unsourced-numbers: unknown argument ${a}\n`); return 2; }
    else targets.push(a);
  }
  if (!targets.length && checkFlag) {
    for (const def of ['AGENTS.md', 'GOALS', 'GOD-QUESTIONS', 'FIRST-PRINCIPLES-OS.md']) {
      if (existsSync(resolve(def))) targets.push(def);
    }
  }
  if (!targets.length) { process.stderr.write('usage: siso-unsourced-numbers.ts [--check] [--retired f] [--baseline f] [--write-baseline f] <file|dir>...\n'); return 2; }
  let retired: Retired[] = [];
  try {
    if (retiredFile) retired = (readJsonFile(retiredFile) as { claims: Retired[] }).claims;
    const cwd = process.cwd();
    const files = targets.flatMap((t) => { if (!existsSync(t)) throw new Error(`${t} does not exist`); return collectMarkdown(t); });
    const findings = files.flatMap((f) => lintText(readFileSync(f, 'utf8'), relative(cwd, resolve(f)), retired));
    if (writeBaseline) { writeFileSync(writeBaseline, `${JSON.stringify({ schema: 'siso.numbers-baseline.v1', entries: findings.map(keyOf).toSorted() }, null, 2)}\n`); process.stdout.write(`siso-unsourced-numbers: baseline of ${findings.length} written\n`); return 0; }
    const base = baselineFile ? (readJsonFile(baselineFile) as { entries: string[] }).entries : [];
    const { fresh, stale } = applyBaseline(findings, base);
    for (const f of fresh) process.stderr.write(`${f.file}:${f.line}: ${f.message}\nFix: append [MEASURED: <receipt>] (or PRIMARY, DERIVED, VENDOR_CLAIM, UNVERIFIED) to the line, or delete the number.\nSee: FIRST-PRINCIPLES-OS.md section 1\n`);
    for (const s of stale) process.stderr.write(`stale baseline entry ${s}: the claim is gone or now sourced.\nFix: delete it from the baseline (the baseline only shrinks).\nSee: bin/siso-unsourced-numbers.ts\n`);
    if (fresh.length || stale.length) return 1;
    process.stdout.write(`siso-unsourced-numbers: ok, ${files.length} file(s), no unsourced number${base.length ? ` (${base.length} baselined)` : ''}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`siso-unsourced-numbers: ${(e as Error).message}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
