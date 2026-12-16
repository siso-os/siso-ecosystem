#!/usr/bin/env python3
"""build.py: regenerate catalogue.json, the UI pack's offline index, from the UI hub in sisodias/siso (packages/ui).

  python3 -I build.py [--repo DIR] [--ref REF] [--out catalogue.json]

Reads three files at REF through `git show` in a sisodias/siso checkout (--repo, else $SISO_UI_REPO; REF default origin/main):
  packages/ui/principles/README.md            the house rules, one line each
  packages/ui/catalogue/picks.json            the decided best-in-category picks with install lines
  packages/ui/catalogue/curated/picks.jsonl   the hand-picked 21st.dev bank (138 rows)
Keeps an allowlist of fields that are safe in a public repo: no verbatim notes, no project targets. Free text that
matches the hub's PRIVATE pattern (hubindex.py, read at REF) is dropped; exits 1 if any kept text still matches it.
Stdlib only, no network.
"""
import argparse, ast, json, os, re, subprocess, sys

HUBINDEX = "packages/ui/bin/hubindex.py"  # owns PRIVATE, the public-build pattern of private names; read at build time
DECIDED = "packages/ui/catalogue/picks.json"
BANK = "packages/ui/catalogue/curated/picks.jsonl"
RULES = "packages/ui/principles/README.md"


def show(repo, ref, path):
    return subprocess.run(["git", "-C", repo, "show", f"{ref}:{path}"], check=True, capture_output=True, text=True).stdout


def private_pattern(repo, ref):
    """The hub's own PRIVATE regex, read from hubindex.py at REF, so no private name is ever written into this repo."""
    for node in ast.walk(ast.parse(show(repo, ref, HUBINDEX))):
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "PRIVATE":
            return re.compile(ast.literal_eval(node.value.args[0]))
    sys.exit(f"build.py: no PRIVATE pattern in {HUBINDEX} at {ref}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=os.environ.get("SISO_UI_REPO"))
    ap.add_argument("--ref", default="origin/main")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.realpath(__file__)), "catalogue.json"))
    a = ap.parse_args()
    if not a.repo:
        sys.exit("build.py: needs --repo <sisodias/siso checkout> or $SISO_UI_REPO")
    sha = subprocess.run(["git", "-C", a.repo, "rev-parse", a.ref], check=True, capture_output=True, text=True).stdout.strip()
    PRIVATE = private_pattern(a.repo, sha)
    decided = []
    for cat, v in json.loads(show(a.repo, sha, DECIDED)).items():
        if cat.startswith("_"):
            continue
        row = {"category": cat, "pick": v["pick"], "install": v["install"]}
        also = [x for x in v.get("also", []) if ":" in x and " " not in x]
        if also:
            row["also"] = also
        if not PRIVATE.search(v.get("why", "")):
            row["why"] = v["why"]
        decided.append(row)
    bank = []
    for line in show(a.repo, sha, BANK).splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        bank.append({"id": f"21st:{r['harvest_id']}", "n": r["n"], "type": r.get("type") or "", "form": r.get("form") or "",
                     "signal": r["signal"], "url": r["url"],
                     "install": f'npx shadcn@latest add "https://21st.dev/r/{r["author"]}/{r["slug"]}"'})
    rules = [re.sub(r"\]\(.*?\)", "", l[3:]).strip() for l in show(a.repo, sha, RULES).splitlines() if l.startswith("- [")]
    out = {"schema": "siso.ui-pack-catalogue/1",
           "source": {"repo": "sisodias/siso", "ref": sha, "files": [RULES, DECIDED, BANK]},
           "signals": "star and love outrank good; maybe and meh are kept but weak",
           "rules": rules,
           "decided": sorted(decided, key=lambda r: r["category"]),
           "bank": sorted(bank, key=lambda r: r["n"])}
    text = json.dumps(out, indent=1, ensure_ascii=False) + "\n"
    hits = sorted(set(m.group(0) for m in PRIVATE.finditer(text)))
    if hits:
        sys.exit(f"build.py: {len(hits)} private term(s) would ship; refusing to write")
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"catalogue.json: {len(rules)} rules, {len(decided)} decided, {len(bank)} bank rows, {len(text.encode())} bytes, ref {sha[:10]}")


if __name__ == "__main__":
    main()
