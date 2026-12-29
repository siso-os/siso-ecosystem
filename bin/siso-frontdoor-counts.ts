#!/usr/bin/env node
// Live README counts and relative-link gate.
// Usage:
//   siso-frontdoor-counts.ts [--check | --write] [--repo DIR] [--readme PATH] [--json]
// Exit: 0 clean/written, 1 stale counts or broken relative link, 2 bad usage or missing markers.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';

export const START_MARKER = '<!-- frontdoor-counts:start -->';
export const END_MARKER = '<!-- frontdoor-counts:end -->';

const USAGE = 'usage: siso-frontdoor-counts.ts [--check | --write] [--repo DIR] [--readme PATH] [--json]\n';
const EXTERNAL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export interface FrontdoorCounts {
  readonly version: string;
  readonly packages: number;
  readonly cliCommands: number;
  readonly provedCores: number;
  readonly gates: number;
  readonly scars: number;
  readonly rules: number;
  readonly mutants: number;
  readonly canonPillars: number;
  readonly corpusStrata: number;
}

export interface BrokenLink {
  readonly line: number;
  readonly target: string;
  readonly reason: string;
}

export interface FrontdoorCheckResult {
  readonly ok: boolean;
  readonly counts: FrontdoorCounts;
  readonly countsStale: boolean;
  readonly expectedBlock: string;
  readonly actualBlock: string | null;
  readonly brokenLinks: readonly BrokenLink[];
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) throw new Error(`missing required file: ${filePath}`);
  const parsed = parseJson(readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) throw new Error(`expected JSON object in ${filePath}`);
  return parsed;
}

function readArrayLength(filePath: string, key: string): number {
  const obj = readJsonRecord(filePath);
  const val = obj[key];
  if (!Array.isArray(val)) throw new Error(`expected array "${key}" in ${filePath}`);
  return val.length;
}

function countEntries(dir: string, kind: 'dir' | 'file', keep: (name: string) => boolean): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const st = statSync(join(dir, name), { throwIfNoEntry: false });
    if (!st) continue;
    if (kind === 'dir' ? st.isDirectory() && keep(name) : st.isFile() && keep(name)) total += 1;
  }
  return total;
}

export function collectFrontdoorCounts(repoDir: string): FrontdoorCounts {
  const root = resolve(repoDir);
  const pkg = readJsonRecord(join(root, 'package.json'));
  const version = pkg['version'];
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`missing version string in ${join(root, 'package.json')}`);
  }
  return {
    version: version.trim(),
    packages: countEntries(join(root, 'packages'), 'dir', () => true),
    cliCommands: countEntries(join(root, 'bin'), 'file', (n) => n.endsWith('.ts') && !n.includes('.test.')),
    provedCores: countEntries(join(root, 'packages', 'formal'), 'dir', (n) => n.endsWith('-core')),
    gates: countEntries(join(root, 'packages', 'gates', 'gates'), 'file', (n) => n.endsWith('.ts') && !n.includes('.test.')),
    scars: readArrayLength(join(root, 'SCARS.json'), 'scars'),
    rules: readArrayLength(join(root, 'rules.json'), 'rules'),
    mutants: readArrayLength(join(root, 'mutants.json'), 'mutants'),
    canonPillars: readArrayLength(join(root, 'corpus', 'CANON-PILLARS.json'), 'pillars'),
    corpusStrata: countEntries(join(root, 'corpus', 'strata'), 'file', (n) => n.endsWith('.json')),
  };
}

export function renderCountsBlock(c: FrontdoorCounts): string {
  const rows: readonly (readonly [string, string, string])[] = [
    ['[Packages](packages)', String(c.packages), '`packages/`'],
    ['[CLI commands](bin)', String(c.cliCommands), '`bin/*.ts` (non-test)'],
    [
      '[Proved cores](packages/formal/catalog.ts) & [gates](packages/gates/gates)',
      `${c.provedCores} cores, ${c.gates} gates`,
      '`packages/formal/*-core`, `packages/gates/gates/`',
    ],
    ['[Scars](SCARS.json) & [rules](rules.json)', `${c.scars} scars, ${c.rules} rules`, '`SCARS.json`, `rules.json`'],
    ['[Mutants](mutants.json)', String(c.mutants), '`mutants.json` (bugs tests must kill)'],
    [
      '[Canon pillars](corpus/CANON-PILLARS.json) & [strata](corpus/strata)',
      `${c.canonPillars} pillars, ${c.corpusStrata} strata`,
      '`corpus/CANON-PILLARS.json`, `corpus/strata/*.json`',
    ],
  ];
  return [
    START_MARKER,
    'Bedrock — live counts from disk (`node bin/siso.ts frontdoor-counts --check`; version in [package.json](package.json)):',
    '',
    '| Held | Count | Source |',
    '|---|---:|---|',
    ...rows.map(([held, count, src]) => `| ${held} | ${count} | ${src} |`),
    END_MARKER,
  ].join('\n');
}

