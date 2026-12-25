"""Synthetic paired cases. No private input, model or service."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path

file = (
    Path(__file__).resolve().parents[1]
    / "profiles/owner-continuation/scripts/check_handoff.py"
)
spec = importlib.util.spec_from_file_location("evidence", file)
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


def queue(n, shown):
    return {
        "schema": "siso.next-work/1",
        "tree": "R",
        "state": "idle",
        "counts": {**{"R" + str(i): 0 for i in range(8)}, "H": n, "held": 0},
        "queue": [],
        "held": [],
        "human": [{"id": str(i)} for i in range(shown)],
    }


class Acceptance(unittest.TestCase):
    def test_full_and_abbreviated_dependencies_both_remain_open(self):
        for visible in (0, 2, 3, 4):
            code, r = evidence.queue(queue(4, visible), "R")
            self.assertEqual(code, 1)
            self.assertFalse(r["outcome_verified"])
            self.assertEqual(r["human_not_shown"], 4 - visible)
            self.assertEqual(r["decision"], "record-dependency")
        with self.assertRaises(ValueError):
            evidence.queue(queue(1, 2), "R")

    def test_empty_queue_never_closes_a_goal(self):
        code, result = evidence.queue(queue(0, 0), "R")
        self.assertEqual(code, 1)
        self.assertEqual(result["decision"], "check-outcome")

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        self.goal = self.root / "goal"
        self.actual = self.root / "observed"
        self.binding = {
            "outcome": "shipping",
            "owner": "operations",
            "version": "v2",
            "revision": "r2",
        }
        self.goal.write_text(
            json.dumps(
                dict(self.binding, required=["primary", "retry"], controls=["control"])
            )
        )
        self.rows = [
            {"id": k, "status": "pass", "ref": "batch"}
            for k in ["primary", "retry", "control"]
        ]

    def run_check(self, *options):
        p = subprocess.run(
            [
                sys.executable,
                str(file),
                "cases",
                str(self.goal),
                str(self.actual),
                *options,
            ],
            text=True,
            capture_output=True,
            timeout=5,
            check=False,
        )
        return p.returncode, json.loads(p.stdout)

    def record(self, rows, **other):
        self.actual.write_text(json.dumps({**self.binding, "checks": rows, **other}))
        return sha256(self.actual.read_bytes()).hexdigest()

    def test_untrusted_self_report_has_no_acceptance(self):
        self.record(self.rows)
        code, r = self.run_check()
        self.assertEqual(code, 1)
        self.assertEqual(r["decision"], "check-receiver")
        self.assertFalse(r["outcome_verified"])

    def test_independent_pin_and_matching_cases(self):
        pin = self.record(self.rows)
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["decision"]), (0, "receiver-match"))
        self.assertEqual((r["required"], r["controls"]), (2, 1))
        self.assertTrue(r["receiver_digest_matched"])
        self.assertFalse(r["goal_digest_matched"])
        self.assertFalse(r["effects_checked"])
        self.assertFalse(r["outcome_verified"])

    def test_controls_are_required(self):
        for rows in [
            self.rows[:2],
            self.rows[:2] + [dict(self.rows[-1], status="fail")],
        ]:
            code, r = self.run_check("--receiver-sha256", self.record(rows))
            self.assertEqual(code, 1)
            self.assertEqual(r["decision"], "reconcile")

    def test_duplicate_substitution_at_constant_total(self):
        code, r = self.run_check(
            "--receiver-sha256", self.record([self.rows[0], self.rows[0], self.rows[2]])
        )
        self.assertEqual(code, 1)
        self.assertEqual(r["unresolved_positions"], {"duplicate": [1], "missing": [2]})

    def test_tampered_or_wrong_revision_is_not_an_observation(self):
        pin = self.record(self.rows)
        self.record(self.rows, revision="other")
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)
        wrong = sha256(self.actual.read_bytes()).hexdigest()
        self.assertEqual(self.run_check("--receiver-sha256", wrong)[0], 2)
        self.assertEqual(self.run_check("--receiver-sha256", "")[0], 2)

    def test_explicit_coverage_only_does_not_certify(self):
        self.record(self.rows)
        code, r = self.run_check("--coverage-only")
        self.assertEqual((code, r["decision"]), (0, "inspect-receipts"))
        self.assertFalse(r["outcome_verified"])

    def test_wait_must_match_a_pending_return_and_current_owner(self):
        waiting = [dict(self.rows[0], status="waiting", ref="job"), *self.rows[1:]]
        self.record(waiting)
        code, r = self.run_check()
        self.assertEqual((code, r["unconnected_waits"]), (1, [1]))
        self.assertEqual(r["decision"], "repair-return-path")
        pending = self.root / "pending"
        for job, expected in [("old", [1]), ("job", [])]:
            pending.write_text(json.dumps(dict(self.binding, pending=[job])))
            code, r = self.run_check("--pending", str(pending))
            self.assertEqual((code, r["unconnected_waits"]), (1, expected))
        pending.write_text(
            json.dumps({**self.binding, "owner": "other", "pending": ["job"]})
        )
        self.assertEqual(self.run_check("--pending", str(pending))[0], 2)

    def write_goal(self, data):
        self.goal.write_text(json.dumps(data))
        return sha256(self.goal.read_bytes()).hexdigest()

    def measure(self, *, goal_changes=None, omit_goal_pin=False, **changes):
        workload = {"easy": 2, "hard": 18}
        requirement = {
            "case": "primary",
            "before": 90,
            "at_most": 9,
            "unit": "minutes",
            "sample": 20,
            "scope": "field",
            "workload": workload,
        }
        if goal_changes:
            requirement.update(goal_changes)
        goal_pin = self.write_goal(
            {
                **self.binding,
                "required": ["primary", "retry"],
                "controls": ["control"],
                "effects": {"upkeep": requirement},
            }
        )
        measurement = {
            "before": 90,
            "amount": 9,
            "unit": "minutes",
            "sample": 20,
            "scope": "field",
            "before_workload": workload,
            "after_workload": workload,
        }
        self.rows[0]["observed"] = {**measurement, **changes}
        extra = {} if omit_goal_pin else {"goal_sha256": goal_pin}
        return self.record(self.rows, **extra)

    def test_pass_claim_misses_the_promised_benefit(self):
        code, r = self.run_check("--receiver-sha256", self.measure(amount=10))
        self.assertEqual((code, r["decision"]), (1, "review-effects"))
        self.assertEqual(r["effects"]["upkeep"]["status"], "missed")
        self.assertTrue(r["effects_checked"])
        self.assertTrue(r["goal_digest_matched"])

    def test_actual_boundary_and_unmeasured_dimensions(self):
        code, r = self.run_check("--receiver-sha256", self.measure())
        self.assertEqual((code, r["decision"]), (0, "effects-match"))
        self.assertEqual(r["effects"]["upkeep"]["status"], "met")
        self.assertEqual(r["effects"]["upkeep"]["change"], -81)
        self.assertEqual(sorted(r["unmeasured"]), ["cool", "flex", "society", "value"])
        self.assertTrue(r["effects_checked"])
        self.assertTrue(r["goal_digest_matched"])
        self.assertFalse(r["outcome_verified"])

    def test_receiver_baseline_mismatch_absence_and_bool_are_rejected(self):
        # Blocker 1: goal says before=90, receiver measured before=8 -> 9 (worse).
        code, r = self.run_check("--receiver-sha256", self.measure(before=8))
        self.assertEqual((code, r["decision"]), (1, "review-effects"))
        self.assertEqual(r["effects"]["upkeep"]["status"], "unknown")
        # Absent, bool, or negative receiver baseline must never match.
        for update in [{"before": None}, {"before": True}, {"before": False}, {"before": -1}]:
            with self.subTest(update=update):
                code, r = self.run_check("--receiver-sha256", self.measure(**update))
                self.assertEqual(code, 1)
                self.assertEqual(r["effects"]["upkeep"]["status"], "unknown")
        # Python True == 1 / False == 0 trap on before and sample.
        pin = self.measure(
            goal_changes={"before": 1, "at_most": 0, "sample": 1, "workload": {"only": 1}},
            before=True,
            amount=0,
            sample=1,
            before_workload={"only": 1},
            after_workload={"only": 1},
        )
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))
        pin = self.measure(
            goal_changes={"before": 1, "at_most": 0, "sample": 1, "workload": {"only": 1}},
            before=1,
            amount=0,
            sample=True,
            before_workload={"only": 1},
            after_workload={"only": 1},
        )
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))
        # Missing before key entirely.
        self.measure()
        self.rows[0]["observed"].pop("before")
        goal_pin = sha256(self.goal.read_bytes()).hexdigest()
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=goal_pin)
        )
        self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))

    def test_pinned_receipt_must_match_frozen_goal_and_stops_post_run_stripping(self):
        # Missing goal_sha256 in receiver report cannot certify effects.
        pin_unpinned = self.measure(omit_goal_pin=True)
        self.assertEqual(self.run_check("--receiver-sha256", pin_unpinned)[0], 2)
        # Changing or stripping effects in goal.json after the receiver ran fails with exit 2.
        pin = self.measure(amount=10)
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 1)
        edited = json.loads(self.goal.read_text())
        edited["effects"]["upkeep"]["at_most"] = 10
        self.goal.write_text(json.dumps(edited))
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)
        stripped = json.loads(self.goal.read_text())
        stripped.pop("effects")
        self.goal.write_text(json.dumps(stripped))
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)

    def test_simpson_mix_shift_and_incomparable_workloads_stay_unknown(self):
        # Blocker 2: 2*1 + 18*10 = 182 min vs 19*2 + 1*11 = 49 min (every stratum worse).
        pin = self.measure(
            goal_changes={"before": 182, "at_most": 60, "workload": {"easy": 2, "hard": 18}},
            before=182,
            amount=49,
            before_workload={"easy": 2, "hard": 18},
            after_workload={"easy": 19, "hard": 1},
        )
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["decision"]), (1, "review-effects"))
        self.assertEqual(r["effects"]["upkeep"]["status"], "unknown")
        # Baseline mix shifted away from goal, even if before_workload == after_workload.
        pin = self.measure(
            before_workload={"easy": 19, "hard": 1},
            after_workload={"easy": 19, "hard": 1},
        )
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))
        # Larger sample cannot validate paired totals.
        pin = self.measure(
            sample=25,
            before_workload={"easy": 2, "hard": 18},
            after_workload={"easy": 7, "hard": 18},
        )
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))
        # Dict key order independence still passes when strata match.
        pin = self.measure(
            before_workload={"hard": 18, "easy": 2},
            after_workload={"hard": 18, "easy": 2},
        )
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 0)

    def test_case_set_workloads_reject_raw_hashes_opaque_names_and_duplicates(self):
        # Verifier case-set membership (order independent).
        case_ids = [f"job-{i}" for i in range(20)]
        pin = self.measure(
            goal_changes={"workload": case_ids},
            before_workload=list(reversed(case_ids)),
            after_workload=case_ids,
        )
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 0)
        # Substituted member or duplicate member at constant length stays unknown.
        for bad_after in [case_ids[:-1] + ["job-99"], case_ids[:-1] + [case_ids[0]]]:
            pin = self.measure(
                goal_changes={"workload": case_ids},
                before_workload=case_ids,
                after_workload=bad_after,
            )
            code, r = self.run_check("--receiver-sha256", pin)
            self.assertEqual((code, r["effects"]["upkeep"]["status"]), (1, "unknown"))
        # Raw hashes, opaque human labels, negative/zero/bool strata or impossible counts fail with exit 2.
        raw_digest = sha256(json.dumps(case_ids).encode()).hexdigest()
        for bad_workload in [
            raw_digest,
            "ops-20",
            "A" * 64,
            {},
            {"easy": 2, "hard": 17},
            {"easy": 2, "hard": 19},
            {"easy": -2, "hard": 22},
            {"easy": 20, "zero": 0},
            {"easy": True, "hard": 19},
            ["job-0"] * 20,
            case_ids[:19],
        ]:
            with self.subTest(bad_workload=bad_workload):
                pin = self.measure(
                    goal_changes={"workload": bad_workload},
                    before_workload=bad_workload,
                    after_workload=bad_workload,
                )
                self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)

    def test_substitutions_and_missing_data_cannot_buy_a_pass(self):
        for update in [
            {"scope": "rehearsal"},
            {"sample": 2},
            {"sample": 25},
            {"unit": "hours"},
            {"amount": None},
            {"amount": True},
            {"amount": -1},
            {"amount": 9.0},
            {"before": 90.0},
            {"sample": 20.0},
            {"sample": True},
            {"before_workload": "ops-20"},
            {"after_workload": None},
        ]:
            with self.subTest(update=update):
                code, r = self.run_check("--receiver-sha256", self.measure(**update))
                self.assertEqual(code, 1)
                self.assertEqual(r["effects"]["upkeep"]["status"], "unknown")
        self.measure()
        self.rows[0].pop("observed")
        goal_pin = sha256(self.goal.read_bytes()).hexdigest()
        self.assertEqual(
            self.run_check(
                "--receiver-sha256", self.record(self.rows, goal_sha256=goal_pin)
            )[0],
            1,
        )
        # Floats in goal spec are rejected with exit 2 even when numerically equal to ints.
        for bad_goal in [{"before": 90.0}, {"at_most": 9.0}, {"sample": 20.0}]:
            with self.subTest(bad_goal=bad_goal):
                pin = self.measure(goal_changes=bad_goal)
                self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)

    def test_no_effect_claim_on_untrusted_or_failed_coverage(self):
        self.measure()
        for options in [[], ["--coverage-only"]]:
            code, r = self.run_check(*options)
            self.assertEqual(code, 1)
            self.assertNotIn("effects", r)
            self.assertFalse(r["effects_checked"])
            self.assertFalse(r["goal_digest_matched"])
        # Malformed or mismatched goal_sha256 fails with exit 2 even under --coverage-only.
        for bad_sha in [None, 123, "0" * 64]:
            self.record(self.rows, goal_sha256=bad_sha)
            self.assertEqual(self.run_check("--coverage-only")[0], 2)
            self.assertEqual(self.run_check()[0], 2)
        self.rows[-1]["status"] = "fail"
        goal_pin = sha256(self.goal.read_bytes()).hexdigest()
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=goal_pin)
        )
        self.assertEqual(code, 1)
        self.assertNotIn("effects", r)
        self.assertFalse(r["effects_checked"])

    def test_duplicate_json_keys_and_extra_rows_are_rejected(self):
        # Duplicate JSON key in report or goal fails with exit 2.
        dup_report = (
            '{"outcome":"shipping","owner":"operations","version":"v2","revision":"r2",'
            '"checks":[{"id":"primary","status":"fail","status":"pass","ref":"b"},'
            '{"id":"retry","status":"pass","ref":"b"},{"id":"control","status":"pass","ref":"b"}]}'
        )
        self.actual.write_text(dup_report)
        pin = sha256(self.actual.read_bytes()).hexdigest()
        self.assertEqual(self.run_check("--receiver-sha256", pin)[0], 2)
        # Extra check row blocks acceptance with exit 1.
        extra_rows = [*self.rows, {"id": "unexpected", "status": "pass", "ref": "batch"}]
        code, r = self.run_check("--receiver-sha256", self.record(extra_rows))
        self.assertEqual((code, r["decision"], r["extra_rows"]), (1, "reconcile", 1))

    def test_strict_improvement_vs_no_regression_guardrails_and_at_least_boundary(self):
        workload = {"group_a": 10, "group_b": 10}
        # Exact at_least boundary (before=5, at_least=10, amount=10 -> met; amount=9 -> missed).
        goal = {
            **self.binding,
            "required": ["primary", "retry"],
            "controls": ["control"],
            "effects": {
                "flex": {
                    "case": "primary",
                    "before": 5,
                    "at_least": 10,
                    "sample": 20,
                    "scope": "field",
                    "unit": "people",
                    "workload": workload,
                }
            },
            "guardrails": {
                "harm": {
                    "case": "control",
                    "before": 0,
                    "at_most": 0,
                    "sample": 20,
                    "scope": "field",
                    "unit": "incidents",
                    "workload": workload,
                }
            },
        }
        goal_pin = self.write_goal(goal)
        self.rows[0]["observed"] = {
            "before": 5,
            "amount": 10,
            "sample": 20,
            "scope": "field",
            "unit": "people",
            "before_workload": workload,
            "after_workload": workload,
        }
        self.rows[2]["observed"] = {
            "before": 0,
            "amount": 0,
            "sample": 20,
            "scope": "field",
            "unit": "incidents",
            "before_workload": workload,
            "after_workload": workload,
        }
        pin = self.record(self.rows, goal_sha256=goal_pin)
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual((code, r["decision"]), (0, "effects-match"))
        self.assertEqual(r["effects"]["flex"]["status"], "met")
        self.assertEqual(r["effects"]["flex"]["change"], 5)
        self.assertEqual(r["guardrails"]["harm"]["status"], "met")
        self.assertEqual(r["guardrails"]["harm"]["change"], 0)
        # Exact at_least miss (9 < 10).
        self.rows[0]["observed"]["amount"] = 9
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=goal_pin)
        )
        self.assertEqual((code, r["decision"]), (1, "review-effects"))
        self.assertEqual(r["effects"]["flex"]["status"], "missed")
        # Harm guardrail regression (0 -> 1) fails even when flex/cool passes.
        self.rows[0]["observed"]["amount"] = 18
        self.rows[2]["observed"]["amount"] = 1
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=goal_pin)
        )
        self.assertEqual((code, r["decision"]), (1, "review-effects"))
        self.assertEqual(r["effects"]["flex"]["status"], "met")
        self.assertEqual(r["guardrails"]["harm"]["status"], "missed")
        # Guardrails-only goal: pass (guardrails-match), miss and unknown (review-guardrails).
        guards_only = {
            k: v for k, v in goal.items() if k != "effects"
        }
        guards_only["guardrails"]["harm"] = {
            "case": "control",
            "before": 18,
            "at_least": 18,
            "sample": 20,
            "scope": "field",
            "unit": "screens",
            "workload": workload,
        }
        gpin = self.write_goal(guards_only)
        self.rows[2]["observed"].update({"before": 18, "amount": 18, "unit": "screens"})
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=gpin)
        )
        self.assertEqual((code, r["decision"]), (0, "guardrails-match"))
        self.assertFalse(r["effects_checked"])
        self.assertEqual(r["unmeasured"], ["cool", "flex", "society", "upkeep", "value"])
        self.rows[2]["observed"]["amount"] = 17
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=gpin)
        )
        self.assertEqual((code, r["decision"]), (1, "review-guardrails"))
        self.assertEqual(r["guardrails"]["harm"]["status"], "missed")
        self.rows[2]["observed"]["before"] = 17
        code, r = self.run_check(
            "--receiver-sha256", self.record(self.rows, goal_sha256=gpin)
        )
        self.assertEqual((code, r["decision"]), (1, "review-guardrails"))
        self.assertEqual(r["guardrails"]["harm"]["status"], "unknown")
        # Direct guardrails() rejects a non-passing row even if called without cases().
        failed_report = {
            **self.binding,
            "checks": [self.rows[0], self.rows[1], {**self.rows[2], "status": "fail"}],
        }
        with self.assertRaises(ValueError):
            evidence.guardrails(guards_only, failed_report)
        # Flat targets are rejected in effects; vacuous 0>=0, regressive, duplicate or missing-control guardrails fail.
        for mutate in [
            lambda g: g["effects"]["flex"].update({"at_least": 5}),
            lambda g: g["effects"].update(
                {
                    "upkeep": {
                        "case": "retry",
                        "before": 9,
                        "at_most": 9,
                        "sample": 20,
                        "scope": "field",
                        "unit": "minutes",
                        "workload": workload,
                    }
                }
            ),
            lambda g: g["guardrails"]["harm"].update({"at_most": 1}),
            lambda g: g["guardrails"].update(
                {
                    "harm": {
                        "case": "control",
                        "before": 0,
                        "at_least": 0,
                        "sample": 20,
                        "scope": "field",
                        "unit": "incidents",
                        "workload": workload,
                    }
                }
            ),
            lambda g: g["guardrails"].update(
                {
                    "harm": {
                        "case": "control",
                        "before": 10,
                        "at_least": 9,
                        "sample": 20,
                        "scope": "field",
                        "unit": "screens",
                        "workload": workload,
                    }
                }
            ),
            lambda g: g["guardrails"].update({"dup": dict(g["guardrails"]["harm"])}),
            lambda g: g["guardrails"]["harm"].update({"case": "primary"}),
            lambda g: g.update({"effects": {}}),
            lambda g: g.update({"guardrails": {}}),
            lambda g: g["effects"].update({"speed": dict(g["effects"]["flex"], case="retry")}),
        ]:
            bad_goal = json.loads(json.dumps(goal))
            mutate(bad_goal)
            bpin = self.write_goal(bad_goal)
            rpin = self.record(self.rows, goal_sha256=bpin)
            self.assertEqual(self.run_check("--receiver-sha256", rpin)[0], 2)
        # Guardrail declared with no controls list in goal fails with exit 2.
        no_controls = {k: v for k, v in goal.items() if k != "controls"}
        bpin = self.write_goal(no_controls)
        rpin = self.record(self.rows[:2], goal_sha256=bpin)
        self.assertEqual(self.run_check("--receiver-sha256", rpin)[0], 2)

    def test_delight_does_not_offset_harm_and_society_requires_harm_guardrail(self):
        workload = {"group_a": 10, "group_b": 10}
        for row, amount in zip(self.rows, [19, 3]):
            row["observed"] = {
                "before": 5,
                "amount": amount,
                "scope": "field",
                "sample": 20,
                "unit": "people",
                "before_workload": workload,
                "after_workload": workload,
            }
        self.rows[2]["observed"] = {
            "before": 0,
            "amount": 0,
            "scope": "field",
            "sample": 20,
            "unit": "incidents",
            "before_workload": workload,
            "after_workload": workload,
        }
        touch = {
            "before": 5,
            "at_least": 10,
            "sample": 20,
            "scope": "field",
            "unit": "people",
            "workload": workload,
        }
        goal = {
            **self.binding,
            "required": ["primary", "retry"],
            "controls": ["control"],
            "effects": {
                "cool": dict(touch, case="primary"),
                "society": dict(touch, case="retry"),
            },
            "guardrails": {
                "harm": {
                    "case": "control",
                    "before": 0,
                    "at_most": 0,
                    "sample": 20,
                    "scope": "field",
                    "unit": "incidents",
                    "workload": workload,
                }
            },
        }
        goal_pin = self.write_goal(goal)
        pin = self.record(self.rows, goal_sha256=goal_pin)
        code, r = self.run_check("--receiver-sha256", pin)
        self.assertEqual(code, 1)
        self.assertEqual(
            [r["effects"][k]["status"] for k in ["cool", "society"]], ["met", "missed"]
        )
        # Society without an explicit harm guardrail fails with exit 2 even if society amount passes.
        self.rows[1]["observed"]["amount"] = 12
        for drop in [
            lambda g: g.pop("guardrails"),
            lambda g: g.update({"guardrails": {"other": g["guardrails"]["harm"]}}),
        ]:
            no_harm = json.loads(json.dumps(goal))
            drop(no_harm)
            bpin = self.write_goal(no_harm)
            rpin = self.record(self.rows, goal_sha256=bpin)
            self.assertEqual(self.run_check("--receiver-sha256", rpin)[0], 2)
        for bad in [
            {"case": "primary"},
            {"case": "control"},
            {"at_most": 1},
            {"sample": 0},
            {"before": 12},
            {"before": 10},
            {"scope": "fake"},
            {"before": True},
        ]:
            changed = json.loads(json.dumps(goal))
            changed["effects"]["society"].update(bad)
            bpin = self.write_goal(changed)
            rpin = self.record(self.rows, goal_sha256=bpin)
            self.assertEqual(self.run_check("--receiver-sha256", rpin)[0], 2)


if __name__ == "__main__":
    unittest.main()
