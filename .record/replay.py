#!/usr/bin/env python3
"""replay.py GITDIR INPUTS_DIR [--say]: asks, for each of the last 60 merges, which features the recorded reads make run again.
A recording is used for the merges after it (the nearest one at or before the merge's parent; the oldest one for any before that)."""
import collections, json, os, re, statistics as st, subprocess, sys
G, D = sys.argv[1], sys.argv[2]
def git(*a): return subprocess.run(['git', '-C', G, *a], capture_output=True, text=True, check=True).stdout
HEAD, N = 'a5db301f', 60
merges = []
for l in git('log', '--first-parent', f'-{N}', '--abbrev=8', '--format=%h\t%P\t%s', HEAD).splitlines():
    h, ps, title = l.split('\t', 2); merges.append((h, ps.split()[0][:8], title))
class Tree:
    def __init__(s, c):
        s.f, s.d = {}, {'': {}}
        for l in git('ls-tree', '-r', '-l', '-z', c).split('\0'):
            if not l: continue
            meta, p = l.split('\t', 1); m, _, h, z = meta.split(); s.f[p] = (m, h, z); parts = p.split('/')
            for i in range(len(parts)): s.d.setdefault('/'.join(parts[:i]), {})[parts[i]] = m if i == len(parts) - 1 else 'd'
    def at(s, k, p):
        """What a call of this kind learns about p: every byte (O X I), the names and types (D), is it there (A), its size (S L)."""
        if p in s.f:
            m, h, z = s.f[p]
            return (m, h) if k in 'OXI' or m == '120000' else (m,) if k == 'A' else (m, z)
        if p in s.d: return ('d', tuple(sorted(s.d[p].items()))) if k in 'DO' else ('d',)
        return None
trees, memo = {}, {}
def tree(c):
    if c not in trees: trees[c] = Tree(c)
    return trees[c]
def show(c, p):
    if (c, p) not in memo:
        r = subprocess.run(['git', '-C', G, 'show', f'{c}:{p}'], capture_output=True, text=True); memo[c, p] = r.stdout if r.returncode == 0 else ''
    return memo[c, p]
def bare(c, p):
    """package.json or the lockfile without this repo's own version number."""
    try: d = json.loads(show(c, p))
    except ValueError: return None
    d.pop('version', None); d.get('packages', {}).get('', {}).pop('version', None); return d
IMP = re.compile(r"""(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]""")
def closure(c, roots):
    seen, q = set(roots), list(roots)
    while q:
        x = q.pop()
        for m in IMP.findall(show(c, x)):
            p = os.path.normpath(os.path.join(os.path.dirname(x), m))
            if p not in seen and p in tree(c).f: seen.add(p); q.append(p)
    return seen
recs = {c: json.load(open(f'{D}/{c}/inputs.json')) for c in os.listdir(D) if os.path.exists(f'{D}/{c}/inputs.json')}
order = [m[0] for m in merges] + [merges[-1][1]]
def rec_for(i):  # merges[i]'s parent is order[i + 1]
    c = [r for r in recs if r in order and order.index(r) >= i + 1]
    return min(c, key=order.index) if c else max(recs, key=order.index)
# Seconds each feature took on GitHub: the middle of up to seven green pull requests' own receipts (24 Dec 2026).
costs = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ci-ms.json')))
MID = st.median(costs.values()); cost = lambda f: costs.get(f, MID) / 1e3
RULE = ['packages/truth/bin/siso-prove.ts', 'packages/truth/bin/siso-ach-mutate.ts']; OWN = ('package.json', 'package-lock.json')
# Programs whose answer cannot hang on the clock, on chance or on a file's date unless their own arguments ask for it (date and mktemp are not here).
CALM = set('sh bash dash env true false cat cp mv rm mkdir ls ln grep sed awk mawk head tail wc sort uniq tr cut test basename dirname chmod readlink realpath which xargs echo printf node expr uname'.split())
def holes(rec):
    """Why this verifier may not be skipped yet: what it did that the recorder cannot answer for."""
    if rec is None: return ['not recorded']
    if not rec['ok']: return ['red when recorded']
    if rec.get('new'): return sorted(set(rec['lost']))
    k = {t[0] for t in rec['touch']}; h = [n for c, n in (('C', 'clock'), ('R', 'random'), ('T', 'file dates')) if c in k]
    other = sorted({p.split('/')[-1] for p in rec['programs']} - CALM)
    if other: h.append('programs: ' + ' '.join(other))
    if rec['lost']: h.append('lost: ' + rec['lost'][0][:40])
    return h
