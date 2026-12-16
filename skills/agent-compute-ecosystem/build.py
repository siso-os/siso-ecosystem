#!/usr/bin/env python3
"""build.py: deterministic catalogue.json generator for skills/agent-compute-ecosystem."""
import argparse, hashlib, json, os, re, sys, unicodedata

INPUTS = (
    "corpus/strata/13-agent-compute-and-context-physics.json",
    "corpus/infra/oss-physics-breakers.json",
    "corpus/infra/providers.json",
    "packages/radar/candidates.json",
    "packages/radar/benchmarks.json",
    "IMPOSSIBLE-GOALS.json",
)
PERSONAL_RE = re.compile(r"(?:/home/|/Users/|[A-Za-z]:\\{1,2}Users\\{1,2})(?!runner\b|user\b|username\b|you\b|example\b|someone\b)[A-Za-z0-9._-]+")
EMAIL_RE = re.compile(r"(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@((?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,24})(?![A-Za-z0-9-])")
RES_DOM_RE = re.compile(r"(?:^|\.)(?:invalid|test|example|localhost)$|(?:^|\.)example\.(?:com|net|org)$")
EXT_RE = re.compile(r"\.(?:ts|tsx|js|mjs|json|md|py|sh|service|socket|timer|wasm|png|svg|toml|yml|yaml|lock)$", re.I)
SECRET_RE = re.compile(r"\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b")
R2_RE = re.compile(r"\b(?:pub-)?[0-9a-f]{32}\.r2\.(?:cloudflarestorage\.com|dev)\b", re.I)
WORD_RE = re.compile(r"[a-z0-9]+")

