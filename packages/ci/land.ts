// Cross-seat fail-closed PR landing gate (`siso ci land`).
// Works identically on Claude, Codex, Gemini, and human devices without paid branch protection:
// refuses red, pending, stale, or mismatched proofs, and merges only the exact commit it checked.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { fetchRefSafe, fetchWithLockRetry } from './git-fetch.ts';
import { mergeTree, SHA_RE } from './merge-tree.ts';

export const LOCAL_PROOF_SCHEMA = 'siso.ci-local-proof/1';
/** Only a check that ran and succeeded is evidence. `skipped` and `neutral` mean nobody looked. */
const succeeded = (state: string | undefined): boolean => state?.toLowerCase() === 'success';
const FAILED_STATES = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'error', 'startup_failure']);
const STRATEGIES = new Set(['squash', 'merge', 'rebase']);
const STACK_MERGE_POLLS = 30; // a quarter of a second at first, then five: about two minutes

export interface LocalProofReceipt {
  readonly schema: 'siso.ci-local-proof/1';
  readonly ok: boolean;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeTree: string;
  readonly doctorOk: boolean;
  readonly envHash: string;
  readonly checks: readonly { readonly name: string; readonly ok: boolean }[];
}

export interface PrSnapshot {
  readonly number: number;
  readonly repo: string;
  readonly state: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
  /** The branch this PR's stack lands on, or null when no other open PR is stacked with it. */
  readonly stackBase: string | null;
  readonly remoteChecks: ReadonlyMap<string, string>;
}

export interface LandCheckInput {
  readonly pr: PrSnapshot;
  readonly requiredChecks: readonly string[];
  readonly localProof: LocalProofReceipt | null;
  readonly expectedMergeTree: string | null;
  readonly expectedBaseSha: string | null;
}

export interface LandDecision {
  readonly ok: boolean;
  readonly mode: 'remote' | 'local-proof' | 'refused';
  readonly reasons: readonly string[];
}

export function parseLocalProof(raw: unknown): LocalProofReceipt | null {
  if (!isRecord(raw)) return null;
  if (raw['schema'] !== LOCAL_PROOF_SCHEMA) return null;
  const ok = raw['ok'], baseSha = raw['baseSha'], headSha = raw['headSha'];
  const tree = raw['mergeTree'], doctorOk = raw['doctorOk'], envHash = raw['envHash'], checks = raw['checks'];
  if (typeof ok !== 'boolean' || typeof doctorOk !== 'boolean') return null;
  if (typeof baseSha !== 'string' || !SHA_RE.test(baseSha)) return null;
  if (typeof headSha !== 'string' || !SHA_RE.test(headSha)) return null;
  if (typeof tree !== 'string' || !SHA_RE.test(tree)) return null;
  if (typeof envHash !== 'string' || !/^[0-9a-f]{64}$/.test(envHash)) return null;
  if (!Array.isArray(checks) || checks.length === 0) return null;
  const parsedChecks: { readonly name: string; readonly ok: boolean }[] = [];
  for (const c of checks) {
    if (!isRecord(c) || typeof c['name'] !== 'string' || typeof c['ok'] !== 'boolean') return null;
    parsedChecks.push({ name: c['name'], ok: c['ok'] });
  }
  return { schema: LOCAL_PROOF_SCHEMA, ok, baseSha, headSha, mergeTree: tree, doctorOk, envHash, checks: parsedChecks };
}

