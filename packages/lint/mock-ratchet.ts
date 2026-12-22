// mock-ratchet: whole-module mocks in tests (vi.mock, jest.mock, mock.module) only shrink. The idea, a frozen legacy
// allowlist beside a ban, is pingdotgg/t3code's legacy-mock-soup-allowlist.json (MIT; THIRD_PARTY_NOTICES.md).
// The matcher is packages/lint/ast-grep/opt-in/rules/t3-mock-module.yml; this file is the gate:
//   a file with a mock that the allowlist does not name    new mock soup: fail
//   an allowlist entry whose file no longer mocks          fixed debt: delete the entry, or it could quietly come back
//   an entry that the allowlist at --base did not have     the list grew: fail (a list new at --base is the first freeze)
// verify passes `--base trunk` (the merge base with main, or on main the commit before; gates/held.ts finds its base the
// same way), so a mock and its allowlist entry added in one commit are red; no base is exit 2, never a skipped check.
//   node packages/lint/mock-ratchet.ts [--repo DIR] [--allowlist FILE] [--base REF|trunk] [--write]
//   exit 0 within the ratchet, 1 a violation, 2 unreadable input or no ast-grep (never green by omission)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { findAstGrep } from './ast-grep/ast-grep-bin.ts';

const RULE = fileURLToPath(new URL('./ast-grep/opt-in/rules/t3-mock-module.yml', import.meta.url));
const DEFAULT_ALLOWLIST = 'packages/lint/mock-allowlist.json';

/** Pure: the same hits and lists always give the same violations, sorted. */
export function judge(hits: readonly string[], allow: readonly string[], baseAllow: readonly string[] | null): string[] {
  const hit = new Set(hits);
  const listed = new Set(allow);
  const out: string[] = [];
  for (const f of hit) if (!listed.has(f)) out.push(`${f}: new whole-module mock; inject the edge instead (allowlist is frozen)`);
  for (const f of listed) if (!hit.has(f)) out.push(`${f}: no longer mocks a module; delete it from the allowlist`);
  if (baseAllow !== null) {
    const before = new Set(baseAllow);
    for (const f of listed) if (!before.has(f)) out.push(`${f}: added to the allowlist; it only shrinks`);
  }
  return out.toSorted();
}

export function parseAllowlist(text: string): string[] {
  const doc = parseJson(text);
  const files = isRecord(doc) ? doc['files'] : undefined;
  if (!Array.isArray(files) || !files.every((f): f is string => typeof f === 'string')) throw new Error('expected { "files": string[] }');
  return files;
}

/** Files with at least one match of the t3-mock-module rule, repo-relative and sorted. */
function mockFiles(repo: string, bin = findAstGrep()): string[] {
  const r = spawnSync(bin, ['scan', '--rule', RULE, '--json=stream', '--globs', '!**/node_modules/**', '--globs', '!**/fixtures/**', '.'],
    { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`ast-grep exited ${String(r.status)}: ${r.stderr.slice(0, 300)}`);
  const files = new Set<string>();
  for (const line of r.stdout.split('\n')) {
    if (line.trim() === '') continue;
    const m = parseJson(line);
    if (isRecord(m) && typeof m['file'] === 'string') files.add(m['file'].replace(/^\.\//, ''));
  }
  return [...files].toSorted();
}

/** What this change is compared with, as gates/held.ts does it: the merge base with origin/main (main without a remote), or
 *  on main itself the commit before HEAD, since in CI the change is already in HEAD. No base throws: never a skipped check. */
function trunkBase(repo: string): string {
  const git = (...args: string[]): string | null => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const head = git('rev-parse', '-q', '--verify', 'HEAD^{commit}');
  if (head === null) throw new Error('no git commit to compare with');
  const trunk = (git('remote') ?? '').split('\n').includes('origin') ? 'refs/remotes/origin/main' : 'refs/heads/main';
  if (git('rev-parse', '-q', '--verify', `${trunk}^{commit}`) === null) throw new Error(`${trunk} is not in this clone: fetch it`);
  const base = git('merge-base', 'HEAD', trunk);
  if (base === null || base === '') throw new Error(`this clone is too shallow to find where HEAD left ${trunk}`);
  if (base !== head) return base;
  const parent = git('rev-parse', '-q', '--verify', 'HEAD^1^{commit}');
  if (parent === null) throw new Error('this clone is too shallow to see the commit before HEAD');
  return parent;
}

function baseList(repo: string, ref: string, rel: string): string[] | null {
  const at = ref === 'trunk' ? trunkBase(repo) : ref;
  if (spawnSync('git', ['rev-parse', '--verify', '--quiet', `${at}^{commit}`], { cwd: repo }).status !== 0) throw new Error(`unknown base ${at}`);
  const r = spawnSync('git', ['show', `${at}:${rel}`], { cwd: repo, encoding: 'utf8' });
  return r.status === 0 ? parseAllowlist(r.stdout) : null;
}

const arg = (argv: readonly string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};

function main(argv: readonly string[]): number {
  const repo = resolve(arg(argv, '--repo') ?? '.');
  const rel = arg(argv, '--allowlist') ?? DEFAULT_ALLOWLIST;
  const base = arg(argv, '--base');
  try {
    const hits = mockFiles(repo);
    if (argv.includes('--write')) {
      const body = { $comment: 'Frozen whole-module mocks in tests (packages/lint/mock-ratchet.ts). Delete entries as you fix them; never add.', files: hits };
      writeFileSync(join(repo, rel), `${JSON.stringify(body, null, 2)}\n`);
      process.stdout.write(`mock-ratchet: froze ${hits.length} file(s) in ${rel}\n`);
      return 0;
    }
    const path = join(repo, rel);
    const allow = existsSync(path) ? parseAllowlist(readFileSync(path, 'utf8')) : [];
    const violations = judge(hits, allow, base === undefined ? null : baseList(repo, base, rel));
    for (const v of violations) process.stdout.write(`mock-ratchet: ${v}\n`);
    process.stdout.write(`mock-ratchet: ${violations.length === 0 ? 'ok' : 'FAIL'}, ${hits.length} mocking file(s), ${allow.length} allowed\n`);
    return violations.length === 0 ? 0 : 1;
  } catch (e) {
    process.stderr.write(`mock-ratchet: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