def judge(i, loose):
    h, b, title = merges[i]; H, B = tree(h), tree(b); R = recs[rec_for(i)]
    ch = {p for p in set(H.f) | set(B.f) if H.f.get(p) != B.f.get(p)}
    if loose: ch = {p for p in ch if not (p in OWN and bare(h, p) == bare(b, p))}
    F = json.loads(show(h, 'feature-map.json'))['features']; FB = {f['id']: f for f in json.loads(show(b, 'feature-map.json'))['features']}
    M, MB = [{m['id']: m for m in json.loads(show(c, 'mutants.json'))['mutants']} for c in (h, b)]
    every = []
    if 'package-lock.json' in ch: every.append('lockfile')
    if '.github/workflows/verify.yml' in ch: every.append('workflow')
    rule = sorted(ch & closure(h, RULE))
    if rule: every.append('rule ' + rule[0])
    need = {}
    for f in F:
        why = list(every); rec = R.get(f['verifier'])
        if FB.get(f['id']) != f or any(M.get(m) != MB.get(m) for m in f['planted']): why.append('its own row')
        if rec is None or not rec['ok']: why.append('not recorded')
        else:
            if any(g.split(' ', 1)[1] not in ('.git', '.git/config') for g in rec['git']): why.append('.git')
            for k, p in sorted({(k, p) for k, p, _ in rec['tree']} | {('O', M[m]['file']) for m in f['planted'] if m in M}):
                if loose and p in OWN and p not in ch: continue
                if k == 'M' and p in ch: why.append(f'M {p}'); break
                if H.at(k, p) != B.at(k, p): why.append(f'{k} {p or "."}'); break
        if why: need[f['id']] = why
    return F, need, sum(cost(x) for x in need) / sum(cost(f['id']) for f in F), title, len(ch)
if __name__ == '__main__':
    F = json.loads(show(HEAD, 'feature-map.json'))['features']; T = sum(cost(f['id']) for f in F); R = recs[HEAD]
    print('recordings', sorted(recs, key=order.index), f'; {len(F)} features, {T:.0f} s of proving on GitHub')
    H = {f['id']: holes(R.get(f['verifier'])) for f in F}; good = [f for f in H if not H[f]]
    print(f"trusted today: {len(good)} of {len(F)}, {sum(map(cost, good)):.0f} s of {T:.0f} s"); c, t = collections.Counter(), collections.Counter()
    for f, h in H.items():
        for x in h: c[x.split(':')[0]] += 1; t[x.split(':')[0]] += cost(f)
    print('  why not (one feature can have several):', ', '.join(f'{k} {v} ({t[k]:.0f} s)' for k, v in c.most_common()))
    soft = [f for f in H if not [x for x in H[f] if x not in ('clock', 'random')]]
    print(f"  if only clock and random were closed: {len(soft)}, {sum(map(cost, soft)):.0f} s")
    for loose in (False, True):
        J = [judge(i, loose) for i in range(N)]; print(f"\n== {'own version number ignored' if loose else 'every byte counts'}")
        for name, ok in (('trusted only', set(good)), ('clock and random closed', set(soft)), ('every recorded one', {f for f in H if R.get(next(x['verifier'] for x in F if x['id'] == f), {}).get('ok')})):
            save = [sum(cost(f['id']) for f in j[0] if f['id'] in ok and f['id'] not in j[1]) for j in J]; tot = [sum(cost(f['id']) for f in j[0]) for j in J]
            print(f"  {name}: {sum(save):.0f} s of {sum(tot):.0f} s saved over {N} merges ({100 * sum(save) / sum(tot):.0f}%); middle merge {100 * st.median(a / b for a, b in zip(save, tot)):.0f}%")
        c, w = collections.Counter(), collections.defaultdict(collections.Counter)
        for j in J:
            for f, y in j[1].items(): c[f] += 1; w[f][y[0]] += 1
        print('  would run in most merges:'); 
        for f, v in c.most_common(): 
            if v > N / 2 or '--say' in sys.argv: print(f"  {v:3d} of {N} {cost(f):5.0f} s  {f}  {w[f].most_common(3)}  {H.get(f)}")
    if '--say' in sys.argv:
        for f in sorted(H, key=cost, reverse=True): print(f"{cost(f):6.1f} s {f}: {'; '.join(H[f]) or 'TRUSTED'}")
