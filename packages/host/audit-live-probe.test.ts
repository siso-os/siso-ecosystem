import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  collectLiveSnapshots, probeEdgeTarget, probeLiveHost,
  type HostTargetSpec,
} from './index.ts';

const GIB = 1024 ** 3;
const FIXED_EPOCH = 1_700_000_000;

const SITECUSTOMIZE_PY = String.raw`
import builtins, io, json, os, subprocess, time

_sc_path = os.environ.get("AUDIT_TEST_PY_SCENARIO")
if _sc_path and os.path.isfile(_sc_path):
    with open(_sc_path, "r", encoding="utf-8") as _f:
        _sc = json.load(_f)
    if "now" in _sc:
        _now_val = float(_sc["now"])
        time.time = lambda: _now_val
    if "uid" in _sc:
        _uid_val = int(_sc["uid"])
        os.getuid = lambda: _uid_val
    if "statvfs" in _sc:
        _sv = _sc["statvfs"]
        _orig_statvfs = os.statvfs
        class _FakeVfs:
            def __init__(self, d):
                self.f_blocks = d["f_blocks"]
                self.f_frsize = d["f_frsize"]
                self.f_bfree = d["f_bfree"]
                self.f_bavail = d["f_bavail"]
        def _patched_statvfs(path):
            if path == "/":
                return _FakeVfs(_sv)
            return _orig_statvfs(path)
        os.statvfs = _patched_statvfs
    if "procEntries" in _sc or "permErrDirs" in _sc:
        _entries = list(_sc.get("procEntries", []))
        _perm_dirs = set(_sc.get("permErrDirs", []))
        _has_proc = "procEntries" in _sc
        _orig_listdir = os.listdir
        def _patched_listdir(path="."):
            if _has_proc and path == "/proc":
                return list(_entries)
            if path in _perm_dirs:
                raise PermissionError(path)
            return _orig_listdir(path)
        os.listdir = _patched_listdir
    _virtual_files = _sc.get("virtualFiles", {})
    _missing_files = set(_sc.get("missingFiles", []))
    _perm_files = set(_sc.get("permErrFiles", []))
    if _virtual_files or _missing_files or _perm_files:
        _orig_open = builtins.open
        def _patched_open(file, *args, **kwargs):
            if isinstance(file, str):
                if file in _perm_files:
                    raise PermissionError(file)
                if file in _missing_files:
                    raise FileNotFoundError(file)
                if file in _virtual_files:
                    return io.StringIO(_virtual_files[file])
            return _orig_open(file, *args, **kwargs)
        builtins.open = _patched_open

_cmd_cfg_path = os.environ.get("AUDIT_TEST_CMD_CFG")
if _cmd_cfg_path and os.path.isfile(_cmd_cfg_path):
    with open(_cmd_cfg_path, "r", encoding="utf-8") as _cf:
        _cfg = json.load(_cf)
    _orig_run = subprocess.run
    def _dispatch_cmd(argv, env):
        cmd = argv[0]
        args = list(argv[1:])
        if cmd == "sudo":
            if _cfg.get("sudoFailAll"):
                return 1, "", "sudo: a password is required\n"
            if args[:1] == ["-n"]:
                args = args[1:]
            if len(args) >= 2 and args[0] == "-u":
                expected_u = _cfg.get("expectSudoUser")
                if expected_u and args[1] != expected_u:
                    return 2, "", f"unexpected sudo user {args[1]}\n"
                args = args[2:]
            if not args:
                return 1, "", ""
            cmd, args, via_sudo = args[0], args[1:], True
        else:
            via_sudo = False

        if _cfg.get("raiseOnCmd") == cmd:
            raise TimeoutError(f"simulated timeout on {cmd}")

        if cmd == "journalctl":
            is_user = "--user" in args
            if is_user:
                exp_xdg = _cfg.get("expectUserXdg")
                if exp_xdg:
                    if env.get("XDG_RUNTIME_DIR") != exp_xdg:
                        return 3, "", f"bad XDG_RUNTIME_DIR={env.get('XDG_RUNTIME_DIR')}\n"
                    if env.get("DBUS_SESSION_BUS_ADDRESS") != f"unix:path={exp_xdg}/bus":
                        return 3, "", "bad DBUS_SESSION_BUS_ADDRESS\n"
            if "-k" in args:
                if via_sudo and _cfg.get("failSudoOom"):
                    return 1, "", ""
                return 0, _cfg.get("oomJournal", ""), ""
            unit = args[args.index("-u") + 1] if "-u" in args else ""
            key = f"{'sudo:' if via_sudo else ''}{'user:' if is_user else 'sys:'}{unit}"
            journals = _cfg.get("journals", {})
            if key in journals:
                entry = journals[key]
                if isinstance(entry, dict):
                    return entry.get("rc", 0), entry.get("out", ""), ""
                return 0, entry, ""
            return 0, "-- No entries --\n", ""

        if cmd == "systemctl":
            is_user = "--user" in args
            if is_user:
                exp_xdg = _cfg.get("expectUserXdg")
                if exp_xdg and env.get("XDG_RUNTIME_DIR") != exp_xdg:
                    return 3, "", ""
            if "--failed" in args:
                entry = _cfg.get("failedUser" if is_user else "failedSys", {"rc": 0, "out": ""})
                return entry.get("rc", 0), entry.get("out", ""), ""
            if "show" in args:
                unit = args[args.index("show") + 1] if "--timestamp=unix" not in args else args[args.index("show") + 2]
                key = f"{'user:' if is_user else 'sys:'}{unit}"
                if not unit.endswith(".slice"):
                    if "--timestamp=unix" not in args:
                        return 5, "", "missing --timestamp=unix in systemctl show\n"
                    for prop in ("LastTriggerUSec", "ExecMainExitTimestamp", "InactiveEnterTimestamp", "Triggers"):
                        if prop not in args:
                            return 5, "", f"missing systemctl show prop {prop}\n"
                entry = _cfg.get("systemctlShow", {}).get(key)
                if entry is not None:
                    return entry.get("rc", 0), entry.get("out", ""), ""
                return 1, "", ""
            return 1, "", ""

        if cmd == "psql":
            for tok in _cfg.get("expectPsqlArgs", []):
                if tok not in args:
                    return 4, "", f"missing psql arg {tok}\n"
            sql_arg = args[args.index("-Atc") + 1] if "-Atc" in args else ""
            for col in (
                "archive_mode", "wal_level", "max_connections", "shared_buffers",
                "active_connections", "idle_connections", "archiver_failed_count",
            ):
                if col not in sql_arg:
                    return 6, "", f"missing sql key {col}\n"
            pg = _cfg.get("psql", {"rc": 1, "out": "", "err": "conn refused"})
            return pg.get("rc", 0), pg.get("out", ""), pg.get("err", "")

        if cmd == "ufw":
            u = _cfg.get("ufw", {"rc": 1, "out": ""})
            return u.get("rc", 0), u.get("out", ""), ""

        if cmd == "sshd":
            s = _cfg.get("sshd", {"rc": 1, "out": ""})
            return s.get("rc", 0), s.get("out", ""), ""

        if cmd == "ss":
            if via_sudo and _cfg.get("failSudoSs"):
                return 1, "", ""
            s = _cfg.get("ss", {"rc": 1, "out": ""})
            return s.get("rc", 0), s.get("out", ""), ""

        if cmd == "docker":
            if via_sudo and _cfg.get("failSudoDocker"):
                return 1, "", ""
            if args[:1] == ["logs"]:
                d = _cfg.get("dockerLogs", {}).get(args[-1], {"rc": 1, "out": "", "err": ""})
                return d.get("rc", 0), d.get("out", ""), d.get("err", "")
            if args[:1] == ["ps"]:
                d = _cfg.get("dockerPs", {"rc": 1, "out": ""})
                return d.get("rc", 0), d.get("out", ""), ""
            return 1, "", ""

        if cmd == "find":
            target = args[0] if args else ""
            fmap = _cfg.get("findDirs", {})
            if target in fmap:
                entry = fmap[target]
                if isinstance(entry, dict):
                    for tok in entry.get("expectArgs", []):
                        if tok not in args:
                            return 7, "", f"missing find arg {tok}\n"
                    return entry.get("rc", 0), entry.get("out", ""), ""
                return 0, entry, ""
            return 1, "", ""

        if cmd == "cat":
            if via_sudo and _cfg.get("failSudoCat"):
                return 1, "", ""
            p = args[0] if args else ""
            if p and os.path.isfile(p):
                with open(p, "r", encoding="utf-8", errors="ignore") as fh:
                    return 0, fh.read(), ""
            return 1, "", ""

        return 127, "", f"unexpected cmd {cmd}"

    def _patched_run(cmd, *args, **kwargs):
        if isinstance(cmd, list) and cmd:
            rc, out, err = _dispatch_cmd(cmd, kwargs.get("env") or os.environ)
            return subprocess.CompletedProcess(cmd, rc, out, err)
        return _orig_run(cmd, *args, **kwargs)
    subprocess.run = _patched_run
`;

