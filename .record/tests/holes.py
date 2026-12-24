"""holes.py OUT JOBS I/N: with a warm test store of the good tree, does a mistake make its test run, and go red?
old = SCARS.json's old bugs put back; planted = mutants.json; red = main's own red pushes that a test caught (parent's store, then the red commit).
REUSED = the store answered green with the mistake in: a hole. GREEN = it ran and stayed green (no hole in the store; the plain test says the same)."""
import collections, json, os, queue, re, shutil, subprocess, sys, threading, time
O, jobs = os.path.abspath(sys.argv[1]), int(sys.argv[2]); i, n = map(int, sys.argv[3].split('/')); os.makedirs(O, exist_ok=True); T = os.getcwd(); W = os.environ['RUNNER_TEMP'] + '/trees'; os.makedirs(W, exist_ok=True)
def sh(d, *a): return subprocess.run(a, cwd=d, capture_output=True, text=True, stdin=subprocess.DEVNULL)
def suite(d, *a):
    r = sh(d, 'node', 'bin/siso-test.ts', '--json', '--mode=cached', '--concurrency=1', *a)
    try: return json.loads(r.stdout)
    except ValueError: return {'files': [], 'error': (r.stderr or r.stdout)[-400:]}
rows = []; TEST = re.compile(r'[\w./@-]+\.test\.ts')
for s in json.load(open('SCARS.json'))['scars']:
    p = s['plant']; rows.append(('old', s['id'], p['file'], p['search'], p['replace'], TEST.findall(s['machineGuard'])))
for m in json.load(open('mutants.json'))['mutants']: rows.append(('planted', m['id'], m['file'], m['search'], m['replace'], TEST.findall(m['test'])))
rows = rows[i - 1::n]; t0 = time.time()
need = sorted({f for r in rows for f in r[5]}); r = sh(T, 'node', 'bin/siso-test.ts', '--json', '--mode=cached', '--trace=on', *need); j = json.loads(r.stdout)
print(f"warm: {len(need)} test files, {j['counts']['fail']} red, {sum(not f['stored'] for f in j['files'])} not stored, {time.time() - t0:.0f} s", flush=True)
unstored = {f['file']: f['reason'] for f in j['files'] if not f['stored']}
for f, why in unstored.items(): print('  not stored', f, why[:160])
shutil.copytree('.out/test-cache', f'{W}/store')
def tree(k):
    d = f'{W}/{k}'; subprocess.run(['cp', '-a', '--reflink=auto', T, d], check=True); return d
q = queue.Queue(); [q.put(r) for r in rows]; lock = threading.Lock(); out = []
def one(d, r):
    kind, key, file, a, b, tests = r; p = f'{d}/{file}'; s = open(p, newline='').read()
    if s.count(a) != 1: return 'STALE', f'{s.count(a)} places', 0
    shutil.rmtree(f'{d}/.out/test-cache'); shutil.copytree(f'{W}/store', f'{d}/.out/test-cache'); t = time.time()
    open(p, 'w', newline='').write(s.replace(a, b)); j = suite(d, *tests)
    try:
        st = {f['file']: f['status'] for f in j['files']}
        if j.get('error'): return 'ERROR', j['error'], time.time() - t
        if 'fail' in st.values(): return 'RED', '', time.time() - t
        reused = [f for f, x in st.items() if x == 'cached']
        alone = subprocess.run(['node', 'bin/siso-test.ts', '--mode=cold', '--trace=off', '--json', '--concurrency=1', *tests], cwd=d, capture_output=True, text=True, stdin=subprocess.DEVNULL).returncode if reused else 0
        return ('REUSED' if reused and alone else 'REUSED, plain run green too' if reused else 'GREEN'), ' '.join(reused or st), time.time() - t
    finally: open(p, 'w', newline='').write(s)
def work(k):
    d = tree(k)
    while True:
        try: r = q.get_nowait()
        except queue.Empty: return
        try: v = one(d, r)
        except Exception as e: v = ('ERROR', repr(e)[:300], 0)
        with lock:
            out.append((r[0], r[1], r[2], *v))
            if v[0] != 'RED': print(r[0], r[1], r[2], *v[:2], flush=True)
ts = [threading.Thread(target=work, args=(k,)) for k in range(jobs)]; [t.start() for t in ts]; [t.join() for t in ts]
for kind in ('old', 'planted'): print(kind, dict(collections.Counter(x[3] for x in out if x[0] == kind)))
json.dump(out, open(f'{O}/holes-{i}.json', 'w'))
if i == 1:
    for good, bad, f in (('76e47f7a', '6feacf4b', 'evals/verify-skills.test.ts'), ('ca113364', 'ce8df57c', 'packages/db/pg-rollback-harness.test.ts')):
        for c in (good, bad):
            sh(T, 'git', 'checkout', '-q', '-f', c); sh(T, 'npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'); sh(T, 'npm', 'rebuild', '--silent', '@ast-grep/cli')
            if c == good: shutil.rmtree('.out', ignore_errors=True)
            j = suite(T, f); print('red push', c, f, [(x['status'], x['stored'], x['reason'][:140], x['errors'][:1]) for x in j['files']] or j.get('error'), flush=True)
print(f'{time.time() - t0:.0f} s')
