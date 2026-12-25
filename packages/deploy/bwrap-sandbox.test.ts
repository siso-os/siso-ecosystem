import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { cpus, homedir, loadavg } from 'node:os'
import { join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { timeBudget } from '../../test-support/time-budget.ts'
import { DEFAULT_LIMITS, PRLIMIT, SANDBOX_NODE, bwrapArgs, bwrapAvailable, chooseSandbox, deniedSyscalls, gcloudCreateArgs, gcpSpotFallback, runInSandbox, sandboxCommand, scopeAvailable, seccompProgram } from './bwrap-sandbox.ts'

const here = new URL('.', import.meta.url).pathname
const scratchBase = join(here, '..', '..', 'scratch', 'bwrap')
mkdirSync(scratchBase, { recursive: true })
/** The first path segment under $HOME of the scratch dir: the only name home may show (node sits at /opt/node, V11). */
const homeStubs = (): string[] => [...new Set([scratchBase].map((p) => relative(homedir(), p)).filter((r) => r && !r.startsWith('..')).map((r) => r.split(sep)[0] ?? ''))].toSorted()
const mk = (): string => { const d = join(scratchBase, `sb-${process.pid}-${randomUUID().slice(0, 8)}`); return mkdtempSync(d + '-') }
const node = (js: string, scratch: string, extra = {}) => runInSandbox({ scratch, cmd: [join(SANDBOX_NODE, 'bin/node'), '-e', js], ...extra })

test('argv: --unshare-all, no network, empty env, only the scratch dir is bound writable (pure)', () => {
  const a = bwrapArgs({ scratch: '/work/a/s1', cmd: ['/bin/true'] }, '/opt/node')
  assert.ok(a.includes('--unshare-all') && a.includes('--clearenv') && a.includes('--die-with-parent'))
  assert.ok(!a.includes('--share-net'))
  assert.equal(a.filter((_x, i) => a[i - 1] === '--bind').length, 1)
  assert.equal(a[a.indexOf('--bind') + 1], '/work/a/s1')
  assert.ok(!a.some((x) => x === homedir()), 'the home directory is never mounted')
  assert.ok(bwrapArgs({ scratch: '/work/a/s1', cmd: ['x'], net: true }, '/opt/node').includes('--share-net'))
  assert.throws(() => bwrapArgs({ scratch: '/', cmd: ['x'] }), /too close to the root/)
  assert.throws(() => bwrapArgs({ scratch: '/tmp', cmd: ['x'] }), /too close to the root/)
  assert.ok(a.join(' ').includes('--setenv TZ UTC'), 'TZ is pinned to UTC in every sandbox')
  const rw = bwrapArgs({ scratch: '/work/a/s1', cmd: ['x'], rwBinds: ['/work/a/trace'] }, '/opt/node')
  assert.deepEqual(rw.filter((_x, i) => rw[i - 1] === '--bind'), ['/work/a/s1', '/work/a/trace'], 'rwBinds add writable binds and nothing else')
  assert.ok(rw.indexOf('--remount-ro') > rw.lastIndexOf('--bind'), 'binds come before the root is remounted read-only')
})

test('fallback descriptor is a clean gcp-spot machine with a deletion deadline; chooseSandbox picks it when bwrap is unusable', () => {
  const d = gcpSpotFallback()
  assert.equal(d.provisioningModel, 'SPOT'); assert.equal(d.terminationAction, 'DELETE')
  assert.deepEqual(chooseSandbox(false), d)
  assert.deepEqual(chooseSandbox(true), { kind: 'bwrap' })
  const args = gcloudCreateArgs('acme-sbx-1', d)
  assert.ok(args.includes('--no-address') && args.includes('--max-run-duration=3600s') && args.includes('--provisioning-model=SPOT'))
})

test('fallback descriptor names no product: neutral defaults, then env, then options (most specific wins)', () => {
  const none = {}
  const d = gcpSpotFallback({}, none)
  assert.equal(d.imageFamily, 'siso-sandbox-x86'); assert.equal(d.zone, 'europe-west2-b')
  assert.ok(!/acme|us-central1/i.test(JSON.stringify(d)), 'no Acme name or Acme zone in the neutral core')
  const env = { SISO_SANDBOX_IMAGE_FAMILY: 'img-from-env', SISO_SANDBOX_ZONE: 'zone-from-env' }
  const e = gcpSpotFallback({}, env)
  assert.equal(e.imageFamily, 'img-from-env'); assert.equal(e.zone, 'zone-from-env')
  const o = gcpSpotFallback({ imageFamily: 'img-from-options', zone: 'zone-from-options' }, env)
  assert.equal(o.imageFamily, 'img-from-options'); assert.equal(o.zone, 'zone-from-options')
  assert.equal(gcpSpotFallback({}, { SISO_SANDBOX_ZONE: '' }).zone, 'europe-west2-b', 'an empty env value is unset')
  assert.deepEqual(chooseSandbox(false, env), e, 'chooseSandbox passes the env through')
  assert.ok(gcloudCreateArgs('sbx', e).includes('--zone=zone-from-env') && gcloudCreateArgs('sbx', e).includes('--image-family=img-from-env'))
})

test('LIVE bwrap: bwrap is usable on this host', () => assert.equal(bwrapAvailable(), true))

// 100 ms on an idle host; the budget scales with the 1-minute load per CPU so a busy shared host cannot fake a red.
const budgetMs = (): number => 100 * Math.max(1, (loadavg()[0] ?? 0) / cpus().length)

test('LIVE bwrap: isolated Node runs and prints in under 100 ms x load-per-CPU (best median of 3 batches of 15)', async () => {
  const scratch = mk()
  try {
    const medians: number[] = [], mins: number[] = []
    for (let batch = 0; batch < 3; batch++) {
      const times: number[] = []
      for (let i = 0; i < 15; i++) {
        const r = await node("console.log('hi-' + (6*7))", scratch)
        assert.equal(r.code, 0, r.stderr); assert.equal(r.stdout.trim(), 'hi-42'); times.push(r.ms)
      }
      const sorted = times.toSorted((a, b) => a - b); medians.push(sorted[7] ?? Infinity); mins.push(sorted[0] ?? Infinity)
    }
    const best = Math.min(...medians)
    console.log(`# bwrap isolated node: best median ${best.toFixed(1)} ms (batches ${medians.map((m) => m.toFixed(1)).join('/')}), min ${Math.min(...mins).toFixed(1)} ms, wall incl. spawn`)
    const budget = budgetMs()
    assert.ok(best < budget, `best median ${best} ms >= budget ${budget.toFixed(0)} ms`)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('LIVE bwrap: network is blocked (loopback server on the host is unreachable, DNS/outside too)', async () => {
  const srv = createServer((s) => s.end('secret')).listen(0, '127.0.0.1')
  await new Promise((r) => { srv.once('listening', r) })
  const port = (srv.address() as { port: number }).port
  const scratch = mk()
  try {
    const js = `const s=require('net').connect(${port},'127.0.0.1');s.on('data',d=>{console.log('LEAK '+d);process.exit(0)});s.on('error',e=>{console.log('BLOCKED '+e.code);process.exit(0)});setTimeout(()=>{console.log('BLOCKED timeout');process.exit(0)},1500)`
    const r = await node(js, scratch)
    assert.match(r.stdout, /^BLOCKED/, r.stdout + r.stderr)
    const ext = await node(`require('net').connect(443,'1.1.1.1').on('connect',()=>{console.log('LEAK');process.exit(0)}).on('error',e=>{console.log('BLOCKED '+e.code);process.exit(0)})`, scratch)
    assert.match(ext.stdout, /^BLOCKED/, ext.stdout)
    // planted bug: with net:true the same probe reaches the host's loopback server, so the check above can go RED
    const open = await node(js, scratch, { net: true })
    assert.match(open.stdout, /^LEAK/, `net:true must reach the server: ${open.stdout}${open.stderr}`)
  } finally { srv.close(); rmSync(scratch, { recursive: true, force: true }) }
})

test('LIVE bwrap: filesystem is read-only outside the scratch dir, the host home and secrets are invisible', async (t) => {
  const scratch = mk()
  // The host file sits where no sandbox mount reaches. Beside the scratch dir it did not: for a checkout under /tmp the
  // scratch dir's parents exist inside the sandbox's own writable /tmp, so the "host" write landed there and passed.
  const caches = process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache')
  mkdirSync(caches, { recursive: true })
  const outsideDir = mkdtempSync(join(caches, 'siso-bwrap-probe-'))
  t.after(() => { rmSync(outsideDir, { recursive: true, force: true }) })
  const outside = join(outsideDir, 'outside-probe.txt')
  try {
    writeFileSync(outside, 'host file')
    const js = `
      const fs=require('fs');const r={};
      const t=(k,f)=>{try{f();r[k]='ALLOWED'}catch(e){r[k]=e.code}};
      t('writeScratch',()=>fs.writeFileSync(process.cwd()+'/ok.txt','x'));
      t('writeUsr',()=>fs.writeFileSync('/usr/evil','x'));
      t('writeEtc',()=>fs.writeFileSync('/etc/evil','x'));
      t('writeHostFile',()=>fs.writeFileSync(${JSON.stringify(outside)},'pwn'));
      // A home the sandbox never made (the checkout outside it) shows nothing at all.
      try{r.home=fs.readdirSync(${JSON.stringify(homedir())}).join(',')}catch(e){r.home=e.code==='ENOENT'?'':'ERR '+e.code}
      t('readSsh',()=>fs.readFileSync(${JSON.stringify(join(homedir(), '.ssh/id_ed25519'))}));
      t('writeTmp',()=>fs.writeFileSync('/tmp/t','x'));
      r.env=Object.keys(process.env).sort().join(',');r.tz=process.env.TZ;r.pidOne=fs.readFileSync('/proc/1/cmdline','utf8').includes('bwrap');
      console.log(JSON.stringify(r))`
    const r = await node(js, scratch)
    const o = JSON.parse(r.stdout) as Record<string, string | boolean>
    assert.equal(o['writeScratch'], 'ALLOWED')
    assert.equal(readFileSync(join(scratch, 'ok.txt'), 'utf8'), 'x')
    for (const k of ['writeUsr', 'writeEtc']) assert.equal(o[k], 'EROFS', k)
    assert.ok(['ENOENT', 'EROFS'].includes(String(o['writeHostFile'])), `host file: ${o['writeHostFile']}`)
    assert.equal(readFileSync(outside, 'utf8'), 'host file', 'the host file is untouched')
    assert.deepEqual(String(o['home']).split(',').filter(Boolean).toSorted(), homeStubs(), 'home holds only the path stubs to the node install and the scratch dir: no .ssh, .config, .credentials, .siso')
    assert.equal(o['readSsh'], 'ENOENT')
    assert.equal(o['writeTmp'], 'ALLOWED', 'private tmpfs /tmp is writable but dies with the sandbox')
    assert.equal(o['env'], 'HOME,PATH,PWD,TZ', 'no host environment leaks in; TZ is pinned')
    assert.equal(o['tz'], 'UTC', 'TZ=UTC: glibc never re-reads the zone file per local-time call')
  } finally { rmSync(scratch, { recursive: true, force: true }); rmSync(outside, { force: true }) }
})

test('LIVE bwrap: a runaway process is killed at the timeout and reaped', async () => {
  const scratch = mk()
  try {
    const r = await node('setInterval(()=>{},1000)', scratch, { timeoutMs: 300 })
    assert.equal(r.timedOut, true); assert.equal(r.signal, 'SIGKILL'); assert.ok(r.ms < timeBudget(1500))
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('argv (P07): user namespaces disabled inside, seccomp on fd 3, prlimit caps before the command (pure)', () => {
  const a = bwrapArgs({ scratch: '/work/a/s1', cmd: ['/bin/true'] }, '/opt/node')
  assert.ok(a.includes('--unshare-user') && a.includes('--disable-userns'), 'no nested user namespace')
  assert.deepEqual(a.slice(a.indexOf('--seccomp'), a.indexOf('--seccomp') + 2), ['--seccomp', '3'])
  const tail = a.slice(a.indexOf('--') + 1)
  assert.equal(DEFAULT_LIMITS.dataBytes, 1024 ** 3, 'V11: the default data cap is 1 GiB')
  assert.deepEqual(tail, [PRLIMIT, `--data=${DEFAULT_LIMITS.dataBytes}`, `--as=${DEFAULT_LIMITS.asBytes}`, `--cpu=${DEFAULT_LIMITS.cpuSeconds}`, `--nproc=${DEFAULT_LIMITS.nproc}`, `--nofile=${DEFAULT_LIMITS.nofile}`, '--', '/bin/true'])
  const tight = bwrapArgs({ scratch: '/work/a/s1', cmd: ['x'], limits: { dataBytes: 512 * 1024 * 1024, nproc: 16 } }, '/opt/node')
  assert.ok(tight.includes(`--data=${512 * 1024 * 1024}`) && tight.includes('--nproc=16'))
  assert.throws(() => bwrapArgs({ scratch: '/work/a/s1', cmd: ['x'], limits: { nproc: 0 } }, '/opt/node'), /limits\.nproc/)
})

test('seccomp program (P07): well-formed BPF per architecture; ptrace denied unless the caller traces; unknown arch refused', () => {
  for (const cpu of ['x64', 'arm64']) {
    const p = seccompProgram(false, cpu)
    assert.equal(p.length % 8, 0)
    assert.equal(p.readUInt32LE(4), 4, 'first instruction loads the architecture')
    assert.equal(p.readUInt32LE(p.length - 4), 0x7fff0000, 'the default is allow')
    assert.equal(seccompProgram(true, cpu).length, p.length - 3 * 16, 'allowTrace drops exactly ptrace and process_vm_readv/writev')
  }
  for (const sc of ['mount', 'unshare', 'setns', 'ptrace', 'bpf', 'keyctl', 'kexec_load']) assert.ok(deniedSyscalls().includes(sc), sc)
  assert.ok(!deniedSyscalls(true).includes('ptrace'))
  assert.throws(() => seccompProgram(false, 'mips'), /no seccomp filter for architecture mips/)
})

test('LIVE bwrap (P07): Seccomp 2 and NoNewPrivs 1; unshare -Ur, mount and ptrace fail inside', async () => {
  const scratch = mk()
  try {
    const r = await runInSandbox({ scratch, cmd: ['/usr/bin/sh', '-c', 'grep -E "^(Seccomp|NoNewPrivs):" /proc/self/status; unshare -Ur id; echo "unshare=$?"; mount -t tmpfs none /tmp 2>/dev/null; echo "mount=$?"'] })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^Seccomp:\s+2$/m)
    assert.match(r.stdout, /^NoNewPrivs:\s+1$/m)
    assert.match(r.stdout, /^unshare=1$/m, 'a nested user namespace is refused')
    assert.doesNotMatch(r.stdout, /uid=0/)
    assert.match(r.stdout, /^mount=(?!0$)\d+$/m)
    const trace = await node("const {spawnSync}=require('child_process');const r=spawnSync('/usr/bin/sh',['-c','exec 2>&1; cat /proc/self/status >/dev/null']);console.log('ok '+r.status)", scratch)
    assert.match(trace.stdout, /^ok 0$/m, 'ordinary process work is untouched by the filter')
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('LIVE bwrap (P07): a 2 GiB allocation fails under a 1 GiB cap; a fork loop stops at the nproc cap; CPU time is capped', async () => {
  const scratch = mk()
  try {
    const mem = await node("try{const b=Buffer.alloc(2*1024**3,1);console.log('ALLOCATED '+b.length)}catch(e){console.log('REFUSED '+e.message)}", scratch, { limits: { dataBytes: 1024 ** 3 } }) // Node 24 on x64 cannot start under 512 MiB
    assert.match(mem.stdout, /^REFUSED /, mem.stdout + mem.stderr)
    const roomy = await node("const b=Buffer.alloc(64*1024**2,1);console.log('ALLOCATED '+b.length)", scratch, { limits: { dataBytes: 2 * 1024 ** 3 } })
    assert.match(roomy.stdout, /^ALLOCATED 67108864/, 'the cap refuses only what is over it')
    const forks = "const {spawn}=require('child_process');let ok=0,bad=0,done=0;const kids=[];for(let i=0;i<64;i++){const c=spawn('/usr/bin/sleep',['3']);kids.push(c);c.on('spawn',()=>{ok++;fin()});c.on('error',()=>{bad++;fin()})}function fin(){if(++done===64){console.log(JSON.stringify({ok,bad}));for(const k of kids)k.kill('SIGKILL');process.exit(0)}}"
    const capped = await node(forks, scratch, { limits: { nproc: 16 }, timeoutMs: 8000 })
    const o = JSON.parse(capped.stdout) as { ok: number; bad: number }
    assert.ok(o.ok < 16 && o.bad > 48, `nproc 16 holds: ${capped.stdout}`)
    const cpu = await node('for(;;){}', scratch, { limits: { cpuSeconds: 1 }, timeoutMs: 8000 })
    assert.equal(cpu.timedOut, false, 'the CPU cap, not the wall-clock timeout, ends a busy loop')
    assert.notEqual(cpu.code, 0)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test('V11 argv: node at /opt/node (no home path), the scratch dir at a neutral mountAt, a memory-capped scope (pure)', () => {
  const a = bwrapArgs({ scratch: '/srv/someone/work/s1', cmd: ['x'], roOverlays: ['/srv/someone/work/s1/rules.json'], hide: ['/srv/someone/work/s1/.env'], mountAt: '/work/repo' }, '/srv/someone/.local/node')
  assert.deepEqual(a.slice(a.indexOf('/srv/someone/.local/node') - 1, a.indexOf('/srv/someone/.local/node') + 2), ['--ro-bind', '/srv/someone/.local/node', SANDBOX_NODE])
  assert.deepEqual(a.slice(a.indexOf('--bind'), a.indexOf('--bind') + 3), ['--bind', '/srv/someone/work/s1', '/work/repo'])
  assert.ok(a.join(' ').includes('--ro-bind /srv/someone/work/s1/rules.json /work/repo/rules.json'), 'an overlay follows mountAt')
  assert.ok(a.join(' ').includes('--ro-bind /dev/null /work/repo/.env'), 'a hidden file follows mountAt')
  assert.deepEqual(a.slice(a.indexOf('--chdir'), a.indexOf('--chdir') + 2), ['--chdir', '/work/repo'])
  assert.ok(a.join(' ').includes(`--setenv PATH ${SANDBOX_NODE}/bin:/usr/bin`))
  assert.throws(() => bwrapArgs({ scratch: '/work/a/s1', cmd: ['x'], mountAt: '/' }), /too close to the root/)
  const [prog, argv] = sandboxCommand(['--x'], { memoryBytes: 256 * 1024 ** 2 }, true)
  assert.deepEqual([prog, argv.slice(0, 9), argv.slice(-2)], ['systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', `MemoryMax=${256 * 1024 ** 2}`, '-p', 'MemorySwapMax=0', '--'], ['bwrap', '--x']])
  assert.deepEqual(sandboxCommand(['--x'], {}, false), ['bwrap', ['--x']])
  for (const sc of ['io_uring_setup', 'io_uring_enter', 'io_uring_register']) assert.ok(deniedSyscalls().includes(sc), sc)
})

test('LIVE bwrap (V11): io_uring is refused, a 2 GiB map fails with no limits given, the cgroup cap kills a tree over it', async () => {
  const scratch = mk()
  try {
    const py = 'import ctypes, ctypes.util, os\nlibc = ctypes.CDLL(None, use_errno=True)\nparams = ctypes.create_string_buffer(120)\nr = libc.syscall(425, 8, params)\nprint("io_uring", r, os.strerror(ctypes.get_errno()))'
    const ur = await runInSandbox({ scratch, cmd: ['/usr/bin/python3', '-c', py] })
    assert.match(ur.stdout, /^io_uring -1 Operation not permitted$/m, ur.stdout + ur.stderr)
    const big = await node("try{const b=Buffer.alloc(2*1024**3,1);console.log('ALLOCATED '+b.length)}catch(e){console.log('REFUSED '+e.message)}", scratch)
    assert.match(big.stdout, /^REFUSED /, `the default data cap refuses 2 GiB: ${big.stdout}${big.stderr}`)
    // Behind the wall of siso-diff-mutants a process has another number than the manager knows, so no scope can hold it.
    const walled = process.env['SISO_MUTANT_WALL'] !== undefined
    assert.equal(scopeAvailable(), !walled, 'a user systemd manager runs on this host')
    const capped = await node("const b=Buffer.alloc(256*1024**2,1);console.log('ALLOCATED '+b.length)", scratch, { limits: { memoryBytes: 128 * 1024 ** 2 } })
    assert.equal(/ALLOCATED/.test(capped.stdout), walled, 'memory.max 128 MiB stops a 256 MiB touch')
    assert.equal(capped.code === 0 && capped.signal === null, walled)
    const home = await node('console.log(process.execPath)', scratch)
    assert.equal(home.stdout.trim(), `${SANDBOX_NODE}/bin/node`, 'node runs from the neutral path')
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
