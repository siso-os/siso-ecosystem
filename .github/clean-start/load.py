# python3 load.py <tree> <out> <counted|files>: what starting costs, by itself on a quiet machine, times how often it happened.
# Loading: the entry gets process.exit(0) as its first statement. Imports go first, so exactly the start and the loading are left.
import collections, json, os, re, statistics as st, struct, subprocess, sys
D, O, NAME = sys.argv[1:4]
ENV = {k: v for k, v in os.environ.items() if k not in ('NODE_OPTIONS', 'NODE_TEST_CONTEXT')}
BAD = {}
def cpu(argv, n=5, env=ENV, cwd=D):
    out = []
    for _ in range(n):
        p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        _, status, r = os.wait4(p.pid, 0); p.returncode = status; BAD.update({argv[-1]: status} if status else {}); out.append((r.ru_utime + r.ru_stime) * 1000)
    return st.median(out)
def lines(name):
    starts, live = [], {}
    for l in open(f'{O}/{name}.lines', errors='replace'):
        try: o = json.loads(l)
        except ValueError: continue
        if 's' in o: o['cpu'] = None; live[o['pid']] = o; starts.append(o)
        elif o['pid'] in live: live[o['pid']]['cpu'] = o['cpu']
    return starts
def inside(path): # the repo's own file this is, also when it runs from a copy of the repo in a temp folder
    parts = path.split('/')
    for i in range(1, len(parts) - 1):
        rel = '/'.join(parts[i:])
        if not rel.startswith('node_modules/') and os.path.isfile(f'{D}/{rel}'): return rel
    return None
def kind(o):
    f = o['flags']; a = o['args'][0] if o['args'] else ''
    if any(x == '--test' or x.startswith('--test-isolation') for x in f): return 'node --test', a
    if any(x in ('-e', '-p', '--eval', '--print', '-pe', '--check', '-c') for x in f): return 'node -e', ''
    if '/node_modules/' in a or '/gold/' in a: return 'other people', re.sub(r'.*/node_modules/', '', a)
    rel = inside(os.path.normpath(os.path.join(o['cwd'], a))) if a else None
    if rel: return 'ours', rel
    return ('a script made by the test' if a else 'node, no file'), os.path.basename(a)
T = f'{O}/files'; bare = {}
open(f'{T}/e.ts', 'w').write('export {};\n'); open(f'{T}/snap.js', 'w').write("require('node:v8').startupSnapshot.setDeserializeMainFunction(()=>{});\n")
subprocess.run(['node', '--snapshot-blob', f'{T}/s.blob', '--build-snapshot', f'{T}/snap.js'], env=ENV, check=True)
bare['-e 0'] = cpu(['node', '-e', '0'], 40); bare['empty .ts'] = cpu(['node', f'{T}/e.ts'], 40)
bare['empty V8 snapshot'] = cpu(['node', '--snapshot-blob', f'{T}/s.blob', f'{T}/snap.js'], 40)
bare['true'] = cpu(['true'], 40)
H = os.path.dirname(os.path.abspath(__file__)); open(f'{T}/q.lines', 'w').close()
bare['empty .ts, counted'] = cpu(['node', f'{T}/e.ts'], 40, {**ENV, 'NODE_OPTIONS': f'--require={H}/hook.cjs', 'CLEAN_START_OUT': f'{T}/q.lines'})
quiet = st.median(json.loads(l)['boot'] for l in open(f'{T}/q.lines') if '"s":1' in l) / 1000
print('BARE ms', json.dumps({k: round(v, 1) for k, v in bare.items()}), 'boot as the hook sees it', round(quiet, 1))
cost = {}
def load(rel, test=False):
    if (rel, test) in cost: return cost[rel, test]
    p = f'{D}/{rel}'; src = open(p, encoding='utf8').read()
    stop = "if(process.env['CS_WARM'])process.getBuiltinModule('node:module').flushCompileCache();process.exit(0);"
    head, body = (src.split('\n', 1) if src.startswith('#!') else ('', src))
    try:
        open(p, 'w', encoding='utf8').write((head + '\n' if head else '') + stop + body)
        argv = ['node'] + (['--test', '--test-isolation=none'] if test else []) + [p]
        cpu(argv, 2, {**ENV, 'CS_WARM': '1'}); cost[rel, test] = cpu(argv)
    finally: open(p, 'w', encoding='utf8').write(src)
    return cost[rel, test]