const FAKE_SSH_PY = String.raw`#!/usr/bin/env python3
import os, signal, subprocess, sys

mode = os.environ.get("AUDIT_TEST_SSH_MODE", "run_python")
expected_target = os.environ.get("AUDIT_TEST_SSH_TARGET", "")

if mode == "sleep_timeout":
    sys.stdin.read()
    signal.pause()
    sys.exit(0)

if expected_target:
    expected_prefix = [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "StrictHostKeyChecking=accept-new",
        expected_target,
        "python3", "-",
    ]
    if sys.argv[1:10] != expected_prefix or len(sys.argv) != 11:
        sys.stderr.write(f"unexpected ssh argv: {sys.argv[1:]!r}\n")
        sys.exit(99)

if mode == "raw_json":
    sys.stdin.read()
    sys.stdout.write(os.environ.get("AUDIT_TEST_SSH_STDOUT", ""))
    sys.exit(0)

if mode == "fail_stderr":
    sys.stdin.read()
    sys.stderr.write(os.environ.get("AUDIT_TEST_SSH_STDERR", "permission denied"))
    sys.exit(255)

if mode == "fail_empty":
    sys.stdin.read()
    sys.exit(255)

script = sys.stdin.read()
cfg_b64 = sys.argv[10]
env = os.environ.copy()
py_dir = env.get("AUDIT_TEST_PY_DIR", "")
if py_dir:
    env["PYTHONPATH"] = py_dir + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
if env.get("AUDIT_TEST_CLEAR_XDG") == "1":
    env.pop("XDG_RUNTIME_DIR", None)
elif "AUDIT_TEST_SET_XDG" in env:
    env["XDG_RUNTIME_DIR"] = env["AUDIT_TEST_SET_XDG"]

p = subprocess.run([sys.executable, "-", cfg_b64], input=script, text=True, env=env)
sys.exit(p.returncode)
`;

interface HarnessPaths {
  readonly root: string;
  readonly sshDir: string;
  readonly pyDir: string;
}

function setupHarness(t: test.TestContext): HarnessPaths {
  const root = makeTmp(t);
  const sshDir = join(root, 'ssh-bin');
  const pyDir = join(root, 'py-patch');
  mkdirSync(sshDir);
  mkdirSync(pyDir);

  const sshPath = join(sshDir, 'ssh');
  writeFileSync(sshPath, FAKE_SSH_PY, 'utf8');
  chmodSync(sshPath, 0o755);
  writeFileSync(join(pyDir, 'sitecustomize.py'), SITECUSTOMIZE_PY, 'utf8');
  return { root, sshDir, pyDir };
}

