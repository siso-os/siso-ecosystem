#!/usr/bin/env python3
"""find.py: search the UI pack's catalogue.json offline. Decided picks first, then the bank by signal.

  python3 -I find.py <words...> [--type chart] [--json]
  python3 -I find.py --decided            every decided pick with its install line
  python3 -I find.py --rules              the house rules
"""
import json, os, sys

HERE = os.path.dirname(os.path.realpath(__file__))
RANK = {"star": 0, "love": 1, "good": 2, "maybe": 3, "meh": 4}


def main(argv):
    cat = json.load(open(os.path.join(HERE, "catalogue.json"), encoding="utf-8"))
    as_json = "--json" in argv
    kind = argv[argv.index("--type") + 1] if "--type" in argv else ""
    words = [w.lower() for i, w in enumerate(argv) if not w.startswith("--") and (i == 0 or argv[i - 1] != "--type")]
    if "--rules" in argv:
        print("\n".join(cat["rules"]))
        return 0
    if "--decided" in argv:
        hits = cat["decided"]
    else:
        def match(r):
            hay = " ".join(str(v) for v in r.values()).lower()
            return all(w in hay for w in words) and (not kind or r.get("type", r.get("category", "")).startswith(kind))
        hits = [r for r in cat["decided"] if match(r)] + sorted(
            (r for r in cat["bank"] if match(r)), key=lambda r: (RANK.get(r["signal"], 9), r["n"]))
    if as_json:
        print(json.dumps(hits, indent=1))
        return 0
    for r in hits:
        if "category" in r:
            print(f"decided  {r['category']:28} {r['pick']:34} {r['install']}")
        else:
            print(f"{r['signal']:8} {r['type'] or '?':28} {r['id']:44} {r['install']}")
    if not hits:
        print("no match: try fewer words, or --decided", file=sys.stderr)
    return 0 if hits else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
