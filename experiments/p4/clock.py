"""Use an unpreloaded parent for every wall measurement."""
import os, re, subprocess as sp, sys, tempfile, time
from pathlib import Path

here = Path(__file__).resolve().parent
os.chdir(here.parents[1])
env = dict(os.environ, LD_PRELOAD=str(here/'warpclock.so'), WARP_DEBUG='1')
checks = {}
def run(label, cmd, *, warp=True, data=None, timeout=90):
    start = time.monotonic()
    r = sp.run(cmd, env=env if warp else None, input=data, capture_output=True,
               text=True, timeout=timeout)
    wall = time.monotonic()-start
    out = r.stdout + r.stderr
    print(f'{label} exit={r.returncode} wall={wall:.3f}s', out[-460:], flush=True)
    return r.returncode, out, wall

def gate(name, test):
    try:
        checks[name] = bool(test())
    except Exception as e:
        print(type(e).__name__, str(e)[:300])
        checks[name] = False
    print('GATE', name, checks[name], flush=True)

def race(name):
    rc, out, _ = run(name, ['node', here/'races.mjs', name])
    assert 'resumed after 3000' in out and re.search(r'warps=[1-9]',out), 'clock must accelerate after work'
    return rc == 0 and re.findall('^'+name+r' (\d+)$', out, re.M) == list(map(str,range(1,21)))

def plants():
    rc,out,_ = run('plants', ['node','--test','--test-reporter=tap',here/'planted_bugs.test.mjs'])
    failed = re.findall(r'^not ok \d+ - PLANTED BUG (\d)',out,re.M)
    assertions = out.count("code: 'ERR_ASSERTION'")
    print('planted failures',failed, 'assertion codes',assertions)
    return rc == 1 and failed == ['1','2','3'] and assertions == 3 and '# fail 3' in out

def media():
    cmd = ['ffmpeg','-nostdin','-loglevel','error','-progress','pipe:1','-re','-f','lavfi',
           '-i','testsrc2=size=128x72:rate=10:duration=8','-threads','1','-f','null','-']
    def full(r):
        # 80 frames at 10Hz have PTS 0.0 through 7.9. Compare the final
        # progress block, so early termination or dropped frames fail.
        frames = re.findall(r'^frame=(\d+)$',r[1],re.M)
        pts = re.findall(r'^out_time_us=(\d+)$',r[1],re.M)
        return (r[0] == 0 and 'progress=end' in r[1] and frames[-1:] == ['80']
                and pts[-1:] == ['7900000'] and 'drop_frames=0' in r[1])
    base = run('ffmpeg.real',cmd,warp=False)
    fast = run('ffmpeg.warp',cmd)
    return full(base) and full(fast) and base[2] > 7 and fast[2] < 4

def postgres():
    pg = Path('/usr/lib/postgresql/16/bin')
    with tempfile.TemporaryDirectory() as root:
        db = Path(root)/'data'
        sp.run([pg/'initdb','-D',db,'-A','trust','--no-sync','--no-locale'],check=True,stdout=sp.DEVNULL)
        cmd = [pg/'postgres','--single','-D',db,'postgres']
        query = "SELECT 'elapsed=' || extract(epoch FROM clock_timestamp()-statement_timestamp())::text FROM pg_sleep(30);\n"
        pairs = [run('pg.sleep.'+tag,cmd,warp=warp,data=query) for tag,warp in [('real',False),('warp',True)]]
        for rc,out,wall in pairs:
            print('PG result', re.findall(r'elapsed=([0-9.]+)', out))
            if rc or 'ERROR:' in out or not any(29.99 <= float(s) < 33 for s in re.findall(r'elapsed=([0-9.]+)', out)):
                return False
        return pairs[0][2] >= 29.99 and pairs[1][2] < 4

def suite(file):
    rc,out,_ = run(file.name, ['node','--test','--test-reporter=tap',file])
    if rc: print('\n'.join(s for s in out.splitlines() if 'not ok' in s or 'error:' in s)[:1100])
    return rc == 0 and '# fail 0' in out and '# skipped 0' in out and '# pass 0\n' not in out

gate('worker', lambda: race('hash'))
gate('spawn', lambda: race('spawn'))
gate('plants', plants)
gate('ffmpeg', media)
gate('postgres', postgres)
print('CLOCK', sum(checks.values()), '/', len(checks), checks)
gate('timer_suite', lambda: suite(here/'timer_suite.test.mjs'))
gate('diff_mutants_perf', lambda: suite(Path('packages/teeth/diff-mutants-perf.test.ts')))
sys.exit(0 if all(checks.values()) else 1)
