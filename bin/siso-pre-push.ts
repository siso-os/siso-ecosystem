#!/usr/bin/env node
// siso-pre-push: git pre-push gate that scans commits being pushed for private deny-list terms
// before they ever reach a public remote. Uses siso-oss-check's own denyTerms and scanText with
// the same deny list `siso ship` reads ($SISO_OSS_DENY_FILE or $XDG_STATE_HOME/siso-oss/deny.txt).
// Refuses fail-closed on a missing/empty list or any hit, naming term#N and never the term itself.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { denyTerms, fold, formatFinding, scanText, type DenyTerm, type Finding } from './siso-oss-check.ts';

const ZERO_SHA = '0'.repeat(40);
const GIT_SAFE = [
  '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.quotepath=off', '-c', 'log.showSignature=false',
] as const;

export interface PushUpdate {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
}

export interface AddedChunk {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function gitOut(repo: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string } {
  const r = spawnSync('git', [...GIT_SAFE, ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 27 });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

/** Resolve the private deny list path the same way `siso ship` does. */
export function resolveDenyFile(env: NodeJS.ProcessEnv = process.env): string {
  const given = env['SISO_OSS_DENY_FILE']?.trim() ?? '';
  if (given !== '') return given;
  const stateHome = env['XDG_STATE_HOME']?.trim() || join(homedir(), '.local', 'state');
  return join(stateHome, 'siso-oss', 'deny.txt');
}

/** Load and compile private deny terms; fails closed when missing or empty. */
export function loadDenyList(env: NodeJS.ProcessEnv = process.env):
  { readonly terms: readonly DenyTerm[] } | { readonly error: string } {
  const file = resolveDenyFile(env);
  if (!existsSync(file)) {
    return {
      error: 'pre-push: private deny list not found; refusing push. '
        + 'Set SISO_OSS_DENY_FILE=/path/to/deny.txt or create $XDG_STATE_HOME/siso-oss/deny.txt '
        + '(default ~/.local/state/siso-oss/deny.txt) with one private term per line (same list `siso ship` reads).',
    };
  }
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch {
    return { error: 'pre-push: cannot read private deny list; refusing push.' };
  }
  const terms = denyTerms(raw.split('\n'));
  if (terms.length === 0) {
    return {
      error: 'pre-push: private deny list has 0 terms; refusing push. '
        + 'Add one private term per line to $SISO_OSS_DENY_FILE or $XDG_STATE_HOME/siso-oss/deny.txt.',
    };
  }
  return { terms };
}

/** Parse git pre-push stdin lines (`<local-ref> <local-sha> <remote-ref> <remote-sha>`), skipping deletions. */
export function parsePushUpdates(stdinText: string): PushUpdate[] {
  const out: PushUpdate[] = [];
  for (const raw of stdinText.split('\n')) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef = '', localSha = '', remoteRef = '', remoteSha = ''] = parts;
    if (localSha === ZERO_SHA || !/^[0-9a-f]{40}$/i.test(localSha)) continue;
    out.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return out;
}

/** Commits being pushed across all ref updates, deduplicated. */
export function commitsToPush(repo: string, updates: readonly PushUpdate[], remoteName?: string): string[] {
  const seen = new Set<string>();
  const hasRemoteRefs = remoteName !== undefined && remoteName !== ''
    && gitOut(repo, ['for-each-ref', '--count=1', `refs/remotes/${remoteName}`]).stdout.trim() !== '';
  for (const u of updates) {
    const hasRemoteObj = u.remoteSha !== ZERO_SHA
      && gitOut(repo, ['cat-file', '-e', `${u.remoteSha}^{commit}`]).ok;
    const args = hasRemoteObj
      ? ['rev-list', `${u.remoteSha}..${u.localSha}`]
      : hasRemoteRefs
        ? ['rev-list', u.localSha, '--not', `--remotes=${remoteName}`]
        : ['rev-list', u.localSha, '--not', '--remotes'];
    for (const sha of gitOut(repo, args).stdout.split('\n')) {
      const trimmed = sha.trim();
      if (/^[0-9a-f]{40}$/i.test(trimmed)) seen.add(trimmed);
    }
  }
  return [...seen];
}

/** Parse unified-0 diff output into contiguous added-line chunks per file. */
export function parseAddedChunks(diffText: string): AddedChunk[] {
  const chunks: AddedChunk[] = [];
  let file = '', startLine = 0, nextLine = 0;
  let lines: string[] = [];
  const flush = (): void => {
    if (file !== '' && lines.length > 0) chunks.push({ file, line: startLine, text: lines.join('\n') });
    lines = [];
  };
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('+++ ')) {
      flush();
      const target = raw.slice(4);
      file = target === '/dev/null' ? '' : target.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('@@ ')) {
      flush();
      const m = /\+(\d+)/.exec(raw);
      nextLine = m ? Number(m[1]) : 1;
      startLine = nextLine;
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      if (lines.length === 0) startLine = nextLine;
      lines.push(raw.slice(1));
      nextLine += 1;
    } else if (raw.startsWith('diff --git ')) {
      flush();
      file = '';
    }
  }
  flush();
  return chunks;
}