async function withEnv<T>(
  patch: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function stubFetch(
  t: test.TestContext,
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): { restore: () => void } {
  const mocked = t.mock.method(globalThis, 'fetch', impl);
  return { restore: () => { mocked.mock.restore(); } };
}

test('probeLiveHost executes REMOTE_HOST_COLLECTOR_PY end-to-end across all 6 host layers', async (t) => {
  const h = setupHarness(t);
  const relDir = join(h.root, 'releases');
  const permRelDir = join(h.root, 'perm-releases');
  mkdirSync(relDir);
  mkdirSync(permRelDir);
  mkdirSync(join(relDir, 'rel-1'));
  mkdirSync(join(relDir, 'rel-2'));
  writeFileSync(join(relDir, 'not-a-dir.txt'), 'skip', 'utf8');

  const caddyDir = join(h.root, 'caddy');
  mkdirSync(caddyDir);
  writeFileSync(join(caddyDir, 'Caddyfile'), 'ok', 'utf8');
  writeFileSync(join(caddyDir, 'Caddyfile.bak.1'), 'bak', 'utf8');
  writeFileSync(join(caddyDir, 'Caddyfile.bak.2'), 'bak', 'utf8');

  const lockPresent = join(h.root, 'live-manual');
  const lockMissing = join(h.root, 'live-hold');
  writeFileSync(lockPresent, '1', 'utf8');

  const envFile = join(h.root, 'prod.env');
  const distFile = join(h.root, 'dist.js');
  writeFileSync(envFile, 'ENABLE_ROUTE_X=true\n', 'utf8');
  writeFileSync(distFile, 'console.log("old bundle");\n', 'utf8');

  const probeCfgFile = join(h.root, 'uptime.json');
  writeFileSync(probeCfgFile, '{"url":"https://app.example.com","expect": 401}\n', 'utf8');

  const stockStateJson = join(h.root, 'stock-read.json');
  writeFileSync(stockStateJson, JSON.stringify({ read: { pool: '0 addresses clean today' } }), 'utf8');
  const stockStateIgnored = join(h.root, 'stock-ignored.json');
  writeFileSync(stockStateIgnored, JSON.stringify({ meta: 'stale_outer_marker', read: { pool: 'healthy' } }), 'utf8');
  const stockStateText = join(h.root, 'stock-plain.txt');
  writeFileSync(stockStateText, 'plain line one\n', 'utf8');

  const pyScenarioPath = join(h.root, 'py-scenario.json');
  writeFileSync(pyScenarioPath, JSON.stringify({
    now: FIXED_EPOCH,
    uid: 1000,
    statvfs: { f_blocks: 1000, f_frsize: 4096, f_bfree: 400, f_bavail: 200 },
    procEntries: ['self', '100', '101', '102', '103', '999'],
    permErrDirs: [permRelDir],
    missingFiles: ['/proc/999/status', '/proc/102/smaps_rollup', '/proc/103/smaps_rollup'],
    virtualFiles: {
      '/proc/meminfo': [
        'MemTotal:       16777216 kB',
        'MemAvailable:    8388608 kB',
        'SwapTotal:       4194304 kB',
        'SwapFree:        3145728 kB',
        'MalformedSingleToken',
      ].join('\n'),
      '/proc/100/status': 'Name:\tinit\nState:\tS (sleeping)\nVmRSS:\t2048 kB\n',
      '/proc/101/status': 'Name:\tdefunct-worker\nState:\tZ (zombie)\n',
      '/proc/102/status': 'Name:\tchromium-gpu\nState:\tS (sleeping)\nVmRSS:\t51200 kB\n',
      '/proc/103/status': 'Name:\tCHROME-main\nState:\tS (sleeping)\nVmRSS:\t102400 kB\n',
    },
  }));

  const repeatedWarn = Array.from(
    { length: 25 },
    (_, i) => `2027-01-01T12:00:${String(i).padStart(2, '0')}.123Z WARN 203.0.113.${i + 1} req deadbeef1234 retry ${10 + i} failed`,
  ).join('\n');
  const repeatedErr2 = Array.from({ length: 22 }, () => 'ERROR upstream timeout 503').join('\n');
  const repeatedErr3 = Array.from({ length: 21 }, () => 'ERROR third lower priority fail').join('\n');
  const belowThresh = Array.from({ length: 19 }, () => 'WARN infrequent fail').join('\n');
  const infoNoise = Array.from({ length: 30 }, () => 'INFO all good ok').join('\n');

  const cmdCfgPath = join(h.root, 'cmd-cfg.json');
  writeFileSync(cmdCfgPath, JSON.stringify({
    expectSudoUser: 'postgres',
    expectUserXdg: '/run/user/1000',
    expectPsqlArgs: ['-d', 'app_prod', '-p', '5433', '-U', 'auditor'],
    oomJournal: [
      `${FIXED_EPOCH - 3600}.5 host kernel: Out of memory: Killed process 42 (node)`,
      `${FIXED_EPOCH - 9 * 86400}.2 host kernel: oom-kill:constraint=CONSTRAINT_MEMCG`,
      'badts host kernel: killed process 99 (worker)',
      `${FIXED_EPOCH - 100}.1 host kernel: normal message`,
    ].join('\n'),
    failedSys: {
      rc: 0,
      out: [
        'api.service loaded failed failed',
        'job.timer loaded failed failed',
        'app.socket loaded failed failed',
        'mnt.mount loaded failed failed',
        'ignored.scope loaded failed failed',
      ].join('\n'),
    },
    failedUser: { rc: 0, out: 'sync.service loaded failed failed\n' },
    systemctlShow: {
      'sys:app.slice': { rc: 0, out: 'MemoryCurrent=1048576\nMemoryHigh=2097152\nMemoryMax=4294967296\nNoEqualsLine\n' },
      'sys:huge.slice': { rc: 0, out: 'MemoryCurrent=[not set]\nMemoryHigh=infinity\nMemoryMax=18446744073709551615\n' },
      'sys:t1.timer': {
        rc: 0,
        out: [
          'ActiveState=active',
          'Result=success',
          `ExecMainExitTimestamp=@${FIXED_EPOCH - 7200}`,
          `InactiveEnterTimestamp=@${FIXED_EPOCH - 18000}`,
        ].join('\n') + '\n',
      },
      'user:t2.service': {
        rc: 0,
        out: 'ActiveState=inactive\nResult=success\nExecMainExitTimestamp=0\nInactiveEnterTimestamp=@0\nLastTriggerUSec=n/a\n',
      },
      'sys:backup.service': {
        rc: 0,
        out: `ActiveState=inactive\nResult=success\nExecMainExitTimestamp=@${FIXED_EPOCH - 14400}\n`,
      },
      'sys:doctor.service': { rc: 0, out: 'ActiveState=inactive\nResult=success\n' },
      'sys:restore.service': {
        rc: 0,
        out: `ActiveState=inactive\nResult=success\nInactiveEnterTimestamp=@${FIXED_EPOCH - 48 * 3600}\n`,
      },
    },
    psql: {
      rc: 0,
      out: `${JSON.stringify({
        archive_mode: 'on',
        wal_level: 'replica',
        max_connections: 250,
        shared_buffers: '2GB',
        active_connections: 5,
        idle_connections: 15,
        archiver_failed_count: 1,
      })}\n`,
    },
    ufw: { rc: 0, out: 'Status: active\n22/tcp LIMIT Anywhere\n80/tcp ALLOW Anywhere\n' },
    sshd: { rc: 0, out: 'passwordauthentication no\npermitrootlogin prohibit-password\n' },
    ss: {
      rc: 0,
      out: [
        'LISTEN 0 128 0.0.0.0:443 0.0.0.0:* users:(("caddy",pid=1,fd=3))',
        'LISTEN 0 128 [::1]:5432 [::]:* users:(("postgres",pid=2,fd=4))',
        'LISTEN 0 128 127.0.0.1:8080 0.0.0.0:*',
        'LISTEN 0 128 127.0.0.1:notaport 0.0.0.0:*',
        'short line',
      ].join('\n'),
    },
    dockerLogs: {
      worker: { rc: 0, out: 'INFO ok\n', err: Array.from({ length: 21 }, () => 'timeout waiting on queue').join('\n') },
    },
    dockerPs: { rc: 0, out: 'old-one\nold-two\n\n' },
    findDirs: {
      [relDir]: `${relDir}/a\n${relDir}/b\n${relDir}/c\n${relDir}/d\n${relDir}/e\n`,
      [permRelDir]: `${permRelDir}/r1\n${permRelDir}/r2\n${permRelDir}/r3\n`,
    },
    journals: {
      'user:t2.service': `${FIXED_EPOCH - 10800}.0 host t2: finished\n`,
      'sys:dm1.service': 'deadman ping ok\n',
      'sys:dm2.service': 'deadman is not configured\n',
      'sys:api.service': `${repeatedWarn}\n${repeatedErr2}\n${repeatedErr3}\n${belowThresh}\n${infoNoise}\n`,
      'user:user-api.service': Array.from({ length: 22 }, () => '502 bad gateway upstream').join('\n'),
      'user:door.service': 'line ok\nupstream :8795 connection refused\nRelayIoError on slot 1\n',
      'sys:stock2.service': 'alert: balance $0.00 remaining\n',
    },
  }));

  const spec: HostTargetSpec = {
    name: 'edge-us-box',
    sshTarget: 'env:TEST_EDGE_SSH',
    checkUserUnits: true,
    cgroupSlices: ['app.slice', 'huge.slice', 'missing.slice'],
    releaseDirs: [{ path: relDir, maxCount: 10 }, { path: permRelDir, maxCount: 10 }],
    caddyDir,
    checkDocker: true,
    timers: [
      { name: 't1.timer', userUnit: false, maxStaleHours: 6 },
      { name: 't2.service', userUnit: true, maxStaleHours: 6 },
      { name: 't3.service', userUnit: false, maxStaleHours: 6 },
    ],
    pg: { dbName: 'app_prod', sudoUser: 'postgres', pgUser: 'auditor', port: 5433 },
    backups: {
      backupUnit: 'backup.service',
      doctorUnit: 'doctor.service',
      restoreDrillUnit: 'restore.service',
      deadmanLogUnits: ['dm1.service', 'dm2.service'],
    },
    security: {
      requireUfw: true,
      requireSshLimit: true,
      lockFiles: [lockPresent, lockMissing],
      envDistDrift: {
        envPath: envFile,
        distPath: distFile,
        envMarker: 'ENABLE_ROUTE_X=true',
        distMarker: 'routeX',
      },
    },
    logs: {
      units: ['api.service'],
      userUnits: ['user-api.service'],
      containers: ['worker'],
      probeConfigPaths: [probeCfgFile],
      deadUpstreamUnits: ['door.service'],
      stockUnits: [
        { unit: 'stock1.service', userUnit: true, stateFile: stockStateJson, label: 'ip-pool', failPatterns: ['0 addresses clean', 'balance $0.'] },
        { unit: 'stock-ok.service', userUnit: false, stateFile: stockStateIgnored, failPatterns: ['stale_outer_marker'] },
        { unit: 'stock2.service', userUnit: false, stateFile: stockStateText, failPatterns: ['balance $0.'] },
      ],
    },
  };

  const snap = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'ops-edge-alias',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
    AUDIT_TEST_CLEAR_XDG: '1',
  }, () => probeLiveHost(spec, { env: { TEST_EDGE_SSH: 'ops-edge-alias' } }));

  assert.equal(snap.reachable, true);
  assert.equal(snap.name, 'edge-us-box');
  assert.equal(snap.hostRamBytes, 16777216 * 1024);
  assert.equal(snap.ramAvailableBytes, 8388608 * 1024);
  assert.equal(snap.swapUsedPct, 25);
  assert.equal(snap.diskUsedPct, 75);
  assert.equal(snap.zombieCount, 1);
  assert.equal(snap.idleBrowserProcCount, 2);
  assert.equal(snap.idleBrowserRssBytes, (51200 + 102400) * 1024);
  assert.equal(snap.oomKills7d, 2);
  assert.equal(snap.oomKills14d, 3);

  assert.deepEqual(snap.slices, [
    { name: 'app.slice', memoryCurrentBytes: 1048576, memoryHighBytes: 2097152, memoryMaxBytes: 4294967296 },
    { name: 'huge.slice', memoryCurrentBytes: null, memoryHighBytes: null, memoryMaxBytes: null },
  ]);
  assert.deepEqual(snap.failedSystemUnits, ['api.service', 'job.timer', 'app.socket', 'mnt.mount']);
  assert.deepEqual(snap.failedUserUnits, ['sync.service']);
  assert.equal(snap.timers.length, 2);
  assert.deepEqual(snap.timers[0], { name: 't1.timer', activeState: 'active', result: 'success', ageHours: 2 });
  assert.deepEqual(snap.timers[1], { name: 't2.service', activeState: 'inactive', result: 'success', ageHours: 3 });

  assert.equal(snap.releaseDirCounts[relDir], 2);
  assert.equal(snap.releaseDirCounts[permRelDir], 3);
  assert.equal(snap.exitedContainers, 2);
  assert.equal(snap.staleCaddyBackupCount, 2);

  assert.deepEqual(snap.pg, {
    ok: true,
    error: undefined,
    archiveMode: 'on',
    walLevel: 'replica',
    maxConnections: 250,
    sharedBuffersMb: 2048,
    activeConnections: 5,
    idleConnections: 15,
    archiverFailedCount: 1,
  });
  assert.deepEqual(snap.backups, {
    backupAgeHours: 4,
    backupResult: 'success',
    doctorResult: 'success',
    restoreDrillAgeDays: 2,
    restoreDrillResult: 'success',
    deadmanStatus: 'not_configured',
  });
  assert.equal(snap.security?.ufwActive, true);
  assert.equal(snap.security?.sshRateLimited, true);
  assert.equal(snap.security?.sshPasswordAuth, false);
  assert.equal(snap.security?.sshPermitRootLogin, 'prohibit-password');
  assert.deepEqual(snap.security?.listeners, [
    { address: '0.0.0.0', port: 443, process: 'caddy' },
    { address: '::1', port: 5432, process: 'postgres' },
    { address: '127.0.0.1', port: 8080, process: '' },
  ]);
  assert.equal(snap.security?.lockFiles[lockPresent], true);
  assert.equal(snap.security?.lockFiles[lockMissing], false);
  assert.equal(snap.security?.envDistDrift, true);

  assert.equal(snap.logs?.topRepeatedLines24h.length, 4);
  const apiLines = snap.logs?.topRepeatedLines24h.filter((e) => e.source === 'api.service') ?? [];
  assert.equal(apiLines.length, 2);
  assert.equal(apiLines[0]?.count, 25);
  assert.match(apiLines[0]?.sample ?? '', /<ts> WARN <ip> req <hex> retry <n> failed/);
  assert.equal(apiLines[1]?.count, 22);
  assert.equal(snap.logs?.intentional401Configs.length, 1);
  assert.match(snap.logs?.intentional401Configs[0] ?? '', /uptime\.json|\[token\]\.json$/);
  assert.equal(snap.logs?.deadUpstreamHits.length, 1);
  assert.equal(snap.logs?.deadUpstreamHits[0]?.count, 2);
  assert.equal(snap.logs?.stockHits.length, 2);
  assert.equal(snap.logs?.stockHits[0]?.label, 'ip-pool');
  assert.equal(snap.logs?.stockHits[0]?.matchedPattern, '0 addresses clean');
  assert.equal(snap.logs?.stockHits[1]?.label, 'stock2.service');
});

