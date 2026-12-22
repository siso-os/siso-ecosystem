// sync-meta: regenerates the three files an external auditor reads first, so none of them drifts from the tree.
//   BEDROCK-STATUS.json        <= 400 bytes: version, grade100, lintBudget, skillsCount, howToUpdate
//   corpus/corpus-index.json   bytes + sha256 of every indexed corpus file, and the totals
//   REPO-MAP.md                packages/fleet/map-gen.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gradeRepo } from '../code-grader/index.ts';
import { isRecord, parseJson, readJsonFile, sha256 } from '../contract/contract.api.ts';
import { checkOrWriteRepoMap } from './map-gen.ts';

export const STATUS_FILE = 'BEDROCK-STATUS.json';
export const STATUS_MAX_BYTES = 400;
export const HOW_TO_UPDATE_CMD = 'node bin/siso.ts route <task>';
const INDEX_FILE = 'corpus/corpus-index.json';
const num = (r: unknown, k: string): number => (isRecord(r) && typeof r[k] === 'number' ? r[k] : 0);

export interface StatusFreshnessResult {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

/** The status document. It holds only what the tree decides: a timing would differ on every machine and every run. */
export function statusOf(repo: string): Record<string, unknown> {
  const pkg = readJsonFile(join(repo, 'package.json'));
  const shape = readJsonFile(join(repo, 'shape-budget.json'));
  const skills = readdirSync(join(repo, 'skills')).filter((d) => existsSync(join(repo, 'skills', d, 'SKILL.md')));
  return {
    version: isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : '0.0.0',
    grade100: Math.round(gradeRepo(repo).overall * 100) / 100,
    lintBudget: { sourceLines: num(shape, 'sourceLines'), lineLength: num(shape, 'lineLength') },
    skillsCount: skills.length,
    howToUpdate: HOW_TO_UPDATE_CMD,
  };
}

/** The committed status against the one this tree makes; each reason names the field that drifted. */
export function checkStatusFreshness(repo: string, hadText: string): StatusFreshnessResult {
  if (hadText.trim() === '') return { ok: false, reasons: ['missing or empty BEDROCK-STATUS.json'] };
  let parsed: unknown;
  try {
    parsed = parseJson(hadText);
  } catch {
    return { ok: false, reasons: ['invalid JSON'] };
  }
  if (!isRecord(parsed)) return { ok: false, reasons: ['root value is not a JSON object'] };
  const expected = statusOf(repo);
  const reasons = [...new Set([...Object.keys(expected), ...Object.keys(parsed)])]
    .filter((field) => JSON.stringify(parsed[field]) !== JSON.stringify(expected[field]))
    .map((field) => `${field} drift: committed=${JSON.stringify(parsed[field])} expected=${JSON.stringify(expected[field])}`);
  if (reasons.length === 0 && hadText !== statusText(repo)) reasons.push('non-canonical JSON formatting');
  return { ok: reasons.length === 0, reasons };
}

/** BEDROCK-STATUS.json as this tree writes it. */
export function statusText(repo: string): string {
  const text = `${JSON.stringify(statusOf(repo), null, 2)}\n`;
  if (Buffer.byteLength(text) > STATUS_MAX_BYTES) {
    throw new Error(`${STATUS_FILE} is ${Buffer.byteLength(text)} bytes, cap ${STATUS_MAX_BYTES}`);
  }
  return text;
}

/** corpus-index.json with every entry's bytes and sha256 re-read from disk and the totals re-summed. */
export function corpusIndexOf(repo: string): string {
  const idx = readJsonFile(join(repo, INDEX_FILE));
  if (!isRecord(idx) || !Array.isArray(idx['entries'])) throw new Error(`${INDEX_FILE}: no entries array`);
  const entries = idx['entries'].filter(isRecord).map((e) => {
    const body = readFileSync(join(repo, 'corpus', String(e['path'])));
    return Object.assign(e, { bytes: body.length, sha256: sha256(body) });
  });
  const totalBytes = entries.reduce((n, e) => n + e.bytes, 0);
  const totalItems = entries.reduce((n, e) => n + num(e, 'itemCount'), 0);
  return `${JSON.stringify({ ...idx, fileCount: entries.length, totalItems, totalBytes, entries }, null, 1)}\n`;
}

export function runSyncMeta(argv: readonly string[]): number {
  const { values: v } = parseArgs({ args: [...argv], options: { repo: { type: 'string' }, check: { type: 'boolean' } } });
  const repo = resolve(v.repo ?? '.');
  const stale: string[] = [];
  const statusPath = join(repo, STATUS_FILE);

  if (v.check === true) {
    const text = existsSync(statusPath) ? readFileSync(statusPath, 'utf8') : '';
    const fresh = checkStatusFreshness(repo, text);
    if (!fresh.ok) {
      stale.push(STATUS_FILE);
      for (const r of fresh.reasons) process.stdout.write(`  reason: ${r}\n`);
    }
  } else {
    writeFileSync(statusPath, statusText(repo));
  }
  const index = corpusIndexOf(repo);
  if (readFileSync(join(repo, INDEX_FILE), 'utf8') !== index) {
    if (v.check === true) stale.push(INDEX_FILE);
    else writeFileSync(join(repo, INDEX_FILE), index);
  }
  if (!checkOrWriteRepoMap(repo, v.check === true ? 'check' : 'write').ok) stale.push('REPO-MAP.md');
  for (const f of stale) process.stdout.write(`STALE ${f}: run node bin/siso-sync-meta.ts\n`);
  process.stdout.write(`${stale.length === 0 ? 'PASS' : 'FAIL'} siso-sync-meta: ${STATUS_FILE}, ${INDEX_FILE}, REPO-MAP.md\n`);
  return stale.length === 0 ? 0 : 1;
}
