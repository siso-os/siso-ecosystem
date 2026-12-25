// Familiar v1 real weekly <=10% tithe workflow renderer: gate -> pick -> snapshot -> author -> verify -> judge -> ask -> real PR ship.

export function renderTitheWorkflowBody(titheAt: string): string {
  return `
// Weekly <=10% gated self-improvement tithe (safe by default: requires store key familiar/tithe-enabled = true)
workflow(
  "familiar-tithe",
  {
    version: 1,
    payload: Tick,
    triggers: [daily(${JSON.stringify(titheAt)}, { weekdays: [0] })],
    concurrency: 1,
    asks: { approveTithe: "Approve Tithe PR?" },
    onEnd: (_payload, end) =>
      Effect.sync(() => {
        const runScratch = join(SCRATCH_BASE, end.id);
        if (existsSync(runScratch)) rmSync(runScratch, { recursive: true, force: true });
      }),
  },
  Effect.fn(function* (tick, run) {
    yield* title(\`Familiar tithe \${tick.scheduledAt.slice(0, 10)}\`);
    yield* tags(["familiar", "tithe"]);
    const enabled = yield* step(
      "check-tithe-enabled",
      { returns: Schema.Boolean },
      Effect.map(titheEnabled.get, (v) => Option.getOrElse(v, () => false)),
    );
    if (!enabled) return yield* skip("tithe schedule disabled (enable via: t3 workflow store set familiar/tithe-enabled true)");
    const repo = yield* step(
      "load-tithe-repo",
      { returns: Schema.String },
      Effect.map(targetRepoStore.get, (v) => Option.getOrElse(v, () => DEFAULT_REPO)),
    );
    const check = yield* step(
      "tithe-gate",
      { returns: TitheCheckOut },
      Effect.gen(function* () {
        const parsed = parseJsonStrict<{
          ok: boolean; budget: { reason: string | null; remainingTitheTokens: number }; steward: { wake: boolean; echoes: number };
        }>(yield* runNodeCli(FAMILIAR_BIN, ["tithe-check", repo, "--tokens", "12000", "--spell", "familiar", "--json"]), "tithe-check");
        return {
          ok: Boolean(parsed.ok),
          reason: parsed.budget.reason ?? (parsed.steward.wake ? null : "steward wake threshold not met"),
          remainingTitheTokens: parsed.budget.remainingTitheTokens,
          wake: Boolean(parsed.steward.wake),
          echoes: parsed.steward.echoes,
        };
      }),
    );
    if (!check.ok) return yield* skip(\`tithe skipped: \${check.reason ?? "gate refused"}\`);

    const prepared = yield* within(
      "familiar-repo",
      { limit: 1 },
      Effect.gen(function* () {
        const target = yield* step(
          "tithe-pick",
          { returns: TitheTargetOut },
          Effect.gen(function* () {
            const rad = parseJsonStrict<{ candidates?: typeof ObjectiveOut.Type[] }>(
              yield* runNodeCli(FAMILIAR_BIN, ["radar", repo, "--no-verify-probe", "--no-gh", "--json"]),
              "tithe-radar",
            );
            const selfCats = new Set(["boot-ablation", "doc-bullshit", "unvaccinated-fix", "headroom-deflate"]);
            const selfCand = (rad.candidates ?? []).find((c) => selfCats.has(c.category));
            if (selfCand) {
              return {
                found: true, id: selfCand.id, category: selfCand.category, title: selfCand.title,
                files: selfCand.files, redCmd: selfCand.redCmd, evidence: selfCand.evidence,
              };
            }
            const cant = parseJsonStrict<{ candidates?: { signature: string; runs: number }[] }>(
              yield* runNodeCli(FAMILIAR_BIN, ["cantrips", repo, "--json"]),
              "tithe-cantrips",
            );
            const topCantrip = cant.candidates?.[0];
            if (topCantrip) {
              return {
                found: true, id: "cantrip-distill", category: "boot-ablation",
                title: \`Distill recurring \${topCantrip.runs}x workflow cantrip\`,
                files: [], redCmd: VERIFY_CMD, evidence: \`recurring sequence: \${topCantrip.signature}\`,
              };
            }
            return { found: false, id: "", category: "", title: "", files: [], redCmd: "", evidence: "" };
          }),
        );
        if (!target.found) return { kind: "skip" as const, reason: "no subtractive, vaccine, or cantrip tithe target found" };

        const snapshotPath = yield* step(
          "tithe-snapshot",
          { returns: Schema.String },
          Effect.gen(function* () {
            const out = join(SCRATCH_BASE, run.id, "oracle-snapshot.json");
            const r = yield* runNodeCli(FAMILIAR_BIN, ["snapshot", repo, "--out", out]);
            if (r.status !== 0) throw new Error(\`tithe snapshot failed: \${r.stderr}\`);
            return out;
          }),
        );

        const work = yield* agent.try("tithe-author", {
          project: repo, ...TARGET_ENV, model: AUTHOR_MODEL,
          workspace: { type: "worktree", baseRef: BASE_REF, startFromOrigin: true },
          runtimeMode: "auto", timeout: "30 minutes", title: \`Familiar tithe author: \${target.id}\`,
          brief: [
            \`You are Familiar's <=10% TITHE self-improvement worker (\${AUTHOR_VENDOR}).\`,
            \`- Target: \${target.id} (\${target.category}) — \${target.title}\`,
            \`- Evidence: \${target.evidence}\`, \`- Files hint: \${target.files.join(", ") || "(inspect repo)"}\`,
            \`- Required check: \${target.redCmd}\`, "",
            "Strict tithe rules (machine-enforced):",
            "1. Subtractive-only on AGENTS.md/CLAUDE.md/SKILL.md/SPELL.md (after bytes <= before bytes) unless accompanied by a verified eval receipt.",
            "2. NEVER edit .familiar/, guards, workflows, package.json, or existing tests. New regression tests or ScarVaccines ARE allowed.",
            "3. Return changedFiles, summary, verifyCmd, verifyExitCode, and worktreePath.",
          ].join("\\n"),
          returns: WorkOut,
        });
        if (work.outcome === "failed" || work.value.verifyExitCode !== 0 || !work.value.worktreePath || resolve(work.value.worktreePath) === resolve(repo)) {
          return { kind: "stop" as const, reason: \`tithe author failed or returned invalid worktree\` };
        }

        const guard = yield* step(
          "tithe-verify",
          { returns: GuardOut },
          Effect.gen(function* () {
            const targetDir = work.value.worktreePath;
            const args = ["guard-check", targetDir, "--snapshot", snapshotPath, "--author", AUTHOR_VENDOR, "--judge", JUDGE_VENDOR, "--json"];
            for (const f of work.value.changedFiles) args.push("--changed", f);
            const parsed = parseJsonStrict<{
              ok: boolean; changedFiles?: string[]; diffLoc?: number; violations: { code: string; path: string }[];
            }>(yield* runNodeCli(FAMILIAR_BIN, args), "tithe-guard");
            if (!parsed.ok) {
              return {
                ok: false, violationCount: parsed.violations.length, changedFiles: parsed.changedFiles ?? [],
                diffLoc: parsed.diffLoc ?? 0, summary: parsed.violations.map((v) => \`\${v.code}:\${v.path}\`).join(", "),
              };
            }
            for (const f of parsed.changedFiles ?? []) {
              if (/^vaccines[/].*[.]json$/i.test(f)) {
                const vc = yield* runNodeCli(FAMILIAR_BIN, ["vaccine-check", join(targetDir, f), "--json"]);
                if (vc.status !== 0) {
                  return { ok: false, violationCount: 1, changedFiles: parsed.changedFiles ?? [], diffLoc: parsed.diffLoc ?? 0, summary: \`vaccine-check \
failed: \${f}\` };
                }
              }
            }
            const vRes = yield* runNodeCli(FAMILIAR_BIN, [
              "exec", targetDir, "--snapshot", snapshotPath, "--scratch", join(SCRATCH_BASE, run.id, "verify"),
              "--allow-host-fallback", "--json", "--", "sh", "-c", VERIFY_CMD,
            ]);
            const vParsed = parseJsonStrict<{ ok: boolean; exitCode: number; membrane: { ok: boolean } }>(vRes, "tithe-membrane");
            const clean = Boolean(vParsed.ok && vParsed.membrane.ok);
            return {
              ok: clean, violationCount: clean ? 0 : 1, changedFiles: parsed.changedFiles ?? [],
              diffLoc: parsed.diffLoc ?? 0, summary: clean ? "clean" : \`tithe verify failed (exit \${vParsed.exitCode})\`,
            };
          }),
        );
        if (!guard.ok) return { kind: "stop" as const, reason: \`tithe guard rejected: \${guard.summary}\` };

        const judge = yield* agent.try("tithe-judge", {
          project: repo, workspace: { type: "existing_worktree", worktreePath: work.value.worktreePath },
          ...TARGET_ENV, model: JUDGE_MODEL, interactionMode: "plan", timeout: "15 minutes",
          title: \`Familiar tithe judge (\${JUDGE_VENDOR}): \${target.id}\`,
          brief: [
            \`You are Familiar's READ-ONLY cross-vendor tithe judge (\${JUDGE_VENDOR} reviewing \${AUTHOR_VENDOR}).\`,
            \`Target: \${target.id} — \${target.title}\`, \`Changed files: \${guard.changedFiles.join(", ")} (\${guard.diffLoc} LOC)\`,
            "Verify this self-improvement genuinely shrinks bloat or adds a real negative-control vaccine/test without weakening any check.",
          ].join("\\n"),
          returns: JudgeOut,
        });
        if (judge.outcome === "failed" || !judge.value.approved) {
          return { kind: "stop" as const, reason: \`tithe judge rejected: \${judge.outcome === "failed" ? judge.reason : judge.value.reason}\` };
        }
        return { kind: "ready" as const, target, work: work.value, guard, judge: judge.value };
      }),
    );

    if (prepared.kind === "skip") return yield* skip(prepared.reason);
    if (prepared.kind === "stop") return yield* stop(prepared.reason);

    const decision = yield* ask("approve-tithe", {
      kind: "approveTithe",
      title: \`Open Tithe PR for \${prepared.target.id} (\${check.echoes} echoes, \${check.remainingTitheTokens} tokens left)?\`,
      choices: ["open-pr", "open-draft-pr", "discard"],
      data: { check, target: prepared.target, guard: prepared.guard, judge: prepared.judge },
      timeout: "3 days",
    });
    if (Option.isNone(decision) || (decision.value.choice !== "open-pr" && decision.value.choice !== "open-draft-pr")) {
      return yield* stop("tithe PR declined by operator");
    }

    const shipped = yield* step(
      "ship-tithe-pr",
      { returns: ShipPrOut },
      Effect.gen(function* () {
        const scratchDir = join(SCRATCH_BASE, run.id);
        mkdirSync(scratchDir, { recursive: true });
        const metaPath = join(scratchDir, "tithe-ship-meta.json");
        writeFileSync(metaPath, JSON.stringify({
          objectiveId: prepared.target.id, objectiveTitle: prepared.target.title, objectiveCategory: prepared.target.category,
          changedFiles: prepared.guard.changedFiles, diffLoc: prepared.guard.diffLoc, verifyCmd: VERIFY_CMD,
          verifyOutput: \`tithe verified clean (\${prepared.work.summary.slice(0, 200)})\`,
          judgeSummary: prepared.judge.reason, authorVendor: AUTHOR_VENDOR, judgeVendor: JUDGE_VENDOR, baseBranch: BASE_BRANCH,
        }, null, 2));
        const args = ["ship-pr", prepared.work.worktreePath, "--repo", repo, "--run-id", run.id, "--meta", metaPath, "--kind", "tithe", "--label", "tithe", \
"--tokens", "12000", "--json"];
        if (decision.value.choice === "open-draft-pr") args.push("--draft");
        const parsed = parseJsonStrict<typeof ShipPrOut.Type>(yield* runNodeCli(FAMILIAR_BIN, args), "ship-tithe-pr");
        return { ok: Boolean(parsed.ok), prUrl: parsed.prUrl ?? null, branch: parsed.branch ?? null, commitSha: parsed.commitSha ?? null, error: \
parsed.error ?? null };
      }),
    );
    if (!shipped.ok || !shipped.prUrl) return yield* stop(\`ship-tithe-pr failed: \${shipped.error ?? "unknown error"}\`);

    yield* step("record-tithe-wake", { returns: Schema.Void },
      Effect.asVoid(runNodeCli(FAMILIAR_BIN, ["tithe-check", repo, "--tokens", "12000", "--spell", "familiar", "--record-wake", "--json"])));

    return { status: "tithe-pr-opened", prUrl: shipped.prUrl, branch: shipped.branch, commitSha: shipped.commitSha, target: prepared.target.id };
  }),
);
`
}
