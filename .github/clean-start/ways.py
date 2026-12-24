# python3 ways.py <tree> <out> <bundles>: fourteen test files, today against the ways, in turn, five rounds, one file at a time.
import collections, os, re, statistics as st, subprocess, sys, time
D, O, B = sys.argv[1:4]; H = os.path.dirname(os.path.abspath(__file__)); WAYS = ['today', 'one', 'snap']; ROUNDS = 5
FILES = '''bin/siso-disk.test.ts bin/siso-test.test.ts bin/siso-spell.test.ts bin/siso-oss-check.test.ts packages/engine/engine.test.ts test/siso-test.test.ts
packages/vaccines/replant.test.ts test/siso-doc-gc.test.ts packages/deploy/swarm-and-shadow.test.ts test/siso-ui.test.ts packages/truth/test/take-out.test.ts
packages/gates/gates.test.ts packages/truth/test/every-test-runs.test.ts packages/deploy/pull-deploy.test.ts'''.split()
base = {k: v for k, v in os.environ.items() if k not in ('NODE_OPTIONS', 'NODE_TEST_CONTEXT')}
base.update(NODE_OPTIONS=f'--require={H}/swap.cjs', CLEAN_START_DIR=B, GIT_CONFIG_COUNT='2', GIT_CONFIG_KEY_0='maintenance.auto', GIT_CONFIG_VALUE_0='false', GIT_CONFIG_KEY_1='gc.auto', GIT_CONFIG_VALUE_1='0')
def run(f, way):
    log = f'{O}/swap.log'; open(log, 'w').close(); out = f'{O}/run.out'
    with open(out, 'wb') as w:
        t = time.perf_counter(); p = subprocess.Popen(['timeout', '240', 'node', '--test', '--test-isolation=none', '--test-reporter=tap', f], cwd=D, env={**base, 'CLEAN_START_WAY': way, 'CLEAN_START_LOG': log}, stdin=subprocess.DEVNULL, stdout=w, stderr=w)
        _, s, u = os.wait4(p.pid, 0); p.returncode = s
    text = open(out, errors='replace').read(); n = re.findall(r'^# (?:pass|fail) (\d+)', text, re.M)
    return u.ru_utime + u.ru_stime, time.perf_counter() - t, (s, *n), collections.Counter(l.split()[0] for l in open(log)), re.findall(r'^\s*not ok \d+ - (.*)', text, re.M)[:3]
sums = collections.defaultdict(lambda: [0.0, 0.0])
print('processor s / clock s, medians of', ROUNDS, 'rounds; calls swapped, changed, not known')
for f in FILES:
    got = {w: [] for w in WAYS}; red = {}
    for r in range(ROUNDS + 1): # the first round fills the store of compiled code and is not counted
        for w in WAYS if r % 2 else WAYS[::-1]:
            c, k, n, l, bad = run(f, w); last = (n, l)
            if r: got[w].append((c, k, n, l))
            if n[0] != 0: red[w] = bad
    line = []
    for w in WAYS:
        c, k = st.median(x[0] for x in got[w]), st.median(x[1] for x in got[w]); sums[w][0] += c; sums[w][1] += k; l = got[w][-1][3]
        ok = {x[2] for x in got[w]} == {got['today'][0][2]}
        line.append(f'{w} {c:.2f}/{k:.2f}' + ('' if w == 'today' else f" ({l['swapped']},{l['changed']},{l['none']})") + ('' if ok else f' NOT THE SAME {sorted({x[2] for x in got[w]})}') + (f' RED {red[w]}' if w in red else ''))
    print(f'{f:46}' + '  '.join(line), flush=True)
for w in WAYS: print(f'SUM {w}: {sums[w][0]:.1f} processor s, {sums[w][1]:.1f} s clock')