RAILS = (
    ("siso-ecosystem", "Knowledge, Radar & Verification (sisodias/siso-ecosystem)", ("corpus/strata/13-agent-compute-and-context-physics.json", "corpus/infra/oss-physics-breakers.json", "packages/radar/", "packages/kb/cold.ts", "packages/think/corpus-reasoner.ts", "skills/agent-compute-ecosystem/"), "ADOPT needs MEASURED benchmarks.json receipt (n=5, p=1/252, planted catch, 0 FP)."),
    ("siso-omarchy", "Machine Runtime & Daemons (sisodias/siso-omarchy)", ("manifest.txt", "bin/siso-runtime-sync", "bin/siso-mcp-gateway", "systemd-user/siso-mcp-gateway.service", "systemd-user/siso-pinchtab.service", "tools/agent-compute-stack.json"), "No ad-hoc installs; loopback 127.0.0.1:18440 MCP (512M), :9867 PinchTab, lightpanda."),
    ("portable-harness-hooks", "Opt-In Portable Hooks (sisodias/siso)", ("agents/harness/hooks/portable/hooks.manifest.json", "agents/harness/hooks/portable/hooks/rtk-compress.mjs", "siso-harness-sync"), "Opt-in fail-open hooks (rtk-compress guards git -C; BUSL fenced out)."),
    ("people-graph-flywheel", "People Graph -> Self-Stacking R&D Lab", ("siso-people-graph-data", "packages/radar/collect-labs.ts", "packages/radar/bin/siso-radar-harvest.ts", "packages/flywheel/bin/siso-next-work.ts", "packages/agent-kit/flywheel.ts", "packages/kit/auto-update.ts"), "SPDX fence + n=5 cap-box falsifier + cross-family review before promotion."),
    ("compute-tiers-and-sovereign-pool", "4-Tier Ladder & Zero-Extra-Dollar Pool", ("T0:just-bash", "T1:workerd+monty", "T2:microsandbox+gondolin+sandstorm", "T3:PG16/18+vault", "Pool:R2+OCI-24GB+GCP-Spot+Modal+CF-DO"), "Isolates filter cheaply; real PG, vault holdouts & policy certify truth."),
)
SOURCES = (
    ("src-theo-ts-rust", "Theo Browne", "TS in Rust $420k (2026-10-10; ts-rust->tsrs; F19 tsgo)", "gh:oxc-project/tsrs"),
    ("src-theo-just-bash", "Theo Browne", "Vercel vs CF shell (2026-03-19; pure-TS Bash+CoW VFS)", "gh:vercel-labs/just-bash"),
    ("src-theo-node-caged", "Theo Browne", "Cut Node Memory in half (2026-02-26; NodeCaged V8)", "https://nodejs.org/"),
    ("src-theo-mcp-wrong", "Theo Browne", "MCP wrong abstraction (2025-10-06; Code Mode)", "gh:cloudflare/agents"),
    ("src-theo-active-cpu", "Theo Browne", "Vercel Active CPU (2025-06-27; ~95-99% LLM idle)", "https://vercel.com/blog"),
    ("src-paolo-tmcp", "Paolo Ricciuti", "TMCP Modern TS MCP & Streamable HTTP", "gh:paoloricciuti/tmcp"),
    ("src-sunil-code-mode", "Sunil Pai", "Code Mode (2026-04-19; typed MCP in Dynamic Workers)", "gh:cloudflare/agents"),
    ("src-sunil-scifi", "Sunil Pai", "Build Science Fiction (2026-05-24; Project Think DOs)", "https://developers.cloudflare.com/agents/"),
    ("src-sunil-evalpp", "Sunil Pai & Matt Carey", "Eval++ (2026-06-08; 10 GB SQLite DO + Dynamic Workers)", "https://developers.cloudflare.com/dynamic-workers/"),
    ("src-kenton-gadgets", "Kenton Varda", "Gadgets on workerd (2026-08-05; capability isolates)", "gh:cloudflare/workerd"),
    ("src-harshil-sandbox", "Harshil Agrawal", "Sandbox AI Code (2026-04-08; secrets outside guest)", "gh:earendil-works/gondolin"),
    ("src-thorsten-spin", "Thorsten Hans", "Akamai Functions (2026-10-10; CNCF Spin+wasmcp)", "gh:spinframework/spin"),
    ("src-gepa", "GEPA (ICLR 2026)", "GEPA Reflective Evolution (arXiv:2507.19457; deflate+vault)", "https://arxiv.org/abs/2507.19457"),
    ("src-strongdm-dtu", "StrongDM", "Software Factory & DTU (2026-02-07; vault holdouts)", "https://simonwillison.net/2026/Feb/7/software-factory/"),
    ("src-hegel", "Antithesis / Hegel", "Hegel Choice-Sequence Shrinking (2026; hegel-ts)", "https://antithesis.com/blog/2026/hegel/"),
    ("src-tricorder", "Google (ACM)", "Tricorder (10.1145/3188720; >10% not-useful reaper)", "https://dl.acm.org/doi/pdf/10.1145/3188720"),
    ("src-cedar-symcc", "AWS Cedar", "Cedar SymCC (6 decidable policy checks; plain-TS hot path)", "https://docs.rs/cedar-policy-symcc"),
    ("src-obi-v1", "OpenTelemetry", "OBI v1.0 eBPF (2026-10-30; zero-code AI/MCP traces)", "https://opentelemetry.io/blog/2026/obi-v1-release/"),
    ("src-tusk-drift", "Tusk", "Tusk Drift Record/Replay (cloud re-record paid)", "https://www.usetusk.ai/tusk-drift"),
    ("src-pg-branching", "BoringSQL / Neon", "PG Branching & file_copy_method=clone (PG18+PG16)", "https://boringsql.com/posts/how-postgresql-branching/"),
)
KEY_RECEIPTS = {"pg16-rollback-per-test", "bwrap-sandbox", "bench1-tsgo-typecheck", "bench1-oxlint-acme", "frontier1-traced-cache"}
KEY_PROVIDERS = {"Cloudflare", "GCP Compute Engine (Spot VMs)", "Oracle Cloud Infrastructure (OCI)", "Google Colab (Consumer CUs vs Enterprise)"}
RADAR_EXTRAS = {"shared-mcp-http-gateway", "shared-ts7-lsp", "bwrap-sandbox", "boxlite-microvm", "smolvm-fork-race"}
SKIP_CRUD_IDS = {"sharded-registry-dirs", "reladiff-bisection-merkle", "frappe-doctype-pattern", "postgrest-rls-pattern", "electric-shape-protocol", "better-auth-edg-ddl", "shadcn-registry-target"}


