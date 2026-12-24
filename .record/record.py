"""record.py OUT i/n JOBS: every feature's verifier of this checkout (share i of n), once, sealed and recorded. Leaves N.trace, N.tap, N.touch, index.json."""
import json, os, queue, subprocess, sys, threading, time
O, (i, n), jobs = os.path.abspath(sys.argv[1]), map(int, sys.argv[2].split('/')), int(sys.argv[3]); H = os.environ['REC_HOME']; os.makedirs(O, exist_ok=True)
F = json.load(open('feature-map.json'))['features']; ver = list(dict.fromkeys(f['verifier'] for f in F))
try: cost = json.load(open('packages/truth/proof-costs.json'))
except OSError: cost = {}
w = {f['verifier']: cost.get(f['id'], 9000) for f in F}; q = queue.Queue(); idx = {}; lock = threading.Lock()
for v in sorted(ver, key=lambda v: -w[v])[i - 1::n]: q.put(v)
def work():
    while True:
        try: v = q.get_nowait()
        except queue.Empty: return
        k = ver.index(v); t = time.time(); tap = f'{O}/{k}.tap'
        with open(tap, 'w') as o:
            try: code = subprocess.run(['bash', f'{H}/sealed.sh', f'PD_TOUCH={O}/{k}.touch', f'NODE_OPTIONS=--import={H}/touch.mjs', f'{H}/rec', f'{O}/{k}.trace', 'sh', '-c', v.replace('node --test', 'node --test --test-reporter=tap', 1)], stdout=o, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=400).returncode
            except subprocess.TimeoutExpired: code = -9
        num = {s[1]: int(s[2]) for s in map(str.split, open(tap, errors='replace')) if len(s) == 3 and s[0] == '#' and s[2].isdigit()}
        ok = code == 0 and num.get('tests', 0) > 0 and num.get('pass') == num.get('tests')
        with lock:
            idx[v] = {'n': k, 'code': code, 'ok': ok, 's': round(time.time() - t, 1), 'num': {x: num.get(x) for x in ('tests', 'pass', 'fail', 'skipped')}}
            print('ok ' if ok else 'RED', idx[v]['s'], v, '' if ok else idx[v]['num'], flush=True)
ts = [threading.Thread(target=work) for _ in range(jobs)]; [t.start() for t in ts]; [t.join() for t in ts]
json.dump({'root': os.getcwd(), 'home': H, 'out': O, 'image': os.environ.get('ImageVersion'), 'runs': idx}, open(f'{O}/index-{i}.json', 'w'))
