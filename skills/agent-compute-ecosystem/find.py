#!/usr/bin/env python3
"""find.py: standalone offline CLI for skills/agent-compute-ecosystem/catalogue.json."""
import json, os, re, sys

HERE = os.path.dirname(os.path.realpath(__file__))
STOP = {"a", "an", "and", "are", "as", "at", "be", "by", "do", "for", "from", "how", "in", "into", "is", "it", "of", "on", "or", "our", "run", "the", "to", "use", "with"}


def hay(v):
    if isinstance(v, dict):
        return " ".join(hay(x) for x in v.values())
    if isinstance(v, list):
        return " ".join(hay(x) for x in v)
    return "" if v is None else str(v)


def score(ws, t, b):
    tl, bl = t.lower(), b.lower()
    return sum((3 if w in tl else 0) + (1 if w in bl else 0) for w in ws)


def search(cat, words):
    ws = [w.lower() for w in words if w.strip()]
    specs = (("candidate", "candidates", "name"), ("receipt", "receipts", "summary"), ("multiplier", "multipliers", "name"), ("tombstone", "tombstones", "title"), ("landmine", "landmines", "rule"), ("atom", "atoms", "title"), ("rail", "architectureRails", "name"), ("source", "sources", "title"))
    rank = {s[0]: i for i, s in enumerate(specs)}
    hits = []
    for sec, key, tf in specs:
        for r in cat.get(key, []):
            low = hay(r).lower()
            if ws and all(w in low for w in ws):
                t = f"{r.get('id', '')} {r.get(tf, '')}"
                hits.append({"section": sec, "score": score(ws, t, low), "id": r.get("id", ""), "title": t, "record": r})
    hits.sort(key=lambda h: (-h["score"], rank[h["section"]], h["id"]))
    return hits


def recommend(cat, task):
    ws = [t for t in re.findall(r"[a-z0-9#+_-]+", task.lower()) if len(t) >= 2 and t not in STOP] or task.lower().split()
    top = lambda rows, f, n: [r for sc, r in sorted(((score(ws, f"{r.get('id', '')} {r.get(f, '')}", hay(r)), r) for r in rows), key=lambda x: (-x[0], str(x[1].get("id", "")))) if sc > 0][:n]
    traps = top(cat.get("landmines", []), "rule", 3) + top(cat.get("tombstones", []), "title", 3)
    return {"task": task, "recommendedCandidates": top([c for c in cat.get("candidates", []) if c.get("status") != "REJECT"], "name", 6), "receipts": top(cat.get("receipts", []), "summary", 4), "multipliers": top(cat.get("multipliers", []), "name", 3), "rails": top(cat.get("architectureRails", []), "name", 3), "trapsToWatch": traps or cat.get("landmines", [])[-1:]}


def main(argv):
    cat = json.load(open(os.path.join(HERE, "catalogue.json"), encoding="utf-8"))
    as_json = "--json" in argv
    args = [a for a in argv if a != "--json"]
    if not args or args[0] in ("-h", "--help"):
        print("usage: find.py --rails|--multipliers|--receipts|--fences|--traps|--sources|--recommend <task>|<query> [--json]")
        return 0
    f = args[0]
    if f == "--rails":
        d = cat["architectureRails"]
        print(json.dumps(d, indent=1) if as_json else "\n".join(f"[{r['id']}] {r['name']} | {r['rule']}" for r in d))
        return 0
    if f == "--multipliers":
        d = cat["multipliers"]
        print(json.dumps(d, indent=1) if as_json else "\n".join(f"[{m['id']}] {m['name']} ({m['headroom']}) | floor: {m['physicalFloor']} | {', '.join(m['repoPaths'])}" for m in d))
        return 0
    if f == "--receipts":
        d = cat["receipts"]
        print(json.dumps(d, indent=1) if as_json else "\n".join(f"{r['verdict']:16} {r['id']:32} | {r['summary']}" for r in d))
        return 0
    if f == "--fences":
        g = {"DIRECT": [], "PROCESS": [], "CLEAN-ROOM": []}
        for c in cat["candidates"]:
            g.setdefault(c.get("fence", "PROCESS"), []).append({"id": c["id"], "status": c["status"], "license": c["license"], "repo": c.get("repo")})
        d = {"policy": cat["licenseFences"], "byFence": g}
        print(json.dumps(d, indent=1) if as_json else "\n".join(f"{k}: {v}\n" + "\n".join(f"  {r['status']:9} {r['id']:32} {r['license']}" for r in g.get(k, [])) for k, v in d["policy"].items()))
        return 0
    if f == "--traps":
        d = {"landmines": cat["landmines"], "tombstones": cat["tombstones"]}
        print(json.dumps(d, indent=1) if as_json else "\n".join([f"LANDMINE [{x['id']}] {x['rule']}" for x in d["landmines"]] + [f"TOMBSTONE [{x['id']}] {x['title']}" for x in d["tombstones"]]))
        return 0
    if f == "--sources":
        d = cat["sources"]
        print(json.dumps(d, indent=1) if as_json else "\n".join(f"[{s['id']}] {s['author']} - {s['title']} ({s['ref']})" for s in d))
        return 0
    if f == "--recommend":
        task = " ".join(args[1:]).strip()
        if not task:
            print("find.py: --recommend requires a task", file=sys.stderr)
            return 2
        r = recommend(cat, task)
        print(json.dumps(r, indent=1) if as_json else "\n".join([f"RECOMMEND: {r['task']}"] + [f"  [{c['status']}/{c['fence']}] {c['id']} ({c['license']})" for c in r["recommendedCandidates"]] + [f"  TRAP [{t['id']}] {t.get('rule') or t.get('title')}" for t in r["trapsToWatch"]]))
        return 0
    if f.startswith("--"):
        print(f"find.py: unknown flag {f}", file=sys.stderr)
        return 2
    hits = search(cat, args)
    if as_json:
        print(json.dumps(hits, indent=1))
    elif hits:
        print("\n".join(f"{h['section']:10} {h['id']:34} {h['title']}" for h in hits))
    else:
        print("no match", file=sys.stderr)
    return 0 if hits else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