def sha16(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()[:16]


def fold(s):
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c)).lower()


def clip(s, n):
    return s if len(s) <= n else s[: n - 1] + "…"


def load_deny(repo, files):
    paths = list(files)
    if (e := os.environ.get("SISO_OSS_DENY_FILE")) and os.path.isfile(e):
        paths.append(e)
    if os.path.isfile(c := os.path.join(repo, "bin/fixtures/oss-canary-deny.txt")):
        paths.append(c)
    return [s for p in paths for l in open(p, encoding="utf-8") if (s := l.strip()) and not s.startswith("#")]


def check_leaks(text, terms, shas):
    bad = []
    if PERSONAL_RE.search(text):
        bad.append("personal-path")
    for m in EMAIL_RE.finditer(text):
        loc, dom = m.group(1).lower(), m.group(2).lower()
        if not (RES_DOM_RE.search(dom) or loc in ("noreply", "no-reply", "git") or dom == "users.noreply.github.com" or EXT_RE.search("." + dom.split(".")[-1])):
            bad.append("email")
            break
    if SECRET_RE.search(text):
        bad.append("secret-token")
    if R2_RE.search(text):
        bad.append("r2-account-id")
    fl = fold(text)
    for i, t in enumerate(terms, 1):
        ps = [re.escape(p) for p in re.split(r"[\s_.-]+", fold(t)) if p]
        if ps and re.search(r"(?<![a-z0-9])" + r"[\s_.-]*".join(ps) + r"(?![a-z0-9])", fl):
            bad.append(f"deny-term#{i}")
    if shas:
        ss = {s.lower() for s in shas}
        if any(hashlib.sha256(w.encode()).hexdigest() in ss for w in set(WORD_RE.findall(fl))):
            bad.append("deny-sha")
    return bad


def fence_of(lic, note):
    b = f"{lic} {note}".upper()
    if any(t in b for t in ("AGPL", "GPL", "BUSL", "ELV2", "FSL", "MPL", "BSL", "PROCESS", "CUSTOM", "VERIFY", "NOASSERTION")):
        return "PROCESS"
    return "CLEAN-ROOM" if "CLEAN-ROOM" in b else "DIRECT"


