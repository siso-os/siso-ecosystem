// Best-of-N Zero-Worktree Speculative Tournament Engine: Shell-Drop VFS + git merge-tree --write-tree bisection.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { mapBounded } from "../contract/contract.api.ts";
import {
  createBaseSnapshot,
  normalizeVfsPath,
  ShellDropResidencyManager,
  type BaseSnapshot,
  type VfsView,
} from "./ephemeral-vfs.ts";

export type PatchOverlay = Readonly<{
  id: string;
  writes: Readonly<Record<string, string>>;
  deletes?: readonly string[];
  label?: string;
}>;
export type Stage1CheckResult = Readonly<{
  id: string;
  passed: boolean;
  score: number;
  reason: string;
  durationMs: number;
}>;
export type Stage1Evaluator = (
  overlay: PatchOverlay,
  view: VfsView,
) => Promise<Omit<Stage1CheckResult, "id" | "durationMs">>;
export type MergeTreeOutcome = Readonly<{
  ok: boolean;
  treeOid: string | null;
  conflictFiles: readonly string[];
  detail: string;
}>;
export type FoldCandidateCommit = Readonly<{ id: string; commitOid: string }>;
export type FoldConflict = Readonly<{ id: string; reason: string; conflictFiles: readonly string[] }>;
export type FoldResult = Readonly<{
  winningCommitOid: string;
  winningTreeOid: string;
  accepted: readonly string[];
  conflicted: readonly FoldConflict[];
  bisectionSplits: number;
}>;
export type TournamentOptions = Readonly<{
  repoRoot: string;
  baseRef?: string;
  baseFiles?: Readonly<Record<string, string>>;
  candidates: readonly PatchOverlay[];
  evaluateStage1: Stage1Evaluator;
  concurrency?: number;
  maxWinners?: number;
}>;
export type TournamentReceipt = Readonly<{
  schema: "siso.isolate.tournament/1";
  ok: boolean;
  baseCommit: string;
  baseTree: string;
  winningCommitOid: string;
  winningTreeOid: string;
  evaluated: readonly Stage1CheckResult[];
  eliminated: readonly string[];
  accepted: readonly string[];
  conflicted: readonly FoldConflict[];
  bisectionSplits: number;
  worktreesCreated: 0;
  activeResidentViewsAfter: number;
  durationMs: number;
}>;