/** Pure fail-closed landing verdict: never merges over a red check on the exact head or a stale/unverified proof. */
export function evaluateLandReadiness(input: LandCheckInput): LandDecision {
  const reasons: string[] = [];
  const { pr, requiredChecks, localProof, expectedMergeTree, expectedBaseSha } = input;
  if (pr.state.toUpperCase() !== 'OPEN') reasons.push(`PR #${pr.number} is ${pr.state}, not OPEN`);
  if (!SHA_RE.test(pr.headSha)) reasons.push('PR head SHA is invalid');
  // GitHub merges a stack from the bottom up to the PR you name, so landing an upper one would land unchecked PRs with it.
  if (pr.stackBase !== null && pr.stackBase !== pr.baseRef) {
    reasons.push(`PR #${pr.number} is stacked on ${pr.baseRef}, and merging it would merge every open PR below it too: land those first`);
  }

  // Any failed remote check on this exact head blocks landing unconditionally (closes the 15/17 local-override hole).
  for (const [name, state] of pr.remoteChecks.entries()) {
    if (FAILED_STATES.has(state.toLowerCase())) {
      reasons.push(`remote check "${name}" is ${state} on head ${pr.headSha.slice(0, 10)}`);
    }
  }
  if (reasons.length > 0) return { ok: false, mode: 'refused', reasons };

  // Path A: verified any-device local proof covering exact (fresh baseSha, headSha, mergeTree) + doctorOk.
  if (localProof !== null) {
    if (!localProof.ok) reasons.push('local proof ok=false');
    if (!localProof.doctorOk) reasons.push('local proof doctorOk=false (device parity unverified)');
    if (localProof.headSha !== pr.headSha) reasons.push(`local proof head ${localProof.headSha.slice(0, 10)} !== PR head ${pr.headSha.slice(0, 10)}`);
    if (expectedBaseSha !== null && localProof.baseSha !== expectedBaseSha) {
      reasons.push(`local proof base ${localProof.baseSha.slice(0, 10)} !== live ${pr.baseRef} ${expectedBaseSha.slice(0, 10)} (stale base)`);
    }
    if (expectedMergeTree !== null && localProof.mergeTree !== expectedMergeTree) {
      reasons.push(`local proof mergeTree ${localProof.mergeTree.slice(0, 10)} !== fresh merge-tree ${expectedMergeTree.slice(0, 10)}`);
    }
    const failedLocal = localProof.checks.filter((c) => !c.ok).map((c) => c.name);
    if (failedLocal.length > 0) reasons.push(`local proof has failed checks: ${failedLocal.join(', ')}`);
    const covered = new Set(localProof.checks.filter((c) => c.ok).map((c) => c.name));
    const missingReq = requiredChecks.filter((req) => !covered.has(req) && !succeeded(pr.remoteChecks.get(req)));
    if (missingReq.length > 0) reasons.push(`required checks not covered by local proof or remote: ${missingReq.join(', ')}`);
    return reasons.length === 0 ? { ok: true, mode: 'local-proof', reasons: [] } : { ok: false, mode: 'refused', reasons };
  }

  // Path B: remote checks on exact head.
  const wanted = requiredChecks.length > 0 ? requiredChecks : [...pr.remoteChecks.keys()];
  if (wanted.length === 0) return { ok: false, mode: 'refused', reasons: ['no remote checks reported and no --local-proof provided'] };
  for (const name of wanted) {
    const state = pr.remoteChecks.get(name);
    if (!succeeded(state)) reasons.push(`required check "${name}" is ${state ?? 'missing'}`);
  }
  if (reasons.length > 0 && requiredChecks.length === 0) {
    reasons.push('no --require list, so every reported check must succeed: name the checks that must pass with --require');
  }
  return reasons.length === 0 ? { ok: true, mode: 'remote', reasons: [] } : { ok: false, mode: 'refused', reasons };
}

function runGh(args: readonly string[], cwd: string): string {
  return execFileSync('gh', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 });
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function fetchPrSnapshot(repo: string, prNumber: number, cwd: string): PrSnapshot {
  const view = parseJson(runGh(['api', `repos/${repo}/pulls/${prNumber}`], cwd));
  const head = isRecord(view) ? view['head'] : null, base = isRecord(view) ? view['base'] : null;
  if (!isRecord(view) || !isRecord(head) || !isRecord(base) || typeof head['sha'] !== 'string' || typeof base['ref'] !== 'string') {
    throw new Error(`could not read PR #${prNumber} metadata from GitHub`);
  }
  const headSha = head['sha'].toLowerCase();
  const baseSha = asStr(base['sha']).toLowerCase();
  const stack = view['stack'], under = isRecord(stack) ? stack['base'] : null;
  const runsRaw = parseJson(runGh(['api', `repos/${repo}/commits/${headSha}/check-runs?per_page=100`], cwd));
  const statusRaw = parseJson(runGh(['api', `repos/${repo}/commits/${headSha}/status?per_page=100`], cwd));
  const seen = new Map<string, { at: string; state: string }>();
  const checkRuns = isRecord(runsRaw) && Array.isArray(runsRaw['check_runs']) ? runsRaw['check_runs'] : [];
  for (const r of checkRuns) {
    if (!isRecord(r) || typeof r['name'] !== 'string') continue;
    const at = typeof r['started_at'] === 'string' ? r['started_at'] : '';
    const state = r['status'] === 'completed'
      ? asStr(r['conclusion'], 'unknown')
      : asStr(r['status'], 'pending');
    const prev = seen.get(r['name']);
    if (!prev || at >= prev.at) seen.set(r['name'], { at, state });
  }
  const statuses = isRecord(statusRaw) && Array.isArray(statusRaw['statuses']) ? statusRaw['statuses'] : [];
  for (const s of statuses) {
    if (!isRecord(s) || typeof s['context'] !== 'string' || seen.has(s['context'])) continue;
    seen.set(s['context'], { at: '', state: asStr(s['state'], 'pending') });
  }
  return {
    number: prNumber,
    repo,
    state: asStr(view['state'], 'UNKNOWN'),
    headSha,
    baseRef: base['ref'],
    baseSha,
    stackBase: isRecord(stack) ? asStr(isRecord(under) ? under['ref'] : null, 'an unknown branch') : null,
    remoteChecks: new Map([...seen].map(([k, v]) => [k, v.state])),
  };
}

