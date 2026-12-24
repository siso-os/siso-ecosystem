#!/usr/bin/env python3
"""wrong.py READS SHARE JOBS [EDITS=300] [ROUNDS=6], from the root of the recorded commit's checkout: looks for a wrong skip.
1. Every planted mistake: does the rule run its own feature? (asked only)
2. EDITS random edits. For each trusted feature, all the edits the rule would skip it for are put in, a share per round, and it is really run: its verdict
   and counts must be the recorded ones. A red round is halved until the one edit is found. Its planted mistakes are run on top: each must still be caught."""
import collections, json, os, random, subprocess, sys, threading, time
def replay_head(p): return os.path.basename(p)
H = os.environ['REC_HOME']; READS, SHARE, jobs = os.path.abspath(sys.argv[1]), sys.argv[2], int(sys.argv[3]); EDITS, ROUNDS = (list(map(int, sys.argv[4:])) + [300, 6][len(sys.argv) - 4:])[:2]
(si, sn), c, T = map(int, SHARE.split('/')), replay_head(READS), os.getcwd(); sys.argv = ['replay.py', T, os.path.dirname(READS)]; sys.path.insert(0, H); import replay
tree = replay.tree(c); R = json.load(open(f'{READS}/inputs.json')); I = R
F = json.load(open(f'{T}/feature-map.json'))['features']; M = {m['id']: m for m in json.load(open(f'{T}/mutants.json'))['mutants']}
reads = {f['id']: {(k, p) for k, p, _ in R[f['verifier']]['tree']} for f in F if f['verifier'] in R}
good = [f for f in F if not replay.holes(R.get(f['verifier']))]
miss = [(f['id'], m) for f in F if f['id'] in reads for m in f['planted'] if ('O', M[m]['file']) not in reads[f['id']]]
print(f"planted mistakes: {sum(len(f['planted']) for f in F if f['id'] in reads)} asked; its own feature would NOT run for {len(miss)}", [x for x in miss][:20], '; among trusted:', [x for x in miss if x[0] in {f['id'] for f in good}])
random.seed(int(os.environ.get('SEED', 1224))); files = sorted(p for p in tree.f if tree.f[p][0] != '120000' and p not in ('package-lock.json',)); near = sorted({p for f in good for k, p in reads[f['id']] if p in tree.f})
def make(i):
    p = random.choice(near if i % 2 else files); kind = random.choice(['line gone', 'word changed', 'line added', 'file gone', 'file new', 'renamed'])
    if kind == 'file new': p = os.path.join(os.path.dirname(p), f'zz-{i}.ts'); return kind, p, None
    return kind, p, random.random()
edits = [make(i) for i in range(EDITS)]
def touched(e):  # (path, what it was asked with) that this edit can change
    kind, p, _ = e; d = os.path.dirname(p); s = {(k, p) for k in 'OSXLIAM'}
    if kind in ('file gone', 'file new', 'renamed'):
        s |= {('D', d), ('O', d)}
        q = d
        while kind == 'file gone' and q and len(tree.d[q]) == 1: q = os.path.dirname(q); s |= {('D', q), ('O', q), *((k, d) for k in 'SALM')}
        if kind == 'renamed': s |= {(k, p + '.old') for k in 'OSXLIAM'}
    return s