test('probeLiveHost exercises Python fallbacks (sudo-denied, non-sudo, unit parsers, empty/zero edges)', async (t) => {
  const h = setupHarness(t);
  const probeCfgFile = join(h.root, 'probe2.json');
  writeFileSync(probeCfgFile, 'expect = 401\n', 'utf8');
  const stateJsonNoRead = join(h.root, 'stock-noread.json');
  writeFileSync(stateJsonNoRead, JSON.stringify({ note: '0 slots left' }), 'utf8');
  const envFile = join(h.root, 'e.env');
  const distFile = join(h.root, 'd.js');
  writeFileSync(envFile, 'FLAG_ON=1\n', 'utf8');
  writeFileSync(distFile, 'const route = "FLAG_DIST";\n', 'utf8');

  const pyScenarioPath = join(h.root, 'py-fallback.json');
  writeFileSync(pyScenarioPath, JSON.stringify({
    now: FIXED_EPOCH,
    uid: 1001,
    statvfs: { f_blocks: 0, f_frsize: 4096, f_bfree: 0, f_bavail: 0 },
    procEntries: ['200'],
    missingFiles: ['/proc/meminfo', '/proc/200/smaps_rollup'],
    virtualFiles: {
      '/proc/200/status': 'Name:\tcustom-browser\nState:\tS (sleeping)\nVmRSS:\t4096 kB\n',
    },
  }));

  const cmdCfgPath = join(h.root, 'cmd-fallback.json');
  writeFileSync(cmdCfgPath, JSON.stringify({
    sudoFailAll: true,
    expectUserXdg: '/tmp/custom-xdg',
    oomJournal: `${FIXED_EPOCH - 500}.0 host kernel: Out of memory: Killed process 7\n`,
    failedSys: { rc: 1, out: '' },
    systemctlShow: {
      'sys:t-sudo-j.service': { rc: 0, out: 'ActiveState=active\nResult=success\n' },
      'sys:t-lasttrig.timer': {
        rc: 0,
        out: `ActiveState=active\nResult=success\nLastTriggerUSec=${(FIXED_EPOCH - 3600) * 1_000_000}\n`,
      },
    },
    psql: {
      rc: 0,
      out: `${JSON.stringify({
        archive_mode: 'off',
        wal_level: 'minimal',
        max_connections: 100,
        shared_buffers: '512kB',
        active_connections: 1,
        idle_connections: 2,
        archiver_failed_count: 0,
      })}\n`,
    },
    ss: { rc: 0, out: 'LISTEN 0 128 127.0.0.1:9000 0.0.0.0:* users:(("local",pid=9,fd=3))\n' },
    dockerLogs: { web: { rc: 0, out: Array.from({ length: 20 }, () => 'failed request 502').join('\n'), err: '' } },
    dockerPs: { rc: 0, out: 'c1\n' },
    journals: {
      'sys:t-sudo-j.service': 'not-a-timestamp line\n',
      'sys:dm-ok.service': 'deadman sent 200\n',
      'sys:dead-sys.service': 'keeper-stuck loop\n',
    },
  }));

  const spec: HostTargetSpec = {
    name: 'fallback-box',
    sshTarget: 'fallback-box',
    checkUserUnits: false,
    browserProcPattern: 'custom-browser',
    checkDocker: true,
    timers: [
      { name: 't-sudo-j.service', userUnit: false },
      { name: 't-lasttrig.timer', userUnit: false },
    ],
    pg: { dbName: 'db1' },
    backups: { deadmanLogUnits: ['dm-ok.service'] },
    security: {
      envDistDrift: { envPath: envFile, distPath: distFile, envMarker: 'FLAG_ON=1', distMarker: 'FLAG_DIST' },
    },
    logs: {
      containers: ['web'],
      probeConfigPaths: [probeCfgFile],
      deadUpstreamUnits: ['dead-sys.service'],
      stockUnits: [{ unit: 'st.service', stateFile: stateJsonNoRead, failPatterns: ['0 slots left'] }],
    },
  };

  const snap = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'fallback-box',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
    AUDIT_TEST_CLEAR_XDG: undefined,
    AUDIT_TEST_SET_XDG: '/tmp/custom-xdg',
  }, () => probeLiveHost(spec));

  assert.equal(snap.reachable, true);
  assert.equal(snap.hostRamBytes, 0);
  assert.equal(snap.swapUsedPct, 0);
  assert.equal(snap.diskUsedPct, 0);
  assert.equal(snap.oomKills7d, 1);
  assert.equal(snap.idleBrowserProcCount, 1);
  assert.equal(snap.idleBrowserRssBytes, 4096 * 1024);
  assert.deepEqual(snap.failedSystemUnits, []);
  assert.deepEqual(snap.failedUserUnits, []);
  assert.equal(snap.timers.length, 2);
  assert.equal(snap.timers[0]?.ageHours, null);
  assert.equal(snap.timers[1]?.ageHours, 1);
  assert.equal(snap.pg?.ok, true);
  assert.equal(snap.pg?.sharedBuffersMb, 1);
  assert.equal(snap.backups?.deadmanStatus, 'configured');
  assert.equal(snap.backups?.backupAgeHours, null);
  assert.equal(snap.backups?.restoreDrillAgeDays, null);
  assert.equal(snap.security?.ufwActive, null);
  assert.equal(snap.security?.listeners.length, 1);
  assert.equal(snap.security?.envDistDrift, false);
  assert.equal(snap.exitedContainers, 1);
  assert.equal(snap.logs?.intentional401Configs.length, 1);
  assert.match(snap.logs?.intentional401Configs[0] ?? '', /probe2\.json|\[token\]\.json$/);
  assert.equal(snap.logs?.deadUpstreamHits.length, 1);
  assert.equal(snap.logs?.stockHits.length, 1);
  assert.equal(snap.logs?.topRepeatedLines24h[0]?.source, 'docker:web');
});