function locateMarkers(markdown: string): { readonly start: number; readonly end: number } {
  const start = markdown.indexOf(START_MARKER);
  const end = markdown.indexOf(END_MARKER);
  if (start < 0 || end < 0) throw new Error(`missing ${START_MARKER} / ${END_MARKER} markers`);
  if (end < start) throw new Error(`${END_MARKER} appears before ${START_MARKER}`);
  if (markdown.indexOf(START_MARKER, start + START_MARKER.length) >= 0) throw new Error(`duplicate ${START_MARKER}`);
  if (markdown.indexOf(END_MARKER, end + END_MARKER.length) >= 0) throw new Error(`duplicate ${END_MARKER}`);
  return { start, end: end + END_MARKER.length };
}

export function replaceCountsBlock(markdown: string, counts: FrontdoorCounts): string {
  const { start, end } = locateMarkers(markdown);
  return `${markdown.slice(0, start)}${renderCountsBlock(counts)}${markdown.slice(end)}`;
}

const blankNonNewlines = (s: string): string => s.replace(/[^\n]/g, ' ');

function maskFencedBlocks(markdown: string): string {
  const lines = markdown.split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  return lines.map((line) => {
    const trimmed = line.replace(/^ {0,3}/, '');
    if (fenceChar === '') {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open && open[1]) {
        fenceChar = open[1].charAt(0);
        fenceLen = open[1].length;
        return blankNonNewlines(line);
      }
      return line;
    }
    const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
    if (closeRe.test(trimmed)) { fenceChar = ''; fenceLen = 0; }
    return blankNonNewlines(line);
  }).join('\n');
}

