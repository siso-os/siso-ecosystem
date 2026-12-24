# Processor time and clock of one harmless call, the ways in turn, and whether each says the same as today.
import json, os, statistics as st, subprocess, time
R = os.getcwd(); T = os.environ.get('RUNNER_TEMP', '/tmp') + '/try'; os.makedirs(T, exist_ok=True)
ENV = {**os.environ, 'NODE_COMPILE_CACHE': T + '/cache'}; ENV.pop('NODE_OPTIONS', None); N = 15
def run(argv, keep=False):
    t = time.perf_counter(); p = subprocess.Popen(argv, cwd=R, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    out = p.stdout.read(); _, s, u = os.wait4(p.pid, 0); p.returncode = s
    return (u.ru_utime + u.ru_stime) * 1000, (time.perf_counter() - t) * 1000, (s, out)
open(T + '/e.ts', 'w').write('export {};\n'); open(T + '/e.cjs', 'w').write('\n'); open(T + '/s.cjs', 'w').write("require('node:v8').startupSnapshot.setDeserializeMainFunction(()=>{});\n")
subprocess.run(['node', '--snapshot-blob', T + '/s.blob', '--build-snapshot', T + '/s.cjs'], check=True)
def compare(name, ways):
    for a in ways.values(): run(a); run(a)
    got = {w: [] for w in ways}; said = {}
    for _ in range(N):
        for w, a in ways.items(): c, k, o = run(a); got[w].append((c, k)); said[w] = o
    base = said[next(iter(ways))]
    print(f'{name:28}' + '  '.join(f"{w} {st.median(x[0] for x in g):.0f}/{st.median(x[1] for x in g):.0f}{'' if said[w] == base else ' DIFFERENT ' + repr(said[w][1][-160:])}" for w, g in got.items()), flush=True)
print('processor ms / clock ms, medians of', N)
compare('nothing at all', {'.ts': ['node', T + '/e.ts'], '.cjs': ['node', T + '/e.cjs'], 'snapshot': ['node', '--snapshot-blob', T + '/s.blob', 'x']})
for e, args in {'bin/siso-disk.ts': ['--help'], 'bin/siso-spell.ts': ['--help'], 'bin/siso-test.ts': ['--nope'], 'bin/siso-oss-check.ts': ['--help'], 'bin/siso-check.ts': ['--nope'], 'bin/siso-kit-sync-safe.ts': ['--help'], 'packages/truth/bin/siso-ach-mutate.ts': ['--help']}.items():
    if not os.path.exists(e): print(e, 'is not there'); continue
    o = f"{T}/{os.path.basename(e)}"; r = subprocess.run(['node', '.github/clean-start/bundle.mjs', e, o], capture_output=True, text=True); print('  ', e, r.stdout.strip() or r.stderr[-400:])
    ways = {'today': ['node', f'{R}/{e}', *args]}
    for w, f in {'one.mjs': 'one.mjs', 'one.cjs': 'one.cjs'}.items():
        if os.path.exists(f'{o}/{f}'): ways[w] = ['node', f'{o}/{f}', *args]
    if os.path.exists(o + '/snap.blob'): ways['snapshot'] = ['node', '--snapshot-blob', o + '/snap.blob', f'{R}/{e}', *args]; print('   snapshot MB', round(os.path.getsize(o + '/snap.blob') / 1e6, 1))
    compare(os.path.basename(e), ways)