skips = {f['id']: [e for e in edits if not (touched(e) & reads[f['id']])] for f in good}
APPLY = r'''
import json, os, sys
for kind, p, r in json.load(open(sys.argv[1])):
    if kind == 'file new': os.makedirs(os.path.dirname(p) or '.', exist_ok=True); open(p, 'w').write('throw new Error("new");\n'); continue
    if kind == 'file gone':
        if os.path.exists(p): os.remove(p)
        continue
    if kind == 'renamed':
        if os.path.exists(p): os.rename(p, p + '.old')
        continue
    if kind == 'plant':
        s = open(p).read(); assert s.count(r[0]) == 1; st = os.stat(p); os.remove(p); open(p, 'w').write(s.replace(r[0], r[1])); os.chmod(p, st.st_mode); continue
    if not os.path.exists(p): continue
    b = open(p, 'rb').read(); L = b.split(b'\n'); i = int(r * len(L))
    if kind == 'line gone': del L[i]
    elif kind == 'line added': L.insert(i, b'throw new Error("added");')
    else: L[i] = L[i][:len(L[i]) // 2] + b'Q' + L[i][len(L[i]) // 2 + 1:]
    open(p, 'wb').write(b'\n'.join(L))
os.execvp('sh', ['sh', '-c', sys.argv[2]])
'''
D = os.environ['RUNNER_TEMP'] + '/wrong'; os.makedirs(D, exist_ok=True); open(f'{D}/apply.py', 'w').write(APPLY); lock = threading.Lock(); n = [0]; runs = [0]
def run(f, es):
    with lock: n[0] += 1; runs[0] += 1; j = f'{D}/{n[0]}.json'
    json.dump(es, open(j, 'w'))
    r = subprocess.run(['bash', f'{H}/sealed.sh', 'python3', f'{D}/apply.py', j, f['verifier'].replace('node --test', 'node --test --test-reporter=tap', 1)], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=400)
    num = {s[1]: int(s[2]) for s in map(str.split, r.stdout.splitlines()) if len(s) == 3 and s[0] == '#' and s[2].isdigit()}
    os.remove(j); return r.returncode, {k: num.get(k) for k in ('tests', 'pass', 'fail', 'skipped')}, r.stdout
def same(f, r): return r[0] == 0 and r[1] == I[f['verifier']]['num']
bad = []; caught = [0, 0]
def job(f, k):
    es = skips[f['id']][k::ROUNDS]
    if not es: return
    r = run(f, es)
    if not same(f, r) and not same(f, run(f, es)):
        while len(es) > 1:
            a, b = es[:len(es) // 2], es[len(es) // 2:]; es = a if not same(f, run(f, a)) else b
        ok = same(f, run(f, []))
        with lock: bad.append((f['id'], es[0], 'also red with no edit at all' if not ok else 'WRONG SKIP')); print('RED', bad[-1], flush=True)
    if k: return
    for m in f['planted']:
        m = M[m]; r = run({**f, 'verifier': m['test']}, [e for e in skips[f['id']][::ROUNDS] if e[1] != m['file']] + [('plant', m['file'], (m['search'], m['replace']))])
        seen = r[0] != 0; plain = seen and not ('AssertionError' in r[2] or 'ERR_ASSERTION' in r[2]); alone = None if seen and not plain else run({**f, 'verifier': m['test']}, [('plant', m['file'], (m['search'], m['replace']))])
        with lock:
            caught[0] += 1; caught[1] += seen
            if alone: print('NOT CAUGHT BY AN ASSERTION', f['id'], m['id'], 'exit', r[0], r[1], '; without any other edit: exit', alone[0], alone[1], '|', ' '.join(l.strip() for l in alone[2].splitlines() if 'error' in l.lower())[:300], flush=True)
work = [(f, k) for f in good for k in range(ROUNDS)]; work.sort(key=lambda x: -I[x[0]['verifier']]['s']); work = work[si - 1::sn]; it = iter(work)
def loop():
    while True:
        with lock: w = next(it, None)
        if w is None: return
        try: job(*w)
        except Exception as e: print('ERROR', w[0]['id'], repr(e)[:200], flush=True)
t0 = time.time(); ts = [threading.Thread(target=loop) for _ in range(jobs)]; [t.start() for t in ts]; [t.join() for t in ts]
print(f"{len(good)} trusted features, {EDITS} edits {dict(collections.Counter(e[0] for e in edits))}; skips checked {sum(map(len, skips.values()))} of {len(good) * EDITS} pairs (all shares), share {SHARE} in {runs[0]} runs, {time.time() - t0:.0f} s")
print('wrong skips:', [b for b in bad if b[2] == 'WRONG SKIP'], '; unsteady:', [b for b in bad if b[2] != 'WRONG SKIP'], f'; planted mistakes caught on top of skipped edits: {caught[1]} of {caught[0]}')