test('probeLiveHost covers Python PG failure, run() exception, size units, UFW ALLOW, and minimal spec', async (t) => {
  const h = setupHarness(t);
  const pyScenarioPath = join(h.root, 'py-min.json');
  writeFileSync(pyScenarioPath, JSON.stringify({
    now: FIXED_EPOCH,
    statvfs: { f_blocks: 100, f_frsize: 4096, f_bfree: 50, f_bavail: 50 },
    procEntries: [],
    virtualFiles: { '/proc/meminfo': 'MemTotal: 1024 kB\nMemAvailable: 512 kB\n' },
  }));

  const cmdCfgPath = join(h.root, 'cmd-min.json');
  writeFileSync(cmdCfgPath, JSON.stringify({
    oomJournal: '',
    failedSys: { rc: 0, out: '' },
    psql: { rc: 2, out: '', err: '' },
    ufw: { rc: 0, out: 'Status: active\n22/tcp ALLOW Anywhere\n' },
    sshd: { rc: 0, out: 'passwordauthentication yes\npermitrootlogin yes\n' },
    ss: { rc: 1, out: '' },
    journals: { 'sudo:sys:t-sudo.service': `${FIXED_EPOCH - 1800}.0 host t-sudo: ok\n` },
    systemctlShow: { 'sys:t-sudo.service': { rc: 0, out: 'ActiveState=inactive\nResult=success\n' } },
  }));

  const snap1 = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'min-box',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
  }, () => probeLiveHost({
    name: 'min-box',
    sshTarget: 'min-box',
    timers: [{ name: 't-sudo.service' }],
    pg: { dbName: 'db1' },
    security: { requireUfw: true },
  }));

  assert.equal(snap1.reachable, true);
  assert.equal(snap1.pg?.ok, false);
  assert.equal(snap1.pg?.error, 'exit 2');
  assert.equal(snap1.security?.ufwActive, true);
  assert.equal(snap1.security?.sshRateLimited, false);
  assert.equal(snap1.security?.sshPasswordAuth, true);
  assert.equal(snap1.security?.sshPermitRootLogin, 'yes');
  assert.equal(snap1.timers[0]?.ageHours, 0.5);
  assert.equal(snap1.backups, undefined);
  assert.equal(snap1.logs, undefined);

  // Trigger subprocess.run exception path (returns rc=124, err=str(e))
  writeFileSync(cmdCfgPath, JSON.stringify({ raiseOnCmd: 'psql', oomJournal: '', failedSys: { rc: 0, out: '' } }));
  const snapExc = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'min-box',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
  }, () => probeLiveHost({ name: 'min-box', sshTarget: 'min-box', pg: { dbName: 'db1' } }));
  assert.equal(snapExc.pg?.ok, false);
  assert.match(snapExc.pg?.error ?? '', /simulated timeout on psql/);

  // Test MB / unknown unit / invalid shared_buffers in parse_size_mb
  for (const [rawSize, expectedMb] of [['512MB', 512], ['128TB', 128], ['none', null]] as const) {
    writeFileSync(cmdCfgPath, JSON.stringify({
      oomJournal: '',
      failedSys: { rc: 0, out: '' },
      psql: {
        rc: 0,
        out: `${JSON.stringify({
          archive_mode: 'on',
          wal_level: 'replica',
          max_connections: 100,
          shared_buffers: rawSize,
          active_connections: 0,
          idle_connections: 0,
          archiver_failed_count: 0,
        })}\n`,
      },
    }));
    const snap = await withEnv({
      PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
      AUDIT_TEST_SSH_MODE: 'run_python',
      AUDIT_TEST_SSH_TARGET: 'min-box',
      AUDIT_TEST_PY_DIR: h.pyDir,
      AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
      AUDIT_TEST_CMD_CFG: cmdCfgPath,
    }, () => probeLiveHost({ name: 'min-box', sshTarget: 'min-box', pg: { dbName: 'db1' } }));
    assert.equal(snap.pg?.sharedBuffersMb, expectedMb);
  }
});