def total(name):
    b = open(f'{O}/acct/{name}', 'rb').read(); comp = lambda c: (c & 0x1fff) << (3 * (c >> 13)); s = n = nodes = 0
    for i in range(0, len(b) - 63, 64):
        r = struct.unpack('<BBHIIIIIIfHHHHHHHH16s', b[i:i + 64]); s += (comp(r[10]) + comp(r[11])) / 100; n += 1
        nodes += r[18].split(b'\0')[0] in (b'node', b'MainThread', b'node-MainThread')
    return s, n, nodes
for x in ('fill', 'counted') if NAME == 'counted' else ():
    s, n, nodes = total(x); u, y, w = open(f'{O}/{x}.time').read().split()[-3:]
    print(f'TOTAL {x}: {float(u) + float(y):.0f} processor s waited for, {w} s clock; kernel: {s:.0f} s in {n} programs, {nodes} of them named node')
for name in (NAME,):
    S = lines(name); by = collections.defaultdict(lambda: [0, 0.0, 0.0, 0.0, 0]); loud = st.median(o['boot'] for o in S) / 1000; f = loud / quiet
    entry = collections.Counter(); own = collections.defaultdict(float); perfile = collections.Counter(); perfile_s = collections.defaultdict(float)
    for o in S:
        k, e = kind(o); row = by[k]; row[0] += 1; row[4] += o['cpu'] is None
        whole = None if o['cpu'] is None else o['cpu'] / 1000
        if k == 'ours': c = load(e)
        elif k == 'node --test':
            rel = inside(os.path.normpath(os.path.join(o['cwd'], e))) if e else None; c = load(rel, True) if rel and rel.endswith('.ts') else bare['-e 0']
        else: c = bare['empty .ts' if k == 'a script made by the test' else '-e 0']
        row[1] += c / 1000; row[2] += min(c * f, whole or 1e9) / 1000; row[3] += (whole or 0) / 1000
        if k == 'ours':
            entry[e] += 1; own[e] += c / 1000
            if o['entry']: perfile[o['entry']] += 1; perfile_s[o['entry']] += c / 1000
    print(f'\n{name.upper()}: {len(S)} node starts; a start costs {loud:.1f} ms here and {quiet:.1f} ms alone (x{f:.2f})')
    print(f'{"kind":28}{"starts":>8}{"start+load alone s":>20}{"in the run s":>14}{"whole life s":>14}{"killed":>8}')
    for k, r in sorted(by.items(), key=lambda x: -x[1][1]): print(f'{k:28}{r[0]:8}{r[1]:20.1f}{r[2]:14.1f}{r[3]:14.1f}{r[4]:8}')
    print('ENTRIES (starts, start+load each ms alone, sum s)')
    for e, s in sorted(own.items(), key=lambda x: -x[1])[:40]: print(f'  {entry[e]:5} {cost[e, False]:8.0f} {s:8.1f}  {e}')
    if perfile:
        print('TEST FILES by starts of our own tools')
        for e, n in perfile.most_common(40): print(f'  {n:5} {perfile_s[e]:8.1f} s  {e}')
print('EXITED WITH ANOTHER CODE THAN 0, so their cost is not to be trusted:', BAD or 'none')
json.dump({f'{r} {t}': v for (r, t), v in cost.items()}, open(f'{O}/cost.json', 'w'), indent=1)
