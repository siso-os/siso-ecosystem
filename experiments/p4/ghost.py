"""Four independently spawned workers, no Node child used as a parent template."""
import contextlib, hashlib, os, re, resource, shutil, signal, socket, statistics
import subprocess as sp, sys, tempfile, time
from pathlib import Path

here = Path(__file__).resolve().parent
os.chdir(here.parents[1])
node = shutil.which('node')
groups = [
    ['bin/siso-disk','bin/siso-test','packages/gates/v2/lint-owners'],
    ['bin/siso-verbs','packages/vaccines/scar-guards','packages/teeth/ci-supply-gate'],
    ['packages/flywheel/test/curator-gate','bin/siso-basics','bin/siso-oss-check'],
    ['packages/truth/test/self-mutants','bin/siso-kit','packages/kit/auto-update'],
]

def versions():
    epoch = {}
    for i,name in enumerate(['node','gitleaks','betterleaks']):
        tool = shutil.which(name)
        if not tool: continue
        stat = os.stat(tool)
        stamp = f'{stat.st_dev}:{stat.st_ino}:{stat.st_ctime_ns//10**9}:{stat.st_ctime_ns%10**9:09}:'
        for arg in (['--version'] if not i else ['--version','version']):
            result = sp.run([tool,arg],capture_output=True,text=True,timeout=8)
            if result.returncode == 0 and result.stdout and not result.stderr:
                key = 'D' if arg.startswith('-') else 'V'
                epoch[f'GHOST_V{i}_{key}'] = stamp + result.stdout
    return epoch

@contextlib.contextmanager
def pool(root):
    stats = root/'stats'
    stats.touch()
    env = dict(os.environ, GHOST_NODE_BIN=node, GHOST_STATS=str(stats),
               GHOST_JS=str(here/'ghost_zygote.mjs'))
    pids = []
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(root/'socket'))
        listener.listen(64)
        actions = [(os.POSIX_SPAWN_DUP2,listener.fileno(),3),
                   (os.POSIX_SPAWN_OPEN,0,os.devnull,os.O_RDONLY,0),
                   (os.POSIX_SPAWN_OPEN,1,os.devnull,os.O_WRONLY,0)]
        try:
            for _ in range(4):
                pids.append(os.posix_spawn(node,[node,'--disable-warning=ExperimentalWarning',
                    env['GHOST_JS']],env,file_actions=actions))
            start = time.monotonic()
            while stats.read_text().count('ready ') < 4:
                if time.monotonic()-start > 8: raise RuntimeError('pool startup')
                time.sleep(.01)
            yield dict(env, GHOST_CLIENT=str(here/'client'), GHOST_SOCK=str(root/'socket'),
                       LD_PRELOAD=str(here/'ghost_exec.so'), **versions()), stats, pids
        finally:
            for pid in pids:
                with contextlib.suppress(ProcessLookupError): os.kill(pid,signal.SIGKILL)
                os.waitpid(pid,0)