def generate(repo):
    s13, oss, prov, radar, bench, goals_doc = (json.load(open(os.path.join(repo, p), encoding="utf-8")) for p in INPUTS)
    goals = {g["id"]: g for g in goals_doc.get("goals", [])}
    g1, g2 = goals.get("ig-01-mutate-152", {}), goals.get("ig-02-agent-boot-tokens", {})
    pg = bench.get("receipts", {}).get("pg16-rollback-per-test", {}).get("metrics", {})

    multipliers = [
        {"id": "M1-self-accelerating-verifier", "atom": "S13-009", "name": "Self-Accelerating Verifier (Schemata+Oxc/WASM+workerd)", "headroom": "105x", "physicalFloor": f"{g1.get('physicalFloor', 2500)} ms (base {g1.get('baseline', 263489)} ms)", "repoPaths": ["packages/truth/lib/schemata-hook.ts", "packages/truth/bin/siso-ach-mutate.ts"]},
        {"id": "M2-executable-reward-skill-evolution", "atom": "S13-009", "name": "Executable-Reward Skill Evolution (GEPA+Deflate+RLVR)", "headroom": "60x + 13-20x", "physicalFloor": f"{g2.get('physicalFloor', 40)} tok (now {g2.get('currentBest', 65)})", "repoPaths": ["packages/evolve/deflate.ts", "siso-token-factory/packages/token-factory/cascade.core.ts"]},
        {"id": "M3-executable-industry-digital-twins", "atom": "S13-010", "name": "Executable Industry Digital Twins & DEV Vaccines", "headroom": f"{pg.get('vsTemplateX', 849)}x DB", "physicalFloor": f"{pg.get('candidateMs', 0.172)} ms rollback vs {pg.get('baselineTemplateMs', 146)} ms clone", "repoPaths": ["packages/edg/compiler.ts", "packages/vaccines", "packages/vault"]},
        {"id": "M4-speculative-zero-worktree-landing", "atom": "S13-010", "name": "Speculative Zero-Worktree Landing Trains", "headroom": "85 ms vs 30-90 s", "physicalFloor": "7 ms probe / 85 ms 20-branch fold", "repoPaths": ["packages/fleet/fleet-train.ts", "packages/factory/merge-train.ts"]},
        {"id": "M5-people-graph-rd-lab-flywheel", "atom": "S13-011", "name": "People Graph -> Automated R&D Lab Flywheel", "headroom": "23,778 repos (6/70 rung 2)", "physicalFloor": "weekly diff -> n=5 cap-box -> canary", "repoPaths": ["packages/radar/bin/siso-radar-harvest.ts", "packages/flywheel/bin/siso-next-work.ts", "packages/agent-kit/flywheel.ts", "packages/kit/auto-update.ts"]},
    ]
    receipts = [
        {"id": k, "verdict": r.get("verdict", ""), "speedup": r.get("metrics", {}).get("speedup"), "summary": clip("; ".join(r.get("reasons", [])), 66)}
        for k, r in sorted(bench.get("runs", {}).items())
    ] + [
        {"id": k, "verdict": rc.get("verdict", ""), "speedup": (rc.get("multiplier") or {}).get("x"), "summary": clip(rc.get("claim", ""), 66)}
        for k, rc in sorted(bench.get("receipts", {}).items()) if k in KEY_RECEIPTS
    ] + [
        {"id": "session-just-bash-1000-overlays", "verdict": "MEASURED-SESSION", "speedup": None, "summary": "1,000 overlays 472.3 ms; shell drop -42.8% RSS (337.6->193.2 MiB)."},
        {"id": "session-tsrs-wasm-memory-cliff", "verdict": "RADAR-F19", "speedup": None, "summary": "@tsrs/wasm 44.8 ms compile, 126.9 MiB in workerd -> CF 128 MiB cap."},
        {"id": "session-rtk-oss-stdout-cut", "verdict": "MEASURED-OPT-IN", "speedup": None, "summary": "rtk-oss v1.3.0 cut stdout 86.7% (+26.9 ms), 5/5 exit-1 kept."},
    ]
    rmap = {c["id"]: c for c in radar.get("candidates", [])}
    cands, seen = [], set()
    for c in oss.get("candidates", []):
        cid = c["id"]
        if cid in SKIP_CRUD_IDS:
            continue
        seen.add(cid)
        rc = rmap.get(cid)
        row = {"id": cid, "name": clip(c.get("name", cid), 34), "status": (rc["status"] if rc else None) or c.get("status", "RADAR"), "license": clip(c.get("license", "verify SPDX"), 16), "fence": c.get("fence") or fence_of(c.get("license", ""), c.get("note", "")), "falsifier": clip((rc["falsifier"] if rc else None) or c.get("falsifier48h", ""), 36)}
        if (repo_url := c.get("repo") or (rc and rc.get("repo"))):
            row["repo"] = repo_url.replace("https://github.com/", "gh:")
        cands.append(row)
    for c in radar.get("candidates", []):
        if c["id"] in RADAR_EXTRAS and c["id"] not in seen:
            row = {"id": c["id"], "name": clip(c.get("name", c["id"]), 34), "status": c["status"], "license": "radar", "fence": fence_of("", c.get("note", "")), "falsifier": clip(c.get("falsifier", ""), 36)}
            if c.get("repo"):
                row["repo"] = c["repo"].replace("https://github.com/", "gh:")
            cands.append(row)

    landmines = []
    for lm in oss.get("landmines", []):
        rule = lm.get("rule", "")
        rule = rule.replace("PROCESS-only for ", "PROCESS-only ").replace("enforce container sleep timeouts", "set container sleep limits")
        rule = rule.replace("never host @tsrs/wasm inside", "no @tsrs/wasm in")
        landmines.append({"id": lm["id"], "items": [clip(x, 52) for x in lm.get("items", [])], "rule": clip(rule, 180)})
    for l in prov.get("layers", []):
        for p in l.get("providers", []):
            if p.get("name") in KEY_PROVIDERS and p.get("hardCliff"):
                slug = re.sub(r"[^a-z0-9]+", "-", p["name"].lower()).strip("-")
                landmines.append({"id": f"provider-{slug}", "items": [clip(p["hardCliff"], 72)], "rule": clip(p.get("bedrockRole", ""), 50)})

    tombstones = [{"id": raw.split()[0], "title": raw, "rule": "Archived/dead end."} for raw in oss.get("archivedDoNotBuildOn", [])] + [
        {"id": "F19-official-ts7", "title": "Official TS7 (tsgo) adopted; Rust tsc RADAR", "rule": "SOURCES.json#F19"},
        {"id": "wave3-rejected-mock-sites", "title": "Rejected: one-off sales mock sites", "rule": "S13-013"},
        {"id": "fly-sprites-no-free-tier", "title": "superfly/sprites-go (closed, no $0 tier)", "rule": "Use sandstorm/microsandbox."},
        {"id": "utcp-code-mode-stale", "title": "utcp/code-mode (MPL-2.0, stale Aug 2026)", "rule": "Use @cloudflare/codemode."},
    ]
    doc = {
        "schema": "siso.agent-compute-pack/1",
        "source": {"repo": "sisodias/siso-ecosystem", "inputs": {p: sha16(os.path.join(repo, p)) for p in INPUTS}, "stratum13Atoms": len(s13.get("atoms", []))},
        "architectureRails": [{"id": r[0], "name": r[1], "paths": list(r[2]), "rule": r[3]} for r in RAILS],
        "multipliers": multipliers,
        "receipts": receipts,
        "licenseFences": oss.get("licenseFence", {}),
        "candidates": cands,
        "landmines": landmines,
        "tombstones": tombstones,
        "sources": [{"id": s[0], "author": s[1], "title": s[2], "ref": s[3]} for s in SOURCES],
    }
    return json.dumps(doc, indent=1, ensure_ascii=False) + "\n", doc