/** GitHub refuses `gh pr merge` for a PR in a stack. Ask for its background merge instead, and wait for the real answer. */
function mergeStacked(pr: PrSnapshot, strategy: string, cwd: string): void {
  const path = `repos/${pr.repo}/pulls/${pr.number}/merge-async`;
  let reply = runGh(['api', '-X', 'PUT', path, '-f', `sha=${pr.headSha}`, '-f', `merge_method=${strategy}`, '-f', 'merge_action=direct_merge'], cwd);
  for (let poll = 0; poll < STACK_MERGE_POLLS; poll++) {
    const raw = parseJson(reply), details = isRecord(raw) ? raw['details'] : null;
    const status = isRecord(raw) ? asStr(raw['status'], 'unreadable') : 'unreadable';
    if (status === 'merged') return;
    const uuid = isRecord(details) ? asStr(details['uuid']) : '';
    if (status !== 'pending' || uuid === '') {
      const why = asStr(isRecord(details) ? details['message'] : null, 'no reason given');
      throw new Error(`GitHub did not merge PR #${pr.number} (${status}): ${why}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250 * 2 ** poll, 5000));
    reply = runGh(['api', `${path}/${uuid}`], cwd);
  }
  throw new Error(`GitHub is still merging PR #${pr.number}: look at the PR before landing it again`);
}

export function landMain(argv: readonly string[], defaultRepo: string, out: (s: string) => void, err: (s: string) => void): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    out('usage: siso ci land --pr N --repo owner/repo [--require CHECK]... [--local-proof FILE] [--strategy squash|merge|rebase] [--cwd DIR] [--dry-run]\n');
    return 0;
  }
  const requiredChecks: string[] = [];
  let prRaw = '', repoSlug = '', localProofPath = '', strategy = 'squash', cwd = defaultRepo, dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '', v = argv[i + 1];
    if (a === '--dry-run') { dryRun = true; continue; }
    if (!['--pr', '--repo', '--require', '--local-proof', '--strategy', '--cwd'].includes(a) || v === undefined || v.startsWith('--')) {
      err(`ci land: invalid argument ${a}\n`);
      return 2;
    }
    i++;
    if (a === '--pr') prRaw = v;
    else if (a === '--repo') repoSlug = v;
    else if (a === '--require') requiredChecks.push(v);
    else if (a === '--local-proof') localProofPath = v;
    else if (a === '--strategy') strategy = v;
    else cwd = resolve(v);
  }
  if (!/^[1-9]\d*$/.test(prRaw) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug) || !STRATEGIES.has(strategy)) {
    err('ci land: --pr <N>, --repo <owner/repo>, and valid --strategy are required\n');
    return 2;
  }
  try {
    const pr = fetchPrSnapshot(repoSlug, Number(prRaw), cwd);
    let localProof: LocalProofReceipt | null = null;
    let expectedBaseSha: string | null = null;
    let expectedMergeTree: string | null = null;
    if (localProofPath) {
      const fullPath = resolve(cwd, localProofPath);
      if (!existsSync(fullPath)) throw new Error(`local proof not found: ${fullPath}`);
      localProof = parseLocalProof(parseJson(readFileSync(fullPath, 'utf8')));
      if (localProof === null) throw new Error(`malformed ${LOCAL_PROOF_SCHEMA} receipt: ${fullPath}`);
      const prRef = `refs/remotes/origin/pr/${pr.number}`;
      const baseSrc = pr.baseRef.startsWith('refs/') ? pr.baseRef : `refs/heads/${pr.baseRef}`;
      expectedBaseSha = fetchRefSafe(cwd, 'origin', baseSrc, {
        withRef: (baseTmpRef, baseSha) => {
          const mt = fetchRefSafe(cwd, 'origin', `refs/pull/${pr.number}/head`, {
            withRef: (prTmpRef) => mergeTree({
              repo: cwd, baseSha, headSha: pr.headSha,
              baseRef: baseTmpRef, headRef: prTmpRef,
            }),
          });
          if (!mt.clean) throw new Error(`speculative merge conflict on: ${mt.conflicts.join(', ')}`);
          expectedMergeTree = mt.tree;
          return baseSha;
        },
      });
      fetchWithLockRetry(cwd, 'origin', `+refs/pull/${pr.number}/head:${prRef}`);
    }
    const verdict = evaluateLandReadiness({ pr, requiredChecks, localProof, expectedMergeTree, expectedBaseSha });
    if (!verdict.ok) {
      for (const r of verdict.reasons) err(`ci land: REFUSED — ${r}\n`);
      return 1;
    }
    if (dryRun) {
      out(`${JSON.stringify({ ok: true, dryRun: true, mode: verdict.mode, repo: repoSlug, pr: pr.number, headSha: pr.headSha, strategy })}\n`);
      return 0;
    }
    if (pr.stackBase === null) runGh(['pr', 'merge', String(pr.number), '-R', repoSlug, `--${strategy}`, '--match-head-commit', pr.headSha], cwd);
    else mergeStacked(pr, strategy, cwd);
    out(`${JSON.stringify({ ok: true, merged: true, mode: verdict.mode, repo: repoSlug, pr: pr.number, headSha: pr.headSha, strategy })}\n`);
    return 0;
  } catch (e) {
    err(`ci land: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