test('probeLiveHost handles real-world Linux bugs: root-owned caddyDir, systemd timers, and smaps_rollup PSS', async (t) => {
  const h = setupHarness(t);
  const permCaddyDir = join(h.root, 'root-caddy');
  mkdirSync(permCaddyDir);

  const pyScenarioPath = join(h.root, 'py-real-linux.json');
  writeFileSync(pyScenarioPath, JSON.stringify({
    now: FIXED_EPOCH,
    uid: 1000,
    statvfs: { f_blocks: 100, f_frsize: 4096, f_bfree: 50, f_bavail: 50 },
    procEntries: ['301', '302', '303', '304', '305'],
    permErrDirs: [permCaddyDir],
    permErrFiles: ['/proc/302/smaps_rollup'],
    missingFiles: ['/proc/304/smaps_rollup'],
    virtualFiles: {
      '/proc/meminfo': 'MemTotal: 16777216 kB\nMemAvailable: 8388608 kB\n',
      // 301: readable smaps_rollup -> must use Pss (2000 kB), NOT inflated VmRSS (6000 kB)
      '/proc/301/status': 'Name:\tchrome\nState:\tS (sleeping)\nVmRSS:\t6000 kB\nRssAnon:\t1500 kB\nRssShmem:\t100 kB\n',
      '/proc/301/smaps_rollup': '0000-ffff ---p 0 00:00 0 [rollup]\nRss: 6000 kB\nPss: 2000 kB\n',
      // 302: PermissionError on smaps_rollup -> must fall back to RssAnon + RssShmem (1200 + 300 = 1500 kB), NOT VmRSS
      '/proc/302/status': 'Name:\tchromium\nState:\tS (sleeping)\nVmRSS:\t9000 kB\nRssAnon:\t1200 kB\nRssShmem:\t300 kB\n',
      // 303: smaps_rollup present with Pss: 0 kB -> must keep 0 (not fall back to VmRSS)
      '/proc/303/status': 'Name:\tchrome-zygote\nState:\tS (sleeping)\nVmRSS:\t4000 kB\n',
      '/proc/303/smaps_rollup': 'Rss: 4000 kB\nPss: 0 kB\n',
      // 304: missing smaps_rollup and no RssAnon/RssShmem -> falls back to VmRSS (500 kB)
      '/proc/304/status': 'Name:\tchrome-helper\nState:\tS (sleeping)\nVmRSS:\t500 kB\n',
      // 305: smaps_rollup without Pss line -> falls back to RssAnon only (250 kB)
      '/proc/305/status': 'Name:\tchrome-gpu\nState:\tS (sleeping)\nVmRSS:\t3000 kB\nRssAnon:\t250 kB\n',
      '/proc/305/smaps_rollup': 'Rss: 3000 kB\n',
    },
  }));

  const cmdCfgPath = join(h.root, 'cmd-real-linux.json');
  writeFileSync(cmdCfgPath, JSON.stringify({
    oomJournal: '',
    failedSys: { rc: 0, out: '' },
    findDirs: {
      [permCaddyDir]: {
        rc: 0,
        expectArgs: ['-mindepth', '1', '-maxdepth', '1', '-name', 'Caddyfile.bak*'],
        out: `${permCaddyDir}/Caddyfile.bak.1\n${permCaddyDir}/Caddyfile.bak.2\n${permCaddyDir}/Caddyfile.bak.3\n`,
      },
    },
    systemctlShow: {
      // Active timer: must prefer LastTriggerUSec (@epoch) over stale InactiveEnterTimestamp and 80h boot journal
      'sys:pulse.timer': {
        rc: 0,
        out: [
          'ActiveState=active',
          'Result=success',
          `LastTriggerUSec=@${FIXED_EPOCH - 60}`,
          `InactiveEnterTimestamp=@${FIXED_EPOCH - 80 * 3600}`,
          'Triggers=pulse.service',
        ].join('\n') + '\n',
      },
      // Timer with empty/human LastTriggerUSec -> must check Triggers=.service journal before .timer boot journal
      'sys:trig-fallback.timer': {
        rc: 0,
        out: 'ActiveState=active\nResult=success\nLastTriggerUSec=Sat 2027-01-02 02:00:00 UTC\nTriggers=custom-worker.service\n',
      },
      // Timer with no Triggers= and no timestamps -> infers <name>.service journal before .timer boot journal
      'sys:inferred.timer': {
        rc: 0,
        out: 'ActiveState=active\nResult=success\nLastTriggerUSec=@0\nExecMainExitTimestamp=\nInactiveEnterTimestamp=n/a\n',
      },
      // Timer whose .service has no journal entries -> falls back to .timer journal
      'sys:timer-only.timer': {
        rc: 0,
        out: 'ActiveState=active\nResult=success\nLastTriggerUSec=\nTriggers=timer-only.service\n',
      },
    },
    journals: {
      'sys:pulse.timer': `${FIXED_EPOCH - 80 * 3600}.0 host systemd[1]: Started pulse.timer.\n`,
      'sys:trig-fallback.timer': `${FIXED_EPOCH - 80 * 3600}.0 host systemd[1]: Started trig-fallback.timer.\n`,
      'sys:custom-worker.service': `${FIXED_EPOCH - 180}.0 host worker[1]: done.\n`,
      'sys:inferred.timer': `${FIXED_EPOCH - 80 * 3600}.0 host systemd[1]: Started inferred.timer.\n`,
      'sys:inferred.service': `${FIXED_EPOCH - 360}.0 host inferred[1]: ok.\n`,
      'sys:timer-only.service': '-- No entries --\n',
      'sys:timer-only.timer': `${FIXED_EPOCH - 7200}.0 host systemd[1]: Started timer-only.timer.\n`,
    },
  }));

  const snap = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'real-linux-box',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
  }, () => probeLiveHost({
    name: 'real-linux-box',
    sshTarget: 'real-linux-box',
    caddyDir: permCaddyDir,
    timers: [
      { name: 'pulse.timer', maxStaleHours: 1 },
      { name: 'trig-fallback.timer', maxStaleHours: 1 },
      { name: 'inferred.timer', maxStaleHours: 1 },
      { name: 'timer-only.timer', maxStaleHours: 3 },
    ],
  }));

  assert.equal(snap.reachable, true);
  assert.equal(snap.staleCaddyBackupCount, 3);
  assert.equal(snap.idleBrowserProcCount, 5);
  // 2000 (PSS) + 1500 (RssAnon+RssShmem) + 0 (PSS=0) + 500 (VmRSS) + 250 (RssAnon) = 4250 kB
  assert.equal(snap.idleBrowserRssBytes, 4250 * 1024);

  const byName = new Map(snap.timers.map((tm) => [tm.name, tm.ageHours]));
  assert.ok(Math.abs((byName.get('pulse.timer') ?? -1) - (60 / 3600)) < 1e-6);
  assert.ok(Math.abs((byName.get('trig-fallback.timer') ?? -1) - (180 / 3600)) < 1e-6);
  assert.ok(Math.abs((byName.get('inferred.timer') ?? -1) - (360 / 3600)) < 1e-6);
  assert.ok(Math.abs((byName.get('timer-only.timer') ?? -1) - 2) < 1e-6);

  // Also ensure sudo-denied on root-owned caddyDir does NOT crash host probe
  writeFileSync(cmdCfgPath, JSON.stringify({ sudoFailAll: true, oomJournal: '', failedSys: { rc: 0, out: '' } }));
  const snapNoSudo = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'run_python',
    AUDIT_TEST_SSH_TARGET: 'real-linux-box',
    AUDIT_TEST_PY_DIR: h.pyDir,
    AUDIT_TEST_PY_SCENARIO: pyScenarioPath,
    AUDIT_TEST_CMD_CFG: cmdCfgPath,
  }, () => probeLiveHost({
    name: 'real-linux-box',
    sshTarget: 'real-linux-box',
    caddyDir: permCaddyDir,
  }));
  assert.equal(snapNoSudo.reachable, true);
  assert.equal(snapNoSudo.staleCaddyBackupCount, null);
});