function gitExec(args: readonly string[], cwd: string, envExtra?: Readonly<Record<string, string>>, input?: string) {
  const r = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...envExtra },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function gitMust(
  args: readonly string[],
  cwd: string,
  envExtra?: Readonly<Record<string, string>>,
  input?: string,
): string {
  const r = gitExec(args, cwd, envExtra, input);
  if (r.status !== 0) throw new Error(`GIT_FAILED git ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

export function loadBaseSnapshotFromGit(repo: string, base: string): BaseSnapshot {
  const files: Record<string, string> = {};
  for (const raw of gitMust(["ls-tree", "-r", "--name-only", base], repo).split("\n")) {
    const p = raw.trim();
    if (!p) continue;
    const s = gitExec(["show", `${base}:${p}`], repo);
    if (s.status === 0) files[p] = s.stdout;
  }
  return createBaseSnapshot(files);
}

export function materializeOverlayCommit(repo: string, base: string, o: PatchOverlay): string {
  const d = mkdtempSync(join(tmpdir(), "sidx-")),
    env = { GIT_INDEX_FILE: join(d, "idx") };
  try {
    gitMust(["read-tree", base], repo, env);
    for (const [rp, c] of Object.entries(o.writes).toSorted(([a], [b]) => a.localeCompare(b))) {
      const b = gitMust(["hash-object", "-w", "--stdin"], repo, env, c);
      gitMust(["update-index", "--add", "--cacheinfo", `100644,${b},${normalizeVfsPath(rp)}`], repo, env);
    }
    for (const rd of (o.deletes ?? []).toSorted())
      gitMust(["update-index", "--force-remove", "--", normalizeVfsPath(rd)], repo, env);
    return gitMust(["commit-tree", gitMust(["write-tree"], repo, env), "-p", base, "-m", `t:${o.id}`], repo);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

export function mergeTreeTwoWay(repo: string, cur: string, inc: string, base?: string): MergeTreeOutcome {
  const r = gitExec(
    ["merge-tree", "--write-tree", "--name-only", ...(base ? ["--merge-base", base] : []), cur, inc],
    repo,
  );
  const lines = r.stdout.split("\n");
  if (r.status === 0) {
    const oid = (lines[0] ?? "").trim();
    return { ok: /^[0-9a-f]{40,64}$/.test(oid), treeOid: oid, conflictFiles: [], detail: "" };
  }
  const files: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const l = (lines[i] ?? "").trim();
    if (!l) break;
    if (!l.startsWith("CONFLICT") && !l.startsWith("Auto-merging")) files.push(l);
  }
  const detail =
    lines
      .filter((l) => l.startsWith("CONFLICT"))
      .slice(0, 5)
      .join("; ") || (r.stderr || r.stdout).trim().slice(0, 400);
  return { ok: false, treeOid: null, conflictFiles: [...new Set(files)].toSorted(), detail };
}

const mkCommit = (repo: string, tree: string, base: string, m: string): string =>
  gitMust(["commit-tree", tree, "-p", base, "-m", m], repo);

function composeBatch(
  repo: string,
  base: string,
  batch: readonly FoldCandidateCommit[],
): { readonly ok: boolean; readonly commitOid: string } {
  if (batch.length === 1) return { ok: Boolean(batch[0]), commitOid: batch[0]?.commitOid ?? base };
  const mid = Math.floor(batch.length / 2),
    l = composeBatch(repo, base, batch.slice(0, mid));
  if (!l.ok) return l;
  const r = composeBatch(repo, base, batch.slice(mid));
  if (!r.ok) return r;
  const m = mergeTreeTwoWay(repo, l.commitOid, r.commitOid, base);
  return m.ok && m.treeOid
    ? { ok: true, commitOid: mkCommit(repo, m.treeOid, base, `b:${String(batch.length)}`) }
    : { ok: false, commitOid: base };
}

export function foldCommitsWithBisection(
  repo: string,
  base: string,
  cands: readonly FoldCandidateCommit[],
): FoldResult {
  let bisectionSplits = 0;
  const mergeOne = (acc: string, oid: string, tag: string) => {
    if (acc === base) return { ok: true as const, commit: oid, files: [] as readonly string[], detail: "" };
    const m = mergeTreeTwoWay(repo, acc, oid, base);
    return m.ok && m.treeOid
      ? { ok: true as const, commit: mkCommit(repo, m.treeOid, base, tag), files: [] as readonly string[], detail: "" }
      : { ok: false as const, commit: acc, files: m.conflictFiles, detail: m.detail };
  };
  const fold = (
    acc: string,
    s: readonly FoldCandidateCommit[],
  ): Readonly<{
    commit: string;
    accepted: readonly string[];
    conflicted: readonly FoldConflict[];
  }> => {
    if (s.length === 0) return { commit: acc, accepted: [], conflicted: [] };
    if (s.length === 1 && s[0]) {
      const m = mergeOne(acc, s[0].commitOid, s[0].id);
      return m.ok
        ? { commit: m.commit, accepted: [s[0].id], conflicted: [] }
        : {
            commit: acc,
            accepted: [],
            conflicted: [{ id: s[0].id, reason: m.detail || "MERGE_CONFLICT", conflictFiles: m.files }],
          };
    }
    const comp = composeBatch(repo, base, s);
    if (comp.ok) {
      const m = mergeOne(acc, comp.commitOid, `b:${String(s.length)}`);
      if (m.ok) return { commit: m.commit, accepted: s.map((c) => c.id), conflicted: [] };
    }
    bisectionSplits += 1;
    const mid = Math.floor(s.length / 2),
      l = fold(acc, s.slice(0, mid)),
      r = fold(l.commit, s.slice(mid));
    return {
      commit: r.commit,
      accepted: [...l.accepted, ...r.accepted],
      conflicted: [...l.conflicted, ...r.conflicted],
    };
  };
  const f = fold(base, cands);
  return {
    winningCommitOid: f.commit,
    winningTreeOid: gitMust(["rev-parse", `${f.commit}^{tree}`], repo),
    accepted: f.accepted,
    conflicted: f.conflicted,
    bisectionSplits,
  };
}

export async function runSpeculativeTournament(opts: TournamentOptions): Promise<TournamentReceipt> {
  const t0 = performance.now(),
    baseCommit = gitMust(["rev-parse", opts.baseRef ?? "HEAD"], opts.repoRoot);
  const baseTree = gitMust(["rev-parse", `${baseCommit}^{tree}`], opts.repoRoot);
  const mgr = new ShellDropResidencyManager(
    opts.baseFiles ? createBaseSnapshot(opts.baseFiles) : loadBaseSnapshotFromGit(opts.repoRoot, baseCommit),
  );
  for (const c of opts.candidates)
    mgr.spawnAgent(c.id, { writes: c.writes, ...(c.deletes ? { deletes: c.deletes } : {}) });
  const evaluated = await mapBounded(
    opts.candidates,
    Math.max(1, Math.min(32, Math.floor(opts.concurrency ?? 8))),
    async (c) => {
      const s = performance.now(),
        v = await mgr.withEphemeralView(c.id, (view) => opts.evaluateStage1(c, view));
      return {
        id: c.id,
        passed: v.passed,
        score: v.score,
        reason: v.reason,
        durationMs: Math.round(performance.now() - s),
      };
    },
  );
  const byId = new Map(opts.candidates.map((c) => [c.id, c])),
    cap = Math.max(0, Math.floor(opts.maxWinners ?? opts.candidates.length));
  const ranked = evaluated.filter((r) => r.passed).toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const eliminated = [...evaluated.filter((r) => !r.passed).map((r) => r.id), ...ranked.slice(cap).map((r) => r.id)];
  const commits: FoldCandidateCommit[] = [];
  for (const s of ranked.slice(0, cap)) {
    const o = byId.get(s.id);
    if (o) commits.push({ id: s.id, commitOid: materializeOverlayCommit(opts.repoRoot, baseCommit, o) });
  }
  const f = foldCommitsWithBisection(opts.repoRoot, baseCommit, commits);
  return {
    schema: "siso.isolate.tournament/1",
    ok: f.accepted.length > 0,
    baseCommit,
    baseTree,
    winningCommitOid: f.winningCommitOid,
    winningTreeOid: f.winningTreeOid,
    evaluated,
    eliminated,
    accepted: f.accepted,
    conflicted: f.conflicted,
    bisectionSplits: f.bisectionSplits,
    worktreesCreated: 0,
    activeResidentViewsAfter: mgr.stats().activeResidentViews,
    durationMs: Math.round(performance.now() - t0),
  };
}
