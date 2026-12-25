"""Read-only coverage checks. Never executes suggested work or grants authority."""

import argparse
import json
from collections import defaultdict
from hashlib import sha256
from pathlib import Path


def require(ok):
    if not ok:
        raise ValueError("invalid evidence")


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def parse_json(raw):
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    require(isinstance(data, dict))
    return data


def read_raw(path, digest=None):
    raw = Path(path).read_bytes()
    if digest is not None:
        require(type(digest) is str and sha256(raw).hexdigest() == digest)
    return raw, parse_json(raw)


def read(path, digest=None):
    return read_raw(path, digest)[1]


def token(value):
    return isinstance(value, str) and bool(value) and value == value.strip()


def queue(report, tree):
    require(token(tree) and report["schema"] == "siso.next-work/1")
    require(report["tree"] == tree)
    state = report["state"]
    require(state in ("work", "idle", "drain", "blocked"))
    counts = report["counts"]
    require(isinstance(counts, dict))
    require(all(type(n) is int and n >= 0 for n in counts.values()))
    work, held, human = report["queue"], report["held"], report["human"]
    for group in (work, held, human):
        require(isinstance(group, list))
        require(all(isinstance(row, dict) and token(row["id"]) for row in group))
    rows = work + held + human
    require(len({row["id"] for row in rows}) == len(rows))
    require(len(held) == counts["held"] and len(human) <= counts["H"])
    require(state != "idle" or not work)
    require(sum(counts["R" + str(n)] for n in range(8)) <= len(work) + len(held))
    action = {
        "blocked": "repair-or-refresh",
        "drain": "drain-first",
        "work": "inspect-queue",
        "idle": "check-outcome",
    }[state]
    if state in ("idle", "work") and not work:
        if held:
            action = "review-held"
        elif counts["H"]:
            action = "record-dependency"
        else:
            require(state == "idle")
    if state == "work" and work and counts["H"]:
        action = "inspect-independent-work"
    return 1, {
        "decision": action,
        "queued": len(work),
        "held": len(held),
        "human_total": counts["H"],
        "human_not_shown": counts["H"] - len(human),
        "outcome_verified": False,
    }


def binding(goal, report):
    for key in ("outcome", "version", "revision", "owner"):
        require(token(goal[key]) and goal[key] == report[key])


def cases(goal, report, pending=None):
    """Return structural coverage only. The CLI checks receipt provenance separately."""
    binding(goal, report)
    events = set()
    if pending is not None:
        binding(goal, pending)
        require(
            isinstance(pending["pending"], list) and all(map(token, pending["pending"]))
        )
        events = set(pending["pending"])
    delivered = goal["required"]
    require(isinstance(delivered, list) and delivered and all(map(token, delivered)))
    controls = goal.get("controls", [])
    require(isinstance(controls, list) and all(map(token, controls)))
    ordered = delivered + controls
    keys = set(ordered)
    require(len(keys) == len(ordered))
    checks = report["checks"]
    require(isinstance(checks, list))
    by_id = defaultdict(list)
    unconnected = set()
    allowed = ("pass", "fail", "skipped", "waiting", "unknown")
    for check in checks:
        require(isinstance(check, dict) and token(check["id"]) and token(check["ref"]))
        require(check["status"] in allowed)
        by_id[check["id"]].append(check["status"])
        if check["status"] == "waiting" and check["ref"] not in events:
            unconnected.add(check["id"])
    positions = defaultdict(list)
    extra = sum(len(by_id[k]) for k in set(by_id) - keys)
    for index, key in enumerate(ordered, 1):
        statuses = by_id[key]
        if not statuses:
            positions["missing"].append(index)
        if len(statuses) > 1:
            positions["duplicate"].append(index)
        for status in allowed[1:]:
            if status in statuses:
                positions[status].append(index)
    gaps = bool(positions or extra)
    missing_events = [i for i, key in enumerate(ordered, 1) if key in unconnected]
    return int(gaps), {
        "outcome_verified": False,
        "unconnected_waits": missing_events,
        "decision": "repair-return-path"
        if missing_events
        else "reconcile"
        if gaps
        else "inspect-receipts",
        "required": len(delivered),
        "controls": len(controls),
        "observations": len(checks),
        "extra_rows": extra,
        "unresolved_positions": dict(positions),
    }


DIMENSIONS = {"value", "upkeep", "cool", "flex", "society"}


def quantity(n):
    return type(n) is int and n >= 0


def workload_key(value, sample):
    """Canonical key for a predeclared paired workload (unique case set or strata)."""
    if isinstance(value, list):
        if len(value) != sample or not all(map(token, value)):
            return None
        members = frozenset(value)
        if len(members) != len(value):
            return None
        return ("cases", members)
    if isinstance(value, dict):
        if (
            not value
            or not all(token(k) and quantity(v) and v > 0 for k, v in value.items())
            or sum(value.values()) != sample
        ):
            return None
        return ("strata", tuple(sorted(value.items())))
    return None