test('probeLiveHost handles parseRemoteSnapshot edge cases, SSH failures, redaction, and timeout', async (t) => {
  const h = setupHarness(t);

  // Unset env: target fails closed before spawning ssh
  const unsetStart = performance.now();
  const unsetSnap = await probeLiveHost({ name: 'bad-env', sshTarget: 'env:UNSET_SSH_VAR' }, { env: {} });
  const unsetBound = Math.max(50, (performance.now() - unsetStart) * 2 + 20);
  assert.ok(unsetSnap.elapsedMs >= 0 && unsetSnap.elapsedMs <= unsetBound);
  assert.match(unsetSnap.error ?? '', /UNSET_SSH_VAR/);
  assert.deepEqual({ ...unsetSnap, elapsedMs: 0, error: 'checked' }, {
    name: 'bad-env',
    reachable: false,
    error: 'checked',
    elapsedMs: 0,
    hostRamBytes: 0,
    ramAvailableBytes: 0,
    diskUsedPct: 0,
    swapUsedPct: 0,
    zombieCount: 0,
    oomKills7d: 0,
    oomKills14d: 0,
    idleBrowserProcCount: 0,
    idleBrowserRssBytes: 0,
    slices: [],
    failedSystemUnits: [],
    failedUserUnits: [],
    timers: [],
    releaseDirCounts: {},
    exitedContainers: null,
    staleCaddyBackupCount: null,
  });

  // Malformed payload (non-record / reachable !== true)
  const badPayload = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'raw_json',
    AUDIT_TEST_SSH_TARGET: 'box-a',
    AUDIT_TEST_SSH_STDOUT: JSON.stringify({ reachable: false }),
  }, () => probeLiveHost({ name: 'box-a', sshTarget: 'box-a' }));
  assert.equal(badPayload.reachable, false);
  assert.equal(badPayload.error, 'malformed remote probe payload');

  // Coercion & defaults across partial/malformed nested objects + redaction
  const dirtyPayload = {
    reachable: true,
    hostRamBytes: 'bad',
    ramAvailableBytes: Number.NaN,
    diskUsedPct: 12,
    swapUsedPct: 'x',
    zombieCount: null,
    oomKills7d: 1,
    oomKills14d: 2,
    idleBrowserProcCount: 'bad',
    idleBrowserRssBytes: 'bad',
    slices: [null, { memoryCurrentBytes: 'x', memoryHighBytes: 5, memoryMaxBytes: null }],
    failedSystemUnits: [123, 'svc-203.0.113.9.service'],
    failedUserUnits: 'not-array',
    timers: [null, { ageHours: 'bad' }],
    releaseDirCounts: { '/ok': 4, '/bad': 'nope' },
    exitedContainers: 'nope',
    staleCaddyBackupCount: 3,
    pg: { ok: false, error: 'auth failed 203.0.113.11', archiveMode: 123 },
    backups: { deadmanStatus: 'garbage', backupAgeHours: 'x' },
    security: {
      ufwActive: 'yes',
      sshRateLimited: 1,
      sshPasswordAuth: 'no',
      sshPermitRootLogin: 42,
      listeners: [null, { address: '203.0.113.5', port: 'bad', process: 7 }],
      lockFiles: { '/a': true, '/b': 'not-bool' },
      envDistDrift: 'nope',
    },
    logs: {
      topRepeatedLines24h: [null, { source: 1, count: 'x', sample: 2 }],
      intentional401Configs: [42, '/cfg'],
      deadUpstreamHits: [null, {}],
      stockHits: [null, {}],
    },
  };
  const coerced = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'raw_json',
    AUDIT_TEST_SSH_TARGET: 'box-b',
    AUDIT_TEST_SSH_STDOUT: JSON.stringify(dirtyPayload),
  }, () => probeLiveHost({ name: 'box-b', sshTarget: 'box-b' }));
  assert.equal(coerced.reachable, true);
  assert.equal(coerced.hostRamBytes, 0);
  assert.equal(coerced.ramAvailableBytes, 0);
  assert.equal(coerced.diskUsedPct, 12);
  assert.equal(coerced.swapUsedPct, 0);
  assert.equal(coerced.zombieCount, 0);
  assert.equal(coerced.oomKills7d, 1);
  assert.equal(coerced.oomKills14d, 2);
  assert.equal(coerced.idleBrowserProcCount, 0);
  assert.equal(coerced.idleBrowserRssBytes, 0);
  assert.deepEqual(coerced.slices, [{ name: 'unknown', memoryCurrentBytes: null, memoryHighBytes: 5, memoryMaxBytes: null }]);
  assert.deepEqual(coerced.failedSystemUnits, ['svc-[ip].service']);
  assert.deepEqual(coerced.failedUserUnits, []);
  assert.deepEqual(coerced.timers, [{ name: 'unknown', activeState: 'unknown', result: 'unknown', ageHours: null }]);
  assert.deepEqual(coerced.releaseDirCounts, { '/ok': 4 });
  assert.equal(coerced.exitedContainers, null);
  assert.equal(coerced.staleCaddyBackupCount, 3);
  assert.equal(coerced.pg?.ok, false);
  assert.equal(coerced.pg?.error, 'auth failed [ip]');
  assert.equal(coerced.pg?.archiveMode, null);
  assert.equal(coerced.backups?.deadmanStatus, 'unknown');
  assert.equal(coerced.security?.ufwActive, null);
  assert.equal(coerced.security?.sshRateLimited, null);
  assert.equal(coerced.security?.sshPasswordAuth, null);
  assert.equal(coerced.security?.sshPermitRootLogin, null);
  assert.deepEqual(coerced.security?.listeners, [{ address: '[ip]', port: 0, process: '' }]);
  assert.deepEqual(coerced.security?.lockFiles, { '/a': true });
  assert.equal(coerced.security?.envDistDrift, null);
  assert.deepEqual(coerced.logs?.topRepeatedLines24h, [{ source: '', count: 0, sample: '' }]);
  assert.deepEqual(coerced.logs?.intentional401Configs, ['/cfg']);
  assert.deepEqual(coerced.logs?.deadUpstreamHits, [{ source: '', count: 0, sample: '' }]);
  assert.deepEqual(coerced.logs?.stockHits, [{ unit: '', label: '', matchedPattern: '', sample: '' }]);

  // SSH non-zero with stderr (redacted)
  const errWithStderr = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'fail_stderr',
    AUDIT_TEST_SSH_TARGET: 'box-c',
    AUDIT_TEST_SSH_STDERR: 'ssh: connect to host 203.0.113.55 port 22: refused\n',
  }, () => probeLiveHost({ name: 'box-c', sshTarget: 'box-c' }));
  assert.equal(errWithStderr.reachable, false);
  assert.match(errWithStderr.error ?? '', /\[ip\]/);
  assert.doesNotMatch(errWithStderr.error ?? '', /203\.0\.113\.55/);

  // SSH non-zero with empty stderr falls back to Error.message
  const errEmptyStderr = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'fail_empty',
    AUDIT_TEST_SSH_TARGET: 'box-d',
  }, () => probeLiveHost({ name: 'box-d', sshTarget: 'box-d' }));
  assert.equal(errEmptyStderr.reachable, false);
  assert.ok((errEmptyStderr.error ?? '').length > 0);

  // SSH timeout kills hung child cleanly
  const timedOut = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'sleep_timeout',
    AUDIT_TEST_SSH_TARGET: 'box-e',
  }, () => probeLiveHost({ name: 'box-e', sshTarget: 'box-e' }, { sshTimeoutMs: 60 }));
  assert.equal(timedOut.reachable, false);
  assert.ok((timedOut.error ?? '').length > 0);
});