def main(argv=None):
    here = os.path.dirname(os.path.realpath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=os.path.dirname(os.path.dirname(here)))
    ap.add_argument("--out", default=os.path.join(here, "catalogue.json"))
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--deny-file", action="append", default=[])
    ap.add_argument("--deny-sha", action="append", default=[])
    a = ap.parse_args(argv)
    text, doc = generate(a.repo)
    leaks = check_leaks(text, load_deny(a.repo, a.deny_file), a.deny_sha)
    if leaks:
        print(f"build.py: refusing to write; private-filter violation(s): {', '.join(leaks)}", file=sys.stderr)
        return 1
    if a.check:
        if not os.path.isfile(a.out) or open(a.out, encoding="utf-8").read() != text:
            print(f"build.py: DRIFT {a.out}; run python3 -I skills/agent-compute-ecosystem/build.py", file=sys.stderr)
            return 1
        print(f"PASS build.py --check: {len(doc['architectureRails'])} rails, {len(doc['multipliers'])} multipliers, {len(doc['receipts'])} receipts, {len(doc['candidates'])} candidates, {len(text.encode())} bytes")
        return 0
    open(a.out, "w", encoding="utf-8").write(text)
    print(f"catalogue.json: {len(doc['architectureRails'])} rails, {len(doc['multipliers'])} multipliers, {len(doc['receipts'])} receipts, {len(doc['candidates'])} candidates, {len(text.encode())} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
