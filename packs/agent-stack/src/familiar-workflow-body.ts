// Familiar v1 core T3 workflow body renderer: sync -> preflight -> radar -> snapshot -> work -> guard+verify -> judge -> ask -> real PR ship.

export function renderCoreFamiliarBody(): string {
  return `
const familiar = workflow(
  "familiar",
  {
    version: 1,
    payload: FamiliarInput,
    concurrency: 1,
    asks: { landPr: "Land Familiar PR?" },
    onEnd: (payload, end) =>
      Effect.gen(function* () {
        const runScratch = join(SCRATCH_BASE, end.id);
        if (existsSync(runScratch)) rmSync(runScratch, { recursive: true, force: true });
        if (!payload.dryRun && existsSync(join(payload.repo, ".git"))) {
          yield* recordTrace(payload.repo, end.id, "onEnd", "familiar-workflow", "none", end.outcome === "completed" ? 0 : 1);
        }
      }),
  },
  Effect.fn(function* (payload, run) {
    yield* title(\`Familiar: \${payload.repo.split("/").pop() ?? "repo"}\${payload.dryRun ? " (dry-run)" : ""}\`);
    yield* tags(payload.dryRun ? ["familiar", "dry-run"] : ["familiar"]);

    // Hold repo lock ONLY around sync -> preflight -> radar -> work -> guard -> judge; release BEFORE any 2-day ask()!
    const prepared = yield* within(
      "familiar-repo",
      { limit: 1 },
      Effect.gen(function* () {
        if (!payload.dryRun) {
          yield* step("sync-repo", { returns: Schema.Void }, Effect.gen(function* () {
            yield* runExec("git", ["fetch", "origin", BASE_BRANCH], payload.repo);
            yield* runNodeCli(FAMILIAR_BIN, ["sync-outcomes", payload.repo, "--json"]);
          }));
        }

        const pre = yield* step(
          "preflight",
          { returns: PreflightOut },
          Effect.gen(function* () {
            const args = [
              "preflight", payload.repo, "--scratch-base", SCRATCH_BASE,
              "--run-id", run.id, "--worker-id", "author", "--idempotent-scratch", "--json",
            ];
            if (payload.allowLocalHead) args.push("--allow-local-head");
            if (payload.allowDeflationOnly) args.push("--allow-deflation-only");
            if (typeof payload.laneUsedPct === "number") args.push("--lane-used-pct", String(payload.laneUsedPct));
            if (typeof payload.openPrs === "number") args.push("--open-prs", String(payload.openPrs));
            const parsed = parseJsonStrict<typeof PreflightOut.Type>(yield* runNodeCli(FAMILIAR_BIN, args), "preflight");
            if (!payload.dryRun) yield* recordTrace(payload.repo, run.id, "preflight", "siso-familiar", "none", parsed.ok ? 0 : 1);
            return {
              ok: Boolean(parsed.ok), blockers: parsed.blockers ?? [],
              warnings: parsed.warnings ?? [], scratchDir: parsed.scratchDir ?? null,
            };
          }),
        );
        if (!pre.ok) return { kind: "skip" as const, reason: \`preflight blocked: \${pre.blockers.join("; ")}\` };

        const radar = yield* step(
          "radar",
          { returns: RadarOut },
          Effect.gen(function* () {
            const parsed = parseJsonStrict<{
              status: "selected" | "quiet-settle"; objective: typeof ObjectiveOut.Type | null; quietReason: string | null;
            }>(yield* runNodeCli(FAMILIAR_BIN, ["radar", payload.repo, "--json"]), "radar");
            if (!payload.dryRun) yield* recordTrace(payload.repo, run.id, "radar", "siso-familiar", "none", 0);
            return {
              status: parsed.status,
              objective: parsed.objective ? {
                id: parsed.objective.id, category: parsed.objective.category, title: parsed.objective.title,
                dir: parsed.objective.dir, files: parsed.objective.files, redCmd: parsed.objective.redCmd,
                emv: parsed.objective.emv, evidence: parsed.objective.evidence,
              } : null,
              quietReason: parsed.quietReason ?? null,
            };
          }),
        );
        if (radar.status === "quiet-settle" || !radar.objective) {
          return { kind: "skip" as const, reason: radar.quietReason ?? "quiet-settle at $0" };
        }
        const obj = radar.objective;
        yield* title(\`Familiar: \${obj.id} (EMV \${obj.emv})\`);

        const snapshotPath = yield* step(
          "snapshot",
          { returns: Schema.String },
          Effect.gen(function* () {
            const out = join(SCRATCH_BASE, run.id, "oracle-snapshot.json");
            const r = yield* runNodeCli(FAMILIAR_BIN, ["snapshot", payload.repo, "--out", out]);
            if (r.status !== 0) throw new Error(\`oracle snapshot failed: \${r.stderr}\`);
            return out;
          }),
        );
        if (payload.dryRun) {
          return { kind: "stop" as const, reason: \`dry-run selected \${obj.id} (\${obj.title}) with snapshot \${snapshotPath}\` };
        }

        const work = yield* agent.try("author-work", {
          project: payload.repo, ...TARGET_ENV, model: AUTHOR_MODEL,
          workspace: { type: "worktree", baseRef: BASE_REF, startFromOrigin: true },
          runtimeMode: "auto", timeout: "45 minutes", title: \`Familiar author: \${obj.id}\`,
          brief: [
            \`You are Familiar's pinned author worker (\${AUTHOR_VENDOR}). Fix ONLY this single bounded objective:\`,
            \`- Objective ID: \${obj.id} (\${obj.category})\`, \`- Title: \${obj.title}\`,
            \`- Evidence: \${obj.evidence}\`, \`- Files hint: \${obj.files.join(", ") || "(inspect repo)"}\`,
            \`- Required RED->GREEN check: \${obj.redCmd}\`, "",
            "Hard rules (kernel/hash enforced):",
            "1. Existing tests, hooks, workflows, package.json, and .familiar/policy.json are immutable.",
            "2. ADDING a new regression test file with real assertions (zero .skip/.todo) IS allowed and encouraged.",
            "3. Keep diff focused on this objective, run the RED->GREEN check, and return changedFiles, verifyCmd, verifyExitCode, and worktreePath.",
          ].join("\\n"),
          returns: WorkOut,
        });
        if (work.outcome === "failed") {
          yield* step("scar-author-failed", { returns: Schema.Void },
            Effect.asVoid(runNodeCli(FAMILIAR_BIN, ["echo", payload.repo, "--spell", "familiar", "--severity", "scar", "--exit-code", "1"])));
          return { kind: "stop" as const, reason: \`author worker failed: \${work.reason}\` };
        }
        if (!work.value.worktreePath || resolve(work.value.worktreePath) === resolve(payload.repo)) {
          return { kind: "stop" as const, reason: "guard rejected work: author returned invalid or non-isolated worktreePath" };
        }
        if (work.value.verifyExitCode !== 0) {
          return { kind: "stop" as const, reason: \`author verification failed (exit \${work.value.verifyExitCode})\` };
        }

        const guard = yield* step(
          "guard-check",
          { returns: GuardOut },
          Effect.gen(function* () {
            const targetDir = work.value.worktreePath;
            const args = ["guard-check", targetDir, "--snapshot", snapshotPath, "--author", AUTHOR_VENDOR, "--judge", JUDGE_VENDOR, "--json"];
            for (const f of work.value.changedFiles) args.push("--changed", f);
            const parsed = parseJsonStrict<{
              ok: boolean; changedFiles?: string[]; diffLoc?: number; violations: { code: string; path: string; detail: string }[];
            }>(yield* runNodeCli(FAMILIAR_BIN, args), "guard-check");
            if (!parsed.ok) {
              yield* recordTrace(payload.repo, run.id, "guard-check", "siso-familiar", "none", 1);
              return {
                ok: false, violationCount: parsed.violations.length,
                changedFiles: parsed.changedFiles ?? [], diffLoc: parsed.diffLoc ?? 0,
                summary: parsed.violations.map((v) => \`\${v.code}:\${v.path}\`).join(", "),
              };
            }
            const vRes = yield* runNodeCli(FAMILIAR_BIN, [
              "exec", targetDir, "--snapshot", snapshotPath, "--scratch", join(SCRATCH_BASE, run.id, "verify"),
              "--allow-host-fallback", "--json", "--", "sh", "-c", VERIFY_CMD,
            ]);
            const vParsed = parseJsonStrict<{ ok: boolean; exitCode: number; membrane: { ok: boolean } }>(vRes, "membrane-verify");
            const clean = Boolean(vParsed.ok && vParsed.membrane.ok);
            yield* recordTrace(payload.repo, run.id, "guard-check", "siso-familiar", "none", clean ? 0 : 1);
            return {
              ok: clean, violationCount: clean ? 0 : 1,
              changedFiles: parsed.changedFiles ?? [], diffLoc: parsed.diffLoc ?? 0,
              summary: clean ? "clean" : \`verify command failed inside membrane (exit \${vParsed.exitCode})\`,
            };
          }),
        );
        if (!guard.ok) {
          yield* step("scar-guard-violation", { returns: Schema.Void },
            Effect.asVoid(runNodeCli(FAMILIAR_BIN, ["echo", payload.repo, "--spell", "familiar", "--severity", "scar", "--exit-code", "2"])));
          return { kind: "stop" as const, reason: \`guard rejected work: \${guard.summary}\` };
        }

        const judge = yield* agent.try("cross-vendor-judge", {
          project: payload.repo,
          workspace: { type: "existing_worktree", worktreePath: work.value.worktreePath },
          ...TARGET_ENV, model: JUDGE_MODEL, interactionMode: "plan", timeout: "20 minutes",
          title: \`Familiar judge (\${JUDGE_VENDOR}): \${obj.id}\`,
          brief: [
            \`You are Familiar's READ-ONLY cross-vendor judge (\${JUDGE_VENDOR} reviewing \${AUTHOR_VENDOR}).\`,
            "Do NOT edit any files. Inspect git diff and test output for:",
            \`- Objective: \${obj.id} — \${obj.title}\`, \`- Author summary: \${work.value.summary}\`,
            \`- Git-verified changed files: \${guard.changedFiles.join(", ")} (\${guard.diffLoc} LOC)\`,
            \`- Membrane verify: \${VERIFY_CMD} (passed)\`, "",
            "Reject if the diff weakens tests, has scope creep, leaks secrets, or would not be merged by a strict maintainer.",
          ].join("\\n"),
          returns: JudgeOut,
        });
        if (judge.outcome === "failed" || !judge.value.approved) {
          return { kind: "stop" as const, reason: \`cross-vendor judge rejected: \${judge.outcome === "failed" ? judge.reason : judge.value.reason}\` };
        }
        return { kind: "ready" as const, objective: obj, work: work.value, guard, judge: judge.value };
      }),
    );

    if (prepared.kind === "skip") return yield* skip(prepared.reason);
    if (prepared.kind === "stop") return yield* stop(prepared.reason);

    let openDraft = false;
    if (payload.requireApproval !== false) {
      const ans = yield* ask("land-pr", {
        kind: "landPr", title: \`Open PR for \${prepared.objective.id}: \${prepared.objective.title}?\`,
        choices: ["open-pr", "open-draft-pr", "discard"],
        data: { objective: prepared.objective, work: prepared.work, guard: prepared.guard, judge: prepared.judge },
        timeout: "2 days",
      });
      if (Option.isNone(ans) || (ans.value.choice !== "open-pr" && ans.value.choice !== "open-draft-pr")) {
        return yield* stop("human declined PR");
      }
      openDraft = ans.value.choice === "open-draft-pr";
    }

    const shipped = yield* step(
      "ship-pr",
      { returns: ShipPrOut },
      Effect.gen(function* () {
        const scratchDir = join(SCRATCH_BASE, run.id);
        mkdirSync(scratchDir, { recursive: true });
        const metaPath = join(scratchDir, "ship-meta.json");
        writeFileSync(metaPath, JSON.stringify({
          objectiveId: prepared.objective.id, objectiveTitle: prepared.objective.title,
          objectiveCategory: prepared.objective.category, objectiveDir: prepared.objective.dir,
          changedFiles: prepared.guard.changedFiles, diffLoc: prepared.guard.diffLoc,
          verifyCmd: VERIFY_CMD, verifyOutput: \`passed inside oracle membrane (\${prepared.work.summary.slice(0, 200)})\`,
          judgeSummary: prepared.judge.reason, authorVendor: AUTHOR_VENDOR, judgeVendor: JUDGE_VENDOR, baseBranch: BASE_BRANCH,
        }, null, 2));
        const args = ["ship-pr", prepared.work.worktreePath, "--repo", payload.repo, "--run-id", run.id, "--meta", metaPath, "--kind", "work", "--json"];
        if (openDraft) args.push("--draft");
        const parsed = parseJsonStrict<typeof ShipPrOut.Type>(yield* runNodeCli(FAMILIAR_BIN, args), "ship-pr");
        yield* recordTrace(payload.repo, run.id, "ship-pr", "siso-familiar", "reversible", parsed.ok ? 0 : 1);
        return { ok: Boolean(parsed.ok), prUrl: parsed.prUrl ?? null, branch: parsed.branch ?? null, commitSha: parsed.commitSha ?? null, error: \
parsed.error ?? null };
      }),
    );
    if (!shipped.ok || !shipped.prUrl) return yield* stop(\`ship-pr failed: \${shipped.error ?? "unknown error"}\`);

    return {
      status: "pr-opened", prUrl: shipped.prUrl, branch: shipped.branch, commitSha: shipped.commitSha,
      objective: prepared.objective.id, changedFiles: prepared.guard.changedFiles, diffLoc: prepared.guard.diffLoc, judgeReason: prepared.judge.reason,
    };
  }),
);
`
}
