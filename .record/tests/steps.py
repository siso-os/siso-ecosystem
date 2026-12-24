"""steps.py OUT BASE HEAD: the whole suite cold, then traced, at BASE; then --mode=cached at every commit of main after it, in order, one cache.
Only .out/test-cache is carried from one commit to the next, as a GitHub cache would. Leaves OUT/N-<commit>-<way>.json and OUT/entries-N.tgz."""
import json, os, shutil, subprocess, sys, time
O, base, head = os.path.abspath(sys.argv[1]), sys.argv[2], sys.argv[3]; os.makedirs(O, exist_ok=True); run = lambda *a, **k: subprocess.run(a, **k)
cs = [base] + run('git', 'rev-list', '--first-parent', '--reverse', f'{base}..{head}', capture_output=True, text=True, check=True).stdout.split(); lock = None
def at(c):
    global lock
    run('git', 'checkout', '-q', '-f', c, check=True); run('git', 'clean', '-q', '-f', '-d', check=True)
    new = run('git', 'rev-parse', f'{c}:package-lock.json', capture_output=True, text=True).stdout
    if new != lock: run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--silent', check=True); run('npm', 'rebuild', '--silent', '@ast-grep/cli', check=True)
    lock = new
    for n in os.listdir('.out') if os.path.isdir('.out') else []:
        if n != 'test-cache': p = f'.out/{n}'; shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)
def suite(i, c, way, *a):
    t = time.time(); r = run('node', 'bin/siso-test.ts', '--json', *a, capture_output=True, text=True, stdin=subprocess.DEVNULL); s = time.time() - t
    open(f'{O}/{i:02d}-{c[:8]}-{way}.json', 'w').write(r.stdout)
    try:
        j = json.loads(r.stdout); k = j['counts']; ran = [f for f in j['files'] if f['status'] in ('pass', 'fail')]
        print(f"{i:2d} {c[:8]} {way:6s} exit {r.returncode} {s:6.0f} s  ran {k['ran']:3d} reused {k['cached']:3d} red {k['fail']}  test seconds {sum(f['ms'] for f in ran) / 1e3:6.0f} of {sum(f['ms'] for f in j['files']) / 1e3:6.0f}  {j['trace']['mode']}", flush=True)
        for f in j['files']:
            if f['status'] == 'fail': print('     RED', f['file'], ' | '.join(f['errors'])[:200].replace('\n', ' '), flush=True)
    except Exception as e: print(i, c[:8], way, 'exit', r.returncode, repr(e), r.stderr[-600:], flush=True)
at(base); suite(0, base, 'cold', '--mode=cold', '--trace=off'); shutil.rmtree('.out', ignore_errors=True); suite(0, base, 'traced', '--mode=cold', '--trace=on')
for i, c in enumerate(cs):
    if i: at(c); suite(i, c, 'cached', '--mode=cached')
    run('tar', '-czf', f'{O}/entries-{i:02d}.tgz', '-C', '.out/test-cache', 'entries')
at(cs[-1]); shutil.rmtree('.out', ignore_errors=True); suite(len(cs), cs[-1], 'cold', '--mode=cold', '--trace=off')