def probes(root):
    with pool(root) as (env,stats,pids):
        print('BASELINE',stats.read_text().splitlines())
        def invoke(arg, method='spawn', **extra):
            return sp.Popen([here/'launch',method,node,arg],cwd=root,stdout=sp.PIPE,stderr=sp.PIPE,
                            env=dict(env,**extra),text=True)
        def collect(proc):
            out,err = proc.communicate(timeout=12)
            assert proc.returncode == 0 and not err, (proc.returncode,err[:300])
            return out.strip()
        assert collect(invoke('--version')) == sp.check_output([node,'--version'],text=True).strip()
        assert 'version' in stats.read_text().splitlines()
        (root/'leaf.ts').write_text("export const value = 'A';")
        (root/'mid.ts').write_text("import {value} from './leaf.ts'; export const mid=value+'B'; let n=0; export const inc=()=>++n;")
        (root/'probe-main.ts').write_text("""
import {mid,inc} from './mid.ts';
import {writeFileSync,readdirSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
const token=process.env.ROUND+'-';
writeFileSync(token+process.pid, '');
for(let i=0; readdirSync('.').filter(p=>p.startsWith(token)).length<4; i++){
  if(i>600) throw Error('four distinct workers required');
  await wait(5);
}
console.log(process.pid,mid+'C',inc(),process.env.WHO,globalThis.residue??0,Array.prototype.residue??0,import.meta.main);
process.env.WHO='dirty';
process.chdir('/');
""")
        methods = ['spawn','spawnp','exec','execvp']
        def check(label,expected):
            start = len(stats.read_text())
            calls = [invoke('probe-main.ts',m,ROUND=label,WHO=str(i)) for i,m in enumerate(methods)]
            data = [collect(p).split() for p in calls]
            rows = [line.split() for line in stats.read_text()[start:].splitlines() if line.startswith('job ')]
            print('PROBE',label,data,rows,stats.read_text()[start:].splitlines()[:3])
            assert {int(r[0]) for r in data} == set(pids) and len(rows) == 4
            assert all(r[1:] == [expected,'1',str(i),'0','0','true'] for i,r in enumerate(data))
            return rows
        check('old','ABC')
        for i,(name,old,new,expected) in enumerate([('leaf','A','X','XBC'),
            ('mid','B','Y','XYC'),('probe-main','C','Z','XYZ')]):
            path = root/(name+'.ts')
            stamp = path.stat()
            path.write_text(path.read_text().replace("'"+old+"'", "'"+new+"'"))
            os.utime(path,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
            rows = check(str(i),expected)
            assert all(int(r[2]) >= 2 and int(r[3]) == 1 for r in rows), 'mutation must invalidate warm bytes'
        print('STALE 3/3 across all four PIDs')
        (root/'probe-taint.ts').write_text("""
import {writeFileSync,readdirSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
writeFileSync('taint-'+process.pid, '');
for(let i=0;readdirSync('.').filter(p=>p.startsWith('taint-')).length<4;i++){
  if(i>600) throw Error('missing worker');
  await wait(5);
}
if(process.env.KIND==='global') globalThis.residue=1;
else Object.defineProperty(Array.prototype,'residue',{value:1});
console.log(process.pid);
""")
        at = len(stats.read_text())
        taint = [invoke('probe-taint.ts',m,KIND='global' if i<2 else 'proto') for i,m in enumerate(methods)]
        assert {int(collect(p)) for p in taint} == set(pids)
        rows = [line for line in stats.read_text()[at:].splitlines() if line.startswith('job ')]
        assert len(rows)==4 and all(line.endswith(' 1 1') for line in rows), rows
        check('clean','XYZ')
        print('LEAK failures=0 four canary recycles, mutable export, cwd, env, globals, prototypes')
        print('VERSION hits', stats.read_text().count('version\n'))

def cpu(pids):
    # Exited test children (incl. grandchildren) plus the four still-live
    # workers and the subprocesses each has reaped. Exclude the Python driver.
    done = resource.getrusage(resource.RUSAGE_CHILDREN)
    ticks = 0
    for pid in pids:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()
        assert fields[0] != 'Z', 'dead worker'
        ticks += sum(map(int,fields[11:15]))
    return done.ru_utime + done.ru_stime + ticks/os.sysconf('SC_CLK_TCK')

def sample(test, env, pids):
    cache = Path('.out/ach-cache')
    if test.endswith('/self-mutants') and cache.exists(): shutil.rmtree(cache)
    start_cpu, start = cpu(pids), time.monotonic()
    r = sp.run([node,'--test','--test-reporter=tap',test+'.test.ts'],env=env,
               capture_output=True,text=True,timeout=180)
    wall, used = time.monotonic()-start, cpu(pids)-start_cpu
    rows = sorted(re.findall(r'^\s*(not ok|ok) \d+ - (.+)$',r.stdout,re.M))
    counts = dict(re.findall(r'^# (tests|pass|fail|skipped|cancelled|todo) (\d+)$',r.stdout,re.M))
    ok = r.returncode == 0 and rows and int(counts.get('tests',0)) > 0 and counts.get('pass') == counts.get('tests') and all(
        counts.get(k)=='0' for k in ['fail','skipped','cancelled','todo'])
    if not ok:
        lines = [s for s in r.stdout.splitlines() if 'not ok' in s or 'error:' in s or 'message:' in s]
        print('BAD',test,r.returncode,counts,lines[:5], r.stderr[-260:])
    return wall, used, (r.returncode,counts,rows), bool(ok)

def bench(group,root):
    tests = groups[group]
    measurements = {t: [[],[]] for t in tests}
    diffs = invalid = 0
    began, proc = time.monotonic(), cpu([])
    with pool(root) as (env,stats,pids):
        print('POOL_SETUP',round(time.monotonic()-began,3),round(cpu(pids)-proc,3))
        for i in range(3):
            for t in tests:
                verdicts = []
                for mode in ([0,1] if i%2==0 else [1,0]):
                    before = len(stats.read_text())
                    selected = dict(env if mode else os.environ,
                        NODE_COMPILE_CACHE=str(root/('cache-'+str(mode))))
                    wall,used,verdict,valid = sample(t,selected,pids)
                    changes = stats.read_text()[before:]
                    jobs = changes.count('job ')
                    print('SAMPLE',t,i,mode,round(wall,4),round(used,4),valid,
                          verdict[1].get('pass'),jobs,changes.count('version\n'))
                    verdicts.append(verdict)
                    invalid += int(not valid)
                    measurements[t][mode].append((wall,used))
                if verdicts[0] != verdicts[1]:
                    print('DIFF',t,sorted(set(verdicts[0][2])^set(verdicts[1][2]))[:3])
                    diffs += 1
        print('INTERCEPT',stats.read_text().count('job '),'version',stats.read_text().count('version\n'),
              'workers',stats.read_text().count('ready '), 'drifts', sorted(set(s for s in stats.read_text().splitlines() if s.startswith('drift ')))[:5])
    print('CPU_ACCOUNTED', round(cpu([])-proc,4))
    for t,pair in measurements.items():
        print('MEDIAN', t, *[round(statistics.median(row[i] for row in series),4)
              for i in [0,1] for series in pair])
    print('PARITY',diffs,'invalid',invalid)
    return int(bool(diffs or invalid))

with tempfile.TemporaryDirectory() as tmp:
    if sys.argv[1] == 'probes': probes(Path(tmp))
    else: sys.exit(bench(int(sys.argv[1]),Path(tmp)))