function maskWhere(where: string, deny: readonly DenyTerm[]): string {
  let w = fold(where);
  if (!deny.some((d) => d.re.test(w))) return where;
  for (const d of deny) w = w.replace(new RegExp(d.re.source, 'gu'), d.label);
  return w;
}

/** Scan one commit's author and committer names, message, added paths, and added lines for private deny terms. */
export function scanCommit(repo: string, sha: string, deny: readonly DenyTerm[]): Finding[] {
  const short = sha.slice(0, 12);
  const raw: Finding[] = [];
  // a squash merge turns a branch's author name into a public Co-authored-by line
  const [an = '', cn = '', msg = ''] = gitOut(repo, ['log', '-n', '1', '--format=%an%x1f%cn%x1f%B', sha]).stdout.split('\x1f');
  for (const [who, name] of [['author', an], ['committer', cn]] as const) {
    raw.push(...scanText(name, `commit ${short} ${who}`, deny).map((f) => ({ ...f, line: 0 })));
  }
  raw.push(...scanText(msg, `commit ${short} message`, deny));
  const diff = gitOut(repo, ['diff-tree', '-p', '--no-commit-id', '-r', '--root', '--diff-filter=AMCR', '-U0', sha]).stdout;
  const chunks = parseAddedChunks(diff);
  const seenFiles = new Set<string>();
  for (const c of chunks) {
    if (!seenFiles.has(c.file)) {
      seenFiles.add(c.file);
      raw.push(...scanText(c.file, `commit ${short} ${c.file} (path)`, deny).map((f) => ({ ...f, line: 0 })));
    }
    raw.push(...scanText(c.text, `commit ${short} ${c.file}`, deny, c.line - 1));
  }
  const dedup = new Set<string>();
  const out: Finding[] = [];
  for (const f of raw) {
    if (f.rule !== 'private-term') continue;
    const masked: Finding = { ...f, where: maskWhere(f.where, deny) };
    const key = `${masked.where}:${String(masked.line)}:${masked.hint}`;
    if (dedup.has(key)) continue;
    dedup.add(key);
    out.push(masked);
  }
  return out;
}

export interface PrePushOptions {
  readonly repo: string;
  readonly stdin: string;
  readonly remoteName?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly err?: (line: string) => void;
}

export function runPrePush(opts: PrePushOptions): number {
  const err = opts.err ?? ((line: string): void => { process.stderr.write(`${line}\n`); });
  const loaded = loadDenyList(opts.env ?? process.env);
  if ('error' in loaded) { err(loaded.error); return 1; }
  const updates = parsePushUpdates(opts.stdin);
  if (updates.length === 0) return 0;
  const commits = commitsToPush(opts.repo, updates, opts.remoteName);
  const findings = commits.flatMap((sha) => scanCommit(opts.repo, sha, loaded.terms));
  if (findings.length === 0) return 0;
  err(`pre-push: refused push — ${String(findings.length)} private-term finding(s) in ${String(commits.length)} commit(s):`);
  for (const f of findings) err(`  ${formatFinding(f)}`);
  return 1;
}

if (import.meta.main) {
  const stdin = readFileSync(0, 'utf8');
  const remoteName = process.argv[2];
  process.exitCode = runPrePush({ repo: process.cwd(), stdin, ...(remoteName === undefined ? {} : { remoteName }) });
}