test('probeEdgeTarget and collectLiveSnapshots cover DoH, HTTP headers, tlsOnly, error paths, and concurrency', async (t) => {
  const h = setupHarness(t);
  const nowMs = FIXED_EPOCH * 1000;
  let bodyCanceled = false;

  // Happy DoH + HTTP with all 7 tracked headers + redacted location + body cancel
  const m1 = stubFetch(t, async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://cloudflare-dns.com/dns-query')) {
      assert.match(url, /name=localhost&type=A/);
      assert.equal(new Headers(init?.headers).get('accept'), 'application/dns-json');
      assert.ok(init?.signal instanceof AbortSignal);
      return new Response(JSON.stringify({ Status: 0, Answer: [{ data: '198.51.100.1' }, { data: '198.51.100.2' }] }), { status: 200 });
    }
    assert.equal(url, 'https://localhost/health');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'manual');
    assert.ok(init?.signal instanceof AbortSignal);
    const resp = new Response('ok', {
      status: 302,
      headers: {
        location: 'https://user:secret@app.example.com/login',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'",
        'x-frame-options': 'DENY',
        'cache-control': 'no-store',
        'cf-cache-status': 'DYNAMIC',
        'set-cookie': 'sid=hidden',
      },
    });
    const body = resp.body;
    if (body) {
      const origCancel = body.cancel.bind(body);
      body.cancel = async () => { bodyCanceled = true; return origCancel(); };
    }
    return resp;
  });
  const snapOk = await probeEdgeTarget({ hostname: 'localhost', path: '/health' }, nowMs, 300);
  m1.restore();

  assert.equal(snapOk.hostname, 'localhost');
  assert.equal(snapOk.path, '/health');
  assert.equal(snapOk.dnsResolved, true);
  assert.equal(snapOk.dnsRecordCount, 2);
  assert.equal(snapOk.dnsError, undefined);
  assert.equal(snapOk.tlsOk, false);
  assert.equal(snapOk.certDaysRemaining, null);
  assert.equal(snapOk.certIssuer, null);
  assert.equal(typeof snapOk.tlsError, 'string');
  assert.equal(snapOk.httpStatus, 302);
  assert.equal(snapOk.location, 'https://[redacted]@app.example.com/login');
  assert.equal(snapOk.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal(snapOk.headers['x-content-type-options'], 'nosniff');
  assert.equal(snapOk.headers['referrer-policy'], 'no-referrer');
  assert.equal(snapOk.headers['content-security-policy'], "default-src 'self'");
  assert.equal(snapOk.headers['x-frame-options'], 'DENY');
  assert.equal(snapOk.headers['cache-control'], 'no-store');
  assert.equal(snapOk.headers['cf-cache-status'], 'DYNAMIC');
  assert.equal(snapOk.headers['set-cookie'], undefined);
  assert.equal(bodyCanceled, true);

  // tlsOnly skips HTTP fetch and defaults path to '/'
  let httpCalled = false;
  const m2 = stubFetch(t, async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://cloudflare-dns.com/')) {
      return new Response('err', { status: 503 });
    }
    httpCalled = true;
    return new Response('nope', { status: 200 });
  });
  const snapTlsOnly = await probeEdgeTarget({ hostname: 'localhost', tlsOnly: true }, nowMs, 300);
  m2.restore();
  assert.equal(snapTlsOnly.path, '/');
  assert.equal(snapTlsOnly.dnsResolved, false);
  assert.equal(snapTlsOnly.dnsError, 'DoH HTTP 503');
  assert.equal(snapTlsOnly.httpStatus, null);
  assert.equal(snapTlsOnly.latencyMs, null);
  assert.equal(httpCalled, false);

  // DoH non-record payload + HTTP fetch Error
  const badDohStart = performance.now();
  const m3 = stubFetch(t, async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://cloudflare-dns.com/')) {
      return new Response('"not-an-object"', { status: 200 });
    }
    throw new Error('connect reset 203.0.113.8');
  });
  const snapBadDoh = await probeEdgeTarget({ hostname: 'localhost' }, nowMs, 300);
  m3.restore();
  const badDohBound = Math.max(500, (performance.now() - badDohStart) * 2 + 50);
  assert.equal(snapBadDoh.dnsResolved, false);
  assert.equal(snapBadDoh.dnsError, 'invalid DoH payload');
  assert.equal(snapBadDoh.httpStatus, null);
  assert.ok(snapBadDoh.latencyMs !== null && snapBadDoh.latencyMs >= 0 && snapBadDoh.latencyMs <= badDohBound);
  assert.equal(snapBadDoh.httpError, 'connect reset [ip]');

  // DoH NXDOMAIN (Status !== 0 or empty Answer) + DoH thrown error
  const m4 = stubFetch(t, async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://cloudflare-dns.com/')) {
      return new Response(JSON.stringify({ Status: 3, Answer: [] }), { status: 200 });
    }
    return new Response('', { status: 200 });
  });
  const snapNx = await probeEdgeTarget({ hostname: 'localhost' }, nowMs, 300);
  m4.restore();
  assert.equal(snapNx.dnsResolved, false);
  assert.equal(snapNx.dnsError, 'DNS status=3 answers=0');

  const m5 = stubFetch(t, async () => {
    throw new Error('dns unreachable');
  });
  const snapDohThrow = await probeEdgeTarget({ hostname: 'localhost', tlsOnly: true }, nowMs, 300);
  m5.restore();
  assert.equal(snapDohThrow.dnsResolved, false);
  assert.equal(snapDohThrow.dnsError, 'dns unreachable');

  // collectLiveSnapshots runs hosts and edge concurrently with clamped concurrency
  const m6 = stubFetch(t, async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://cloudflare-dns.com/')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ data: '198.51.100.1' }] }), { status: 200 });
    }
    return new Response('ok', { status: 200 });
  });
  const collected = await withEnv({
    PATH: `${h.sshDir}:${process.env['PATH'] ?? ''}`,
    AUDIT_TEST_SSH_MODE: 'raw_json',
    AUDIT_TEST_SSH_TARGET: 'h1',
    AUDIT_TEST_SSH_STDOUT: JSON.stringify({ reachable: true, hostRamBytes: 8 * GIB, diskUsedPct: 33 }),
  }, () => collectLiveSnapshots(
    [{ name: 'h1', sshTarget: 'h1' }],
    [{ hostname: 'localhost', tlsOnly: true }],
    nowMs,
    { concurrency: 0, edgeTimeoutMs: 300 },
  ));
  m6.restore();
  assert.equal(collected.hosts.length, 1);
  assert.equal(collected.hosts[0]?.reachable, true);
  assert.equal(collected.hosts[0]?.diskUsedPct, 33);
  assert.equal(collected.edge.length, 1);
  assert.equal(collected.edge[0]?.dnsResolved, true);
});