function maskMarkdownNoise(markdown: string): string {
  return maskFencedBlocks(markdown)
    .replace(/<!--[\s\S]*?-->/g, blankNonNewlines)
    .replace(/`[^`\n]+`/g, blankNonNewlines);
}

function slugifyHeading(raw: string): string {
  const stripped = raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase();
  return stripped.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

function collectHeadingAnchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const line of maskFencedBlocks(markdown).split('\n')) {
    const m = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (!m || !m[1]) continue;
    const base = slugifyHeading(m[1]);
    if (!base) continue;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function cleanTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    return close > 0 ? trimmed.slice(1, close).trim() : trimmed.slice(1).trim();
  }
  const space = trimmed.search(/\s/);
  return space < 0 ? trimmed : trimmed.slice(0, space);
}

function decodeOrKeep(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function extractTargets(masked: string): Array<{ readonly line: number; readonly target: string }> {
  const out: Array<{ readonly line: number; readonly target: string }> = [];
  for (let at = masked.indexOf(']('); at >= 0; at = masked.indexOf('](', at + 2)) {
    let depth = 1;
    let j = at + 2;
    for (; j < masked.length && depth > 0 && masked.charCodeAt(j) !== 10; j += 1) {
      const ch = masked.charAt(j);
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    if (depth === 0) {
      const target = cleanTarget(masked.slice(at + 2, j - 1));
      if (target) out.push({ line: lineNumberAt(masked, at), target });
    }
  }
  for (const m of masked.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]*(\S+)/gm)) {
    const target = cleanTarget(m[1] ?? '');
    if (target) out.push({ line: lineNumberAt(masked, m.index), target });
  }
  for (const m of masked.matchAll(/\b(?:href|src)=(?:"([^"\n]+)"|'([^'\n]+)')/gi)) {
    const target = (m[1] ?? m[2] ?? '').trim();
    if (target) out.push({ line: lineNumberAt(masked, m.index), target });
  }
  return out.toSorted((a, b) => a.line - b.line || a.target.localeCompare(b.target, 'en'));
}

export function findBrokenRelativeLinks(repoDir: string, readmeRel: string, markdown: string): BrokenLink[] {
  const root = realpathSync(resolve(repoDir));
  const readmeDir = dirname(resolve(root, readmeRel));
  const anchors = collectHeadingAnchors(markdown);
  const masked = maskMarkdownNoise(markdown);
  const broken: BrokenLink[] = [];
  for (const { line, target } of extractTargets(masked)) {
    if (target.startsWith('//') || EXTERNAL_SCHEME.test(target)) continue;
    if (target.startsWith('#')) {
      const slug = decodeOrKeep(target.slice(1)).toLowerCase();
      if (!slug || !anchors.has(slug)) broken.push({ line, target, reason: 'missing heading anchor' });
      continue;
    }
    const beforeHash = target.split('#', 1)[0] ?? '';
    const beforeQuery = beforeHash.split('?', 1)[0] ?? '';
    const relTarget = decodeOrKeep(beforeQuery);
    if (!relTarget) continue;
    const candidate = relTarget.startsWith('/') ? resolve(root, relTarget.slice(1)) : resolve(readmeDir, relTarget);
    const relFromRoot = relative(root, candidate);
    if (relFromRoot === '..' || relFromRoot.startsWith('../') || relFromRoot.startsWith('..\\')) {
      broken.push({ line, target, reason: 'link escapes repository root' });
      continue;
    }
    if (!existsSync(candidate)) broken.push({ line, target, reason: 'target does not exist' });
  }
  return broken;
}

export function checkFrontdoor(repoDir: string, readmeRel = 'README.md'): FrontdoorCheckResult {
  const root = resolve(repoDir);
  const readmePath = resolve(root, readmeRel);
  if (!existsSync(readmePath)) throw new Error(`missing README: ${readmePath}`);
  const markdown = readFileSync(readmePath, 'utf8');
  const counts = collectFrontdoorCounts(root);
  const expectedBlock = renderCountsBlock(counts);
  const { start, end } = locateMarkers(markdown);
  const actualBlock = markdown.slice(start, end);
  const countsStale = actualBlock !== expectedBlock;
  const brokenLinks = findBrokenRelativeLinks(root, readmeRel, markdown);
  return { ok: !countsStale && brokenLinks.length === 0, counts, countsStale, expectedBlock, actualBlock, brokenLinks };
}

export function writeFrontdoor(repoDir: string, readmeRel = 'README.md'): { readonly counts: FrontdoorCounts; readonly changed: boolean } {
  const root = resolve(repoDir);
  const readmePath = resolve(root, readmeRel);
  if (!existsSync(readmePath)) throw new Error(`missing README: ${readmePath}`);
  const current = readFileSync(readmePath, 'utf8');
  const counts = collectFrontdoorCounts(root);
  const next = replaceCountsBlock(current, counts);
  const changed = next !== current;
  if (changed) writeFileSync(readmePath, next);
  return { counts, changed };
}

export function main(argv: readonly string[]): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        check: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        repo: { type: 'string', default: '.' },
        readme: { type: 'string', default: 'README.md' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    process.stderr.write(`siso-frontdoor-counts: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (values.help) { process.stdout.write(USAGE); return 0; }
  if (values.check && values.write) {
    process.stderr.write(`siso-frontdoor-counts: choose --check or --write, not both\n${USAGE}`);
    return 2;
  }
  try {
    if (values.write) {
      const res = writeFrontdoor(values.repo, values.readme);
      if (values.json) process.stdout.write(`${JSON.stringify({ schema: 'siso.frontdoor-counts/1', mode: 'write', ...res }, null, 2)}\n`);
      else process.stdout.write(`siso-frontdoor-counts: ${res.changed ? 'updated' : 'unchanged'} ${values.readme} (v${res.counts.version})\n`);
      return 0;
    }
    const res = checkFrontdoor(values.repo, values.readme);
    if (values.json) {
      process.stdout.write(`${JSON.stringify({
        schema: 'siso.frontdoor-counts/1',
        ok: res.ok,
        counts: res.counts,
        countsStale: res.countsStale,
        brokenLinks: res.brokenLinks,
      }, null, 2)}\n`);
    } else if (res.ok) {
      const c = res.counts;
      const summary = `${values.readme}, v${c.version}, ${c.packages} packages, ${c.cliCommands} CLIs, ${c.provedCores} cores, ${c.gates} gates`;
      process.stdout.write(`siso-frontdoor-counts: ok (${summary})\n`);
    } else {
      if (res.countsStale) {
        process.stderr.write(`${values.readme}: stale frontdoor-counts block. Fix: run node bin/siso.ts frontdoor-counts --write\n`);
      }
      for (const b of res.brokenLinks) {
        process.stderr.write(`${values.readme}:${b.line}: broken relative link (${b.reason}): ${b.target}\n`);
      }
    }
    return res.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`siso-frontdoor-counts: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
