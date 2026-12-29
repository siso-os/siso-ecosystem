// SPDX-License-Identifier: MIT
import { relative, resolve } from 'node:path';
import type { telemetry } from './actions.ts';
import type { execute } from './probes.ts';
import type { smells, testValue } from './static.ts';
import { pct } from './stats.ts';

interface Evidence {
  ec1: ReturnType<typeof smells>;
  ec2: Awaited<ReturnType<typeof telemetry>>;
  ec3: ReturnType<typeof execute>['ec3'];
  ec6: ReturnType<typeof testValue>;
}

interface Cut {
  id: string;
  evidence: string;
  action: string;
  estimatedCutPct: number | null;
  files?: string[];
  command?: string;
}

export const remedies: Record<string, string> = {
  GHA_UNCACHED_APT_OR_TOOL_INSTALL: 'Cache verified tool downloads by OS, architecture and pinned version.',
  GHA_FULL_GIT_FETCH: 'Use fetch-depth: 1 only after checking that no step needs older commits.',
  GHA_CONCURRENCY_CAP: 'Measure spare runner slots before raising max-parallel.',
  GHA_NO_CACHE_ENV: 'Enable NODE_COMPILE_CACHE in a job-private directory and check clean-build parity.',
  GHA_SERIAL_TEST_LOOP: 'Shard independent tests across parallel jobs and verify the union matches the full suite.',
  GHA_LEGACY_TOOLCHAIN: 'Compare a native tool against the current compiler or linter on identical inputs and diagnostics.',
  GHA_TIMEOUT_BLOAT: 'Measure p95, isolate hangs and split long steps before tightening the timeout.',
  GHA_MISSING_CANCEL_IN_PROGRESS: 'Group runs by workflow and PR number and enable cancel-in-progress for pull requests.',
  GHA_UNACTIVATED_NATIVE_CRATES: 'Hydrate verified native binaries before checks. Compare time and output against the fallback.',
  GHA_WHOLE_WORKFLOW_DIFF_GATE:
    'Gate heavy lanes on per-lane scripts and source paths instead of the entire workflow YAML so pin bumps do not trigger every lane.',
  GHA_RUNNER_TIER_POLLUTION:
    'Route jobs with timeout-minutes >= 20 onto heavy runners instead of CHECKS_RUNS_ON or *-lite pools so fast checks never queue behind long builds.',
  GHA_EPHEMERAL_CARGO_TARGET:
    'Keep CARGO_TARGET_DIR inside a cached workspace directory or persist it with Swatinem/rust-cache or actions/cache across runs.',
  GHA_DEAD_CACHE_SAVE: 'Move main-branch actions/cache/save steps into a job that actually executes on push to refs/heads/main.',
  GHA_LOW_MAX_PARALLEL:
    'Raise max-parallel on hosted ubuntu-* matrix jobs with >= 4 entries (for example to 8) instead of serializing them at 1 or 2. '
    + 'If no landing waits for the workflow, keep 2 and write `# landings wait for the same machines` beside it.',
  GHA_RUST_SLOW_LINKER:
    'Link with lld or mold (RUSTFLAGS="-C link-arg=-fuse-ld=lld" or .cargo/config.toml), or pin Rust 1.90+ on x86_64-unknown-linux-gnu, which uses lld '
    + 'by default. Add sccache and cargo-nextest, then compare link and test time on the same commit.',
  GHA_MISSING_CONCURRENCY_BLOCK:
    'Add a top-level concurrency block grouped by workflow and PR number with cancel-in-progress, so a new push replaces the run it supersedes.',
  GHA_MISSING_BASELINE_RATCHET:
    'Run siso ci-bench --repo . --write-baseline and commit .github/ci-bench.baseline.json, so a new smell fails the pull request that adds it.',
  GHA_STALE_AUDITED_KIT:
    'Read kit.lock dynamically or update AUDITED_KIT automatically on kit delivery, and add a parity test so static caches keep hitting.',
};

function actionsCuts(ec2: Evidence['ec2']): Cut[] {
  if (!('topJobs' in ec2)) return [];
  const cuts: Cut[] = [];
  if (ec2.waitSharePct >= 30) {
    const jobs = ec2.topJobs.filter(j => j.waitSeconds > 0).slice(0, 3).map(j => j.name + ' (' + j.waitSeconds + 's total)');
    cuts.push({
      id: 'queue',
      evidence: 'Queue p50 ' + ec2.queueWaitP50Sec + 's · ' + ec2.waitSharePct + '% waiting · ' + jobs.join(', '),
      action: 'Set concurrency.cancel-in-progress for superseded PRs and separate short checks from batch runners.',
      estimatedCutPct: ec2.waitSharePct,
    });
  }
  const job = ec2.slowestJob;
  if (job?.computeP50 && job.computeP50 >= 45) {
    cuts.push({
      id: 'compute',
      evidence: job.name + ' · compute p50 ' + job.computeP50 + 's',
      action: 'Split into two balanced parallel shards, cache shared inputs and verify complete test coverage.',
      estimatedCutPct: pct(job.computeSeconds / 2, ec2.sampledJobSeconds),
    });
  }
  return cuts;
}

export function cutPlan({ ec1, ec2, ec3, ec6 }: Evidence, root: string) {
  const cuts = actionsCuts(ec2);
  const groups = new Map<string, string[]>();
  for (const { id, file } of ec1.workflows) {
    const files = groups.get(id) ?? [];
    files.push(file.includes('/') ? file : '.github/workflows/' + file);
    groups.set(id, files);
  }
  for (const [id, files] of groups) {
    cuts.push({ id, files, evidence: files.join(', '), action: remedies[id] ?? 'Review the flagged jobs.', estimatedCutPct: null });
  }
  for (const probe of ec3.probes) {
    if (probe.exitCode || probe.cacheReuseRatio >= 1.1) continue;
    cuts.push({
      id: 'cache',
      evidence: probe.name + ' · cold ' + Math.round(probe.coldWallMs) + 'ms · warm ' + Math.round(probe.warmWallMs) + 'ms',
      action: 'Check cache hits and key by lockfile and toolchain. Repeat the cold and warm comparison.',
      estimatedCutPct: null,
    });
  }
  if (ec6.zeroAssertions.length || ec6.tautologies) {
    const path = relative(resolve(import.meta.dirname, '../../..'), root) || '.';
    const quoted = "'" + path.replaceAll("'", "'\\''") + "'";
    cuts.push({
      id: 'test-value',
      evidence: ec6.zeroAssertions.length + ' files without assertions · ' + ec6.tautologies + ' tautologies',
      action: 'From the Bedrock root, audit JS/TS tests with injected faults. Keep regression coverage.',
      command: 'node bin/siso.ts ci-bench --repo=' + quoted + ' --audit-test-value --faults 10',
      estimatedCutPct: null,
    });
  }
  // The two scenarios are upper estimates of sampled job time. Unmeasured opportunities follow by file count.
  return cuts.toSorted((a, b) => (b.estimatedCutPct ?? -1) - (a.estimatedCutPct ?? -1) || (b.files?.length ?? 0) - (a.files?.length ?? 0));
}