def compare_specs(specs, allowed_cases, report, *, strict):
    """Compare paired before/after observations against predeclared specs."""
    allowed = set(allowed_cases)
    available = {}
    for row in report["checks"]:
        cid = row["id"]
        if cid in allowed:
            require(cid not in available and row.get("status") == "pass")
            available[cid] = row.get("observed")
    results = {}
    for name, spec in specs.items():
        require(isinstance(spec, dict))
        limit = "at_most" if "at_most" in spec else "at_least"
        require(
            spec.keys()
            == {"case", "before", limit, "sample", "unit", "scope", "workload"}
        )
        baseline, target = spec["before"], spec[limit]
        require(quantity(baseline) and quantity(target))
        if limit == "at_least":
            require(target > 0)
        if strict:
            require(target < baseline if limit == "at_most" else target > baseline)
        else:
            require(target <= baseline if limit == "at_most" else target >= baseline)
        sample = spec["sample"]
        require(quantity(sample) and sample > 0)
        require(token(spec["unit"]) and spec["scope"] in ("field", "rehearsal"))
        expected = workload_key(spec["workload"], sample)
        require(expected is not None)
        # One observation cannot satisfy two specs or cross required/control boundaries.
        observed = available.pop(spec["case"])
        if (
            not isinstance(observed, dict)
            or not quantity(observed.get("before"))
            or observed.get("before") != baseline
            or not quantity(observed.get("amount"))
            or not quantity(observed.get("sample"))
            or observed.get("sample") != sample
            or observed.get("unit") != spec["unit"]
            or observed.get("scope") != spec["scope"]
            or workload_key(observed.get("before_workload"), sample) != expected
            or workload_key(observed.get("after_workload"), sample) != expected
        ):
            results[name] = {"status": "unknown"}
            continue
        obs_before = observed["before"]
        amount = observed["amount"]
        met = amount <= target if limit == "at_most" else amount >= target
        results[name] = {
            "status": "met" if met else "missed",
            "scope": spec["scope"],
            "before": obs_before,
            "after": amount,
            "change": amount - obs_before,
            limit: target,
            "sample": sample,
        }
    return results


def effects(goal, report):
    """Compare strict improvement claims on required cases after coverage and goal pinning."""
    specs = goal["effects"]
    require(isinstance(specs, dict) and specs and specs.keys() <= DIMENSIONS)
    if "society" in specs:
        guards = goal.get("guardrails")
        require(isinstance(guards, dict) and "harm" in guards)
    return compare_specs(specs, goal["required"], report, strict=True)


def guardrails(goal, report):
    """Compare no-regression bounds on control cases after coverage and goal pinning."""
    specs = goal["guardrails"]
    require(isinstance(specs, dict) and specs and all(map(token, specs)))
    return compare_specs(specs, goal.get("controls", []), report, strict=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    q = commands.add_parser("queue")
    q.add_argument("report")
    q.add_argument("--tree", required=True)
    c = commands.add_parser("cases")
    c.add_argument("goal")
    c.add_argument("report")
    group = c.add_mutually_exclusive_group()
    group.add_argument(
        "--receiver-sha256", help="trusted digest of the independent receiver report"
    )
    group.add_argument(
        "--coverage-only",
        action="store_true",
        help="diagnostic only, no source verification",
    )
    c.add_argument(
        "--pending", help="current return inventory for this owner and revision"
    )
    args = parser.parse_args()
    try:
        if args.command == "queue":
            code, result = queue(read(args.report), args.tree)
        else:
            report = read(args.report, args.receiver_sha256)
            goal_raw, goal = read_raw(args.goal)
            goal_digest = sha256(goal_raw).hexdigest()
            goal_matched = False
            if "goal_sha256" in report:
                require(
                    type(report["goal_sha256"]) is str
                    and report["goal_sha256"] == goal_digest
                )
                goal_matched = True
            code, result = cases(
                goal,
                report,
                read(args.pending) if args.pending is not None else None,
            )
            pinned = args.receiver_sha256 is not None
            has_effects = "effects" in goal
            has_guardrails = "guardrails" in goal
            result["receiver_digest_matched"] = pinned
            result["goal_digest_matched"] = goal_matched and pinned
            result["effects_checked"] = False
            if not code and args.coverage_only and (has_effects or has_guardrails):
                code = 1
            elif not code and not args.coverage_only:
                if not pinned:
                    code, result["decision"] = 1, "check-receiver"
                else:
                    result["decision"] = "receiver-match"
                    if has_effects or has_guardrails:
                        require(goal_matched)
                        all_met = True
                        if has_effects:
                            measured = effects(goal, report)
                            result["effects"] = measured
                            result["unmeasured"] = sorted(DIMENSIONS - measured.keys())
                            result["effects_checked"] = True
                            all_met = all_met and all(
                                m["status"] == "met" for m in measured.values()
                            )
                        else:
                            result["unmeasured"] = sorted(DIMENSIONS)
                        if has_guardrails:
                            checked = guardrails(goal, report)
                            result["guardrails"] = checked
                            all_met = all_met and all(
                                m["status"] == "met" for m in checked.values()
                            )
                        if not all_met:
                            code = 1
                            result["decision"] = (
                                "review-effects" if has_effects else "review-guardrails"
                            )
                        else:
                            result["decision"] = (
                                "effects-match" if has_effects else "guardrails-match"
                            )
    except (ValueError, OSError, RecursionError, KeyError, TypeError):
        code, result = 2, {"decision": "refresh-input-or-binding"}
    print(json.dumps(result, sort_keys=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
