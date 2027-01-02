// Strictly READ-ONLY parallel host (SSH) and edge (DoH + TLS + HTTPS) collectors for Audit OS.
// Zero writes, zero restarts, bounded concurrency, strict timeouts (<15s total), fail-closed errors.
import { execFile } from 'node:child_process';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts';
import { redactAuditText, redactEdgeSnapshot, redactHostSnapshot } from './audit-live-redact.ts';
import {
  resolveSshTarget,
  type EdgeProbeSnapshot, type EdgeTargetSpec, type HostProbeSnapshot, type HostTargetSpec,
} from './audit-live-types.ts';

const execFileAsync = promisify(execFile);

export interface ProbeRuntimeOptions {
  readonly sshTimeoutMs?: number;
  readonly edgeTimeoutMs?: number;
  readonly concurrency?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Single batched read-only Python collector executed over SSH stdin.
 * Reads configuration from argv[1] (JSON) so zero shell interpolation occurs.
 * Never returns raw secrets, env values, or non-loopback IPs.
 */
const REMOTE_HOST_COLLECTOR_PY = String.raw`
import base64, json, os, re, subprocess, sys, time
from collections import Counter

cfg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
now = time.time()

def run(cmd, timeout=4, extra_env=None):
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:
        return 124, "", str(e)

def user_env():
    uid = os.getuid()
    rt = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{uid}"
    return {"XDG_RUNTIME_DIR": rt, "DBUS_SESSION_BUS_ADDRESS": f"unix:path={rt}/bus"}

def parse_meminfo():
    vals = {}
    try:
        with open("/proc/meminfo", "r", errors="ignore") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2:
                    vals[parts[0].rstrip(":")] = int(parts[1]) * 1024
    except Exception:
        pass
    total = vals.get("MemTotal", 0)
    avail = vals.get("MemAvailable", 0)
    swap_t = vals.get("SwapTotal", 0)
    swap_f = vals.get("SwapFree", 0)
    swap_pct = round(((swap_t - swap_f) / swap_t) * 100, 1) if swap_t > 0 else 0.0
    return total, avail, swap_pct

def disk_used_pct():
    st = os.statvfs("/")
    total = st.f_blocks * st.f_frsize
    avail = st.f_bavail * st.f_frsize
    used = total - (st.f_bfree * st.f_frsize)
    denom = used + avail
    return round((used / denom) * 100, 1) if denom > 0 else 0.0

def proc_mem_bytes(pid, st):
    try:
        with open(f"/proc/{pid}/smaps_rollup", "r", errors="ignore") as sf:
            m_pss = re.search(r"^Pss:\s*(\d+)\s*kB", sf.read(), re.M)
            if m_pss:
                return int(m_pss.group(1)) * 1024
    except Exception:
        pass
    m_anon = re.search(r"^RssAnon:\s*(\d+)\s*kB", st, re.M)
    m_shmem = re.search(r"^RssShmem:\s*(\d+)\s*kB", st, re.M)
    if m_anon or m_shmem:
        return ((int(m_anon.group(1)) if m_anon else 0) + (int(m_shmem.group(1)) if m_shmem else 0)) * 1024
    m_rss = re.search(r"^VmRSS:\s*(\d+)\s*kB", st, re.M)
    return int(m_rss.group(1)) * 1024 if m_rss else 0

def scan_procs(browser_pat):
    zombies = 0
    b_cnt = 0
    b_rss = 0
    pat = re.compile(browser_pat or r"chrome|chromium", re.I)
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/status", "r", errors="ignore") as f:
                st = f.read()
            m_name = re.search(r"^Name:\s*(\S+)", st, re.M)
            m_state = re.search(r"^State:\s*(\S)", st, re.M)
            if m_state and m_state.group(1) == "Z":
                zombies += 1
            if m_name and pat.search(m_name.group(1)):
                b_cnt += 1
                b_rss += proc_mem_bytes(name, st)
        except Exception:
            continue
    return zombies, b_cnt, b_rss

def count_ooms():
    rc, out, _ = run(["sudo", "-n", "journalctl", "-k", "--since", "14 days ago", "--no-pager", "-o", "short-unix"], timeout=4)
    if rc != 0:
        rc, out, _ = run(["journalctl", "-k", "--since", "14 days ago", "--no-pager", "-o", "short-unix"], timeout=4)
    o7 = 0
    o14 = 0
    cutoff7 = now - 7 * 86400
    for line in out.splitlines():
        low = line.lower()
        if "killed process" in low or "oom-kill" in low or "out of memory: killed" in low:
            o14 += 1
            try:
                ts = float(line.split()[0])
                if ts >= cutoff7:
                    o7 += 1
            except Exception:
                o7 += 1
    return o7, o14

def parse_cg_val(v):
    s = (v or "").strip()
    if not s or s == "infinity" or s == "[not set]":
        return None
    try:
        n = int(s)
        return None if n >= (1 << 62) else n
    except Exception:
        return None

def read_slices(names):
    res = []
    for sl in names or []:
        rc, out, _ = run(["systemctl", "show", sl, "-p", "MemoryCurrent", "-p", "MemoryHigh", "-p", "MemoryMax"], timeout=3)
        if rc != 0:
            continue
        kv = {}
        for line in out.splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                kv[k] = v
        res.append({
            "name": sl,
            "memoryCurrentBytes": parse_cg_val(kv.get("MemoryCurrent")),
            "memoryHighBytes": parse_cg_val(kv.get("MemoryHigh")),
            "memoryMaxBytes": parse_cg_val(kv.get("MemoryMax")),
        })
    return res

def failed_units(is_user=False):
    cmd = ["systemctl", "--user", "--failed", "--no-legend", "--plain"] if is_user else ["systemctl", "--failed", "--no-legend", "--plain"]
    rc, out, _ = run(cmd, timeout=3, extra_env=user_env() if is_user else None)
    if rc != 0:
        return []
    units = []
    for line in out.splitlines():
        parts = line.split()
        if parts and parts[0].endswith((".service", ".timer", ".socket", ".mount")):
            units.append(parts[0])
    return units

def parse_systemd_ts(raw):
    s = (raw or "").strip()
    if not s or s in ("0", "@0", "n/a"):
        return None
    if s.startswith("@"):
        try:
            ts = float(s[1:])
            return ts if ts > 0 else None
        except ValueError:
            return None
    if s.isdigit():
        n = int(s)
        return (n / 1_000_000.0) if n > 0 else None
    return None

def unit_status(name, is_user=False):
    cmd = ["systemctl"] + (["--user"] if is_user else []) + [
        "show", "--timestamp=unix", name, "-p", "ActiveState", "-p", "Result",
        "-p", "LastTriggerUSec", "-p", "ExecMainExitTimestamp", "-p", "InactiveEnterTimestamp", "-p", "Triggers",
    ]
    rc, out, _ = run(cmd, timeout=3, extra_env=user_env() if is_user else None)
    if rc != 0:
        return None
    kv = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k] = v.strip()
    props = (
        ("LastTriggerUSec", "ExecMainExitTimestamp", "InactiveEnterTimestamp")
        if name.endswith(".timer")
        else ("ExecMainExitTimestamp", "InactiveEnterTimestamp", "LastTriggerUSec")
    )
    age_h = None
    for k in props:
        ts = parse_systemd_ts(kv.get(k, ""))
        if ts is not None:
            age_h = max(0.0, (now - ts) / 3600.0)
            break
    if age_h is None:
        j_units = []
        if name.endswith(".timer"):
            trig = [u for u in kv.get("Triggers", "").split() if u.endswith(".service")]
            j_units.extend(trig if trig else [name[:-6] + ".service"])
        j_units.append(name)
        for ju in j_units:
            jcmd = ["journalctl"] + (["--user"] if is_user else []) + ["-u", ju, "-n", "1", "--no-pager", "-o", "short-unix"]
            jrc, jout, _ = run(jcmd, timeout=3, extra_env=user_env() if is_user else None)
            if (jrc != 0 or not jout.strip() or "-- No entries --" in jout) and not is_user:
                jrc, jout, _ = run(["sudo", "-n"] + jcmd, timeout=3)
            if jrc == 0 and jout.strip() and "-- No entries --" not in jout:
                last_ln = jout.strip().splitlines()[-1]
                try:
                    ts = float(last_ln.split()[0])
                    age_h = max(0.0, (now - ts) / 3600.0)
                    break
                except Exception:
                    pass
    return {"name": name, "activeState": kv.get("ActiveState", "unknown"), "result": kv.get("Result", "unknown"), "ageHours": age_h}

def parse_size_mb(raw):
    m = re.match(r"^\s*(\d+)\s*([a-zA-Z]+)?", raw or "")
    if not m:
        return None
    n = int(m.group(1))
    u = (m.group(2) or "MB").upper()
    if u in ("GB", "G"):
        return n * 1024
    if u in ("MB", "M"):
        return n
    if u in ("KB", "K"):
        return max(1, n // 1024)
    return n

def probe_pg(pg):
    sql = (
        "SELECT json_build_object("
        "'archive_mode', current_setting('archive_mode'),"
        "'wal_level', current_setting('wal_level'),"
        "'max_connections', current_setting('max_connections')::int,"
        "'shared_buffers', current_setting('shared_buffers'),"
        "'active_connections', (SELECT count(*) FROM pg_stat_activity WHERE state = 'active'),"
        "'idle_connections', (SELECT count(*) FROM pg_stat_activity WHERE state = 'idle'),"
        "'archiver_failed_count', COALESCE((SELECT failed_count FROM pg_stat_archiver LIMIT 1), 0)"
        ")::text;"
    )
    base = []
    if pg.get("sudoUser"):
        base += ["sudo", "-n", "-u", pg["sudoUser"]]
    base += ["psql", "-d", pg["dbName"], "-Atc", sql]
    if pg.get("port"):
        base += ["-p", str(pg["port"])]
    if pg.get("pgUser"):
        base += ["-U", pg["pgUser"]]
    rc, out, err = run(base, timeout=4)
    if rc != 0 or not out.strip():
        return {"ok": False, "error": (err.strip() or f"exit {rc}")[:160], "archiveMode": None, "walLevel": None,
                "maxConnections": None, "sharedBuffersMb": None, "activeConnections": None, "idleConnections": None, "archiverFailedCount": None}
    d = json.loads(out.strip().splitlines()[-1])
    return {
        "ok": True,
        "archiveMode": d.get("archive_mode"),
        "walLevel": d.get("wal_level"),
        "maxConnections": d.get("max_connections"),
        "sharedBuffersMb": parse_size_mb(d.get("shared_buffers")),
        "activeConnections": d.get("active_connections"),
        "idleConnections": d.get("idle_connections"),
        "archiverFailedCount": d.get("archiver_failed_count"),
    }

def probe_security(sec):
    out = {"ufwActive": None, "sshRateLimited": None, "sshPasswordAuth": None, "sshPermitRootLogin": None,
           "listeners": [], "lockFiles": {}, "envDistDrift": None}
    rc, uout, _ = run(["sudo", "-n", "ufw", "status"], timeout=3)
    if rc == 0:
        out["ufwActive"] = "Status: active" in uout
        has_22_limit = False
        has_22_allow = False
        for line in uout.splitlines():
            if re.search(r"\b22(?:/tcp)?\b", line):
                if "LIMIT" in line:
                    has_22_limit = True
                elif "ALLOW" in line:
                    has_22_allow = True
        out["sshRateLimited"] = True if has_22_limit else (False if has_22_allow else None)
    rc, sout, _ = run(["sudo", "-n", "sshd", "-T"], timeout=3)
    if rc == 0:
        for line in sout.splitlines():
            low = line.strip().lower()
            if low.startswith("passwordauthentication "):
                out["sshPasswordAuth"] = low.split()[1] == "yes"
            elif low.startswith("permitrootlogin "):
                out["sshPermitRootLogin"] = low.split()[1]
    rc, ssout, _ = run(["sudo", "-n", "ss", "-tlnpH"], timeout=3)
    if rc != 0:
        rc, ssout, _ = run(["ss", "-tlnpH"], timeout=3)
    if rc == 0:
        for line in ssout.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            local = parts[3]
            if local.startswith("["):
                addr, _, port_s = local.rpartition(":")
                addr = addr.strip("[]")
            else:
                addr, _, port_s = local.rpartition(":")
            if not port_s.isdigit():
                continue
            m_proc = re.search(r'users:\(\("([^"]+)"', line)
            proc = m_proc.group(1) if m_proc else ""
            out["listeners"].append({"address": addr, "port": int(port_s), "process": proc})
    for lf in sec.get("lockFiles") or []:
        out["lockFiles"][lf] = os.path.exists(lf)
    drift = sec.get("envDistDrift")
    if drift:
        ep = os.path.expanduser(drift["envPath"])
        dp = os.path.expanduser(drift["distPath"])
        if os.path.isfile(ep) and os.path.isfile(dp):
            et = open(ep, "r", errors="ignore").read()
            dt = open(dp, "r", errors="ignore").read()
            out["envDistDrift"] = (drift["envMarker"] in et) and (drift["distMarker"] not in dt)
    return out

def norm_line(line):
    s = re.sub(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?", "<ts>", line)
    s = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", "<ip>", s)
    s = re.sub(r"\b[0-9a-f]{8,}\b", "<hex>", s, flags=re.I)
    s = re.sub(r"\b\d{2,}\b", "<n>", s)
    return re.sub(r"\s+", " ", s).strip()[:180]

WARN_RE = re.compile(r"\b(err(?:or)?|warn(?:ing)?|fail(?:ed)?|401|502|503|stuck|refused|timeout|noauth|relayioerror)\b", re.I)

def collect_journal(unit, is_user=False, lines=20000, since="24 hours ago"):
    cmd = ["journalctl"] + (["--user"] if is_user else []) + ["-u", unit, "--no-pager", "-o", "cat", "-n", str(lines)]
    if since:
        cmd += ["--since", since]
    rc, out, _ = run(cmd, timeout=4, extra_env=user_env() if is_user else None)
    if (rc != 0 or not out.strip() or out.strip() == "-- No entries --") and not is_user:
        rc, out, _ = run(["sudo", "-n"] + cmd, timeout=4)
    return "" if (rc != 0 or out.strip() == "-- No entries --") else out

def probe_logs(logs_cfg):
    top_rep = []
    dead_hits = []
    stock_hits = []
    c401 = []
    sources = []
    for u in logs_cfg.get("units") or []:
        sources.append((u, collect_journal(u, False)))
    for u in logs_cfg.get("userUnits") or []:
        sources.append((u, collect_journal(u, True)))
    for c in logs_cfg.get("containers") or []:
        rc, out, err = run(["sudo", "-n", "docker", "logs", "--since", "24h", "--tail", "1500", c], timeout=4)
        if rc != 0:
            rc, out, err = run(["docker", "logs", "--since", "24h", "--tail", "1500", c], timeout=4)
        if rc == 0:
            sources.append((f"docker:{c}", out + "\n" + err))
    for src, text in sources:
        counts = Counter()
        for ln in text.splitlines():
            if WARN_RE.search(ln):
                counts[norm_line(ln)] += 1
        for sample, cnt in counts.most_common(2):
            if cnt >= 20:
                top_rep.append({"source": src, "count": cnt, "sample": sample})
    for path in logs_cfg.get("probeConfigPaths") or []:
        p = os.path.expanduser(path)
        rc, content, _ = run(["sudo", "-n", "cat", p], timeout=2)
        if rc != 0 and os.path.isfile(p):
            content = open(p, "r", errors="ignore").read()
        if re.search(r'["\']?expect["\']?\s*[:=]\s*401\b', content or ""):
            c401.append(path)
    for du in logs_cfg.get("deadUpstreamUnits") or []:
        txt = collect_journal(du, True, 800) or collect_journal(du, False, 800)
        hits = [ln for ln in txt.splitlines() if re.search(r"upstream\s*:\d+|connection refused|keeper-stuck|RelayIoError", ln, re.I)]
        if hits:
            dead_hits.append({"source": du, "count": len(hits), "sample": norm_line(hits[-1])})
    for su in logs_cfg.get("stockUnits") or []:
        lines_to_scan = []
        if su.get("stateFile"):
            sp = os.path.expanduser(su["stateFile"])
            rc, content, _ = run(["sudo", "-n", "cat", sp], timeout=2)
            if rc != 0 and os.path.isfile(sp):
                content = open(sp, "r", errors="ignore").read()
            if content:
                try:
                    parsed = json.loads(content)
                    read_obj = parsed.get("read") if isinstance(parsed, dict) else None
                    if isinstance(read_obj, dict):
                        lines_to_scan.extend(str(v) for v in read_obj.values())
                    else:
                        lines_to_scan.append(content)
                except Exception:
                    lines_to_scan.extend(content.splitlines())
        is_u = bool(su.get("userUnit"))
        txt = collect_journal(su["unit"], is_u, 600) or collect_journal(su["unit"], not is_u, 600)
        if txt:
            lines_to_scan.extend(txt.splitlines())
        for pat in su.get("failPatterns") or []:
            matched = [ln for ln in lines_to_scan if pat.lower() in ln.lower()]
            if matched:
                stock_hits.append({
                    "unit": su["unit"],
                    "label": su.get("label") or su["unit"],
                    "matchedPattern": pat,
                    "sample": matched[-1].strip()[:180],
                })
                break
    return {"topRepeatedLines24h": top_rep, "intentional401Configs": c401, "deadUpstreamHits": dead_hits, "stockHits": stock_hits}

ram_total, ram_avail, swap_pct = parse_meminfo()
zombies, b_cnt, b_rss = scan_procs(cfg.get("browserProcPattern"))
oom7, oom14 = count_ooms()
rel_counts = {}
for rd in cfg.get("releaseDirs") or []:
    p = os.path.expanduser(rd["path"])
    try:
        if os.path.isdir(p):
            rel_counts[rd["path"]] = sum(1 for x in os.listdir(p) if os.path.isdir(os.path.join(p, x)))
            continue
    except PermissionError:
        pass
    rc, fout, _ = run(["sudo", "-n", "find", p, "-mindepth", "1", "-maxdepth", "1", "-type", "d"], timeout=3)
    if rc == 0:
        rel_counts[rd["path"]] = len([ln for ln in fout.splitlines() if ln.strip()])

exited_c = None
if cfg.get("checkDocker"):
    rc, dout, _ = run(["sudo", "-n", "docker", "ps", "-a", "--filter", "status=exited", "--format", "{{.Names}}"], timeout=4)
    if rc != 0:
        rc, dout, _ = run(["docker", "ps", "-a", "--filter", "status=exited", "--format", "{{.Names}}"], timeout=4)
    if rc == 0:
        exited_c = len([x for x in dout.splitlines() if x.strip()])

caddy_baks = None
if cfg.get("caddyDir"):
    cd = cfg["caddyDir"]
    try:
        if os.path.isdir(cd):
            caddy_baks = sum(1 for x in os.listdir(cd) if x.startswith("Caddyfile.bak"))
    except PermissionError:
        pass
    if caddy_baks is None:
        rc, fout, _ = run(["sudo", "-n", "find", cd, "-mindepth", "1", "-maxdepth", "1", "-name", "Caddyfile.bak*"], timeout=3)
        if rc == 0:
            caddy_baks = len([ln for ln in fout.splitlines() if ln.strip()])

timers_out = []
for t in cfg.get("timers") or []:
    st = unit_status(t["name"], bool(t.get("userUnit")))
    if st:
        timers_out.append(st)

backups_out = None
if cfg.get("backups"):
    b = cfg["backups"]
    is_u = bool(b.get("userUnits"))
    bu = unit_status(b["backupUnit"], is_u) if b.get("backupUnit") else None
    du = unit_status(b["doctorUnit"], is_u) if b.get("doctorUnit") else None
    ru = unit_status(b["restoreDrillUnit"], is_u) if b.get("restoreDrillUnit") else None
    dm = "unknown"
    for dmu in b.get("deadmanLogUnits") or []:
        txt = collect_journal(dmu, is_u, 120, None)
        if re.search(r"deadman.{0,12}not configured", txt, re.I):
            dm = "not_configured"
            break
        if re.search(r"deadman.{0,12}(ok|sent|ping|200)", txt, re.I):
            dm = "configured"
    backups_out = {
        "backupAgeHours": bu["ageHours"] if bu else None,
        "backupResult": bu["result"] if bu else None,
        "doctorResult": du["result"] if du else None,
        "restoreDrillAgeDays": (ru["ageHours"] / 24.0) if (ru and ru["ageHours"] is not None) else None,
        "restoreDrillResult": ru["result"] if ru else None,
        "deadmanStatus": dm,
    }

result = {
    "name": cfg["name"],
    "reachable": True,
    "hostRamBytes": ram_total,
    "ramAvailableBytes": ram_avail,
    "diskUsedPct": disk_used_pct(),
    "swapUsedPct": swap_pct,
    "zombieCount": zombies,
    "oomKills7d": oom7,
    "oomKills14d": oom14,
    "idleBrowserProcCount": b_cnt,
    "idleBrowserRssBytes": b_rss,
    "slices": read_slices(cfg.get("cgroupSlices")),
    "failedSystemUnits": failed_units(False),
    "failedUserUnits": failed_units(True) if cfg.get("checkUserUnits") else [],
    "timers": timers_out,
    "releaseDirCounts": rel_counts,
    "exitedContainers": exited_c,
    "staleCaddyBackupCount": caddy_baks,
}
if cfg.get("pg"):
    result["pg"] = probe_pg(cfg["pg"])
if backups_out is not None:
    result["backups"] = backups_out
if cfg.get("security"):
    result["security"] = probe_security(cfg["security"])
if cfg.get("logs"):
    result["logs"] = probe_logs(cfg["logs"])

print(json.dumps(result))
`;

function unreachableSnapshot(name: string, elapsedMs: number, error: string): HostProbeSnapshot {
  return {
    name,
    reachable: false,
    error: redactAuditText(error),
    elapsedMs,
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
  };
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function optNumOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function strList(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function parseRemoteSnapshot(name: string, raw: unknown, elapsedMs: number): HostProbeSnapshot {
  if (!isRecord(raw) || raw['reachable'] !== true) {
    return unreachableSnapshot(name, elapsedMs, 'malformed remote probe payload');
  }
  const slicesRaw = Array.isArray(raw['slices']) ? raw['slices'] : [];
  const slices = slicesRaw.filter(isRecord).map((s) => ({
    name: typeof s['name'] === 'string' ? s['name'] : 'unknown',
    memoryCurrentBytes: optNumOrNull(s['memoryCurrentBytes']),
    memoryHighBytes: optNumOrNull(s['memoryHighBytes']),
    memoryMaxBytes: optNumOrNull(s['memoryMaxBytes']),
  }));
  const timersRaw = Array.isArray(raw['timers']) ? raw['timers'] : [];
  const timers = timersRaw.filter(isRecord).map((t) => ({
    name: typeof t['name'] === 'string' ? t['name'] : 'unknown',
    activeState: typeof t['activeState'] === 'string' ? t['activeState'] : 'unknown',
    result: typeof t['result'] === 'string' ? t['result'] : 'unknown',
    ageHours: optNumOrNull(t['ageHours']),
  }));
  const relCounts: Record<string, number> = {};
  if (isRecord(raw['releaseDirCounts'])) {
    for (const [k, v] of Object.entries(raw['releaseDirCounts'])) {
      if (typeof v === 'number' && Number.isFinite(v)) relCounts[k] = v;
    }
  }
  const pgRaw = isRecord(raw['pg']) ? raw['pg'] : undefined;
  const bRaw = isRecord(raw['backups']) ? raw['backups'] : undefined;
  const sRaw = isRecord(raw['security']) ? raw['security'] : undefined;
  const lRaw = isRecord(raw['logs']) ? raw['logs'] : undefined;

  const lockFiles: Record<string, boolean> = {};
  if (sRaw && isRecord(sRaw['lockFiles'])) {
    for (const [k, v] of Object.entries(sRaw['lockFiles'])) {
      if (typeof v === 'boolean') lockFiles[k] = v;
    }
  }

  const snap: HostProbeSnapshot = {
    name,
    reachable: true,
    elapsedMs,
    hostRamBytes: numOr(raw['hostRamBytes'], 0),
    ramAvailableBytes: numOr(raw['ramAvailableBytes'], 0),
    diskUsedPct: numOr(raw['diskUsedPct'], 0),
    swapUsedPct: numOr(raw['swapUsedPct'], 0),
    zombieCount: numOr(raw['zombieCount'], 0),
    oomKills7d: numOr(raw['oomKills7d'], 0),
    oomKills14d: numOr(raw['oomKills14d'], 0),
    idleBrowserProcCount: numOr(raw['idleBrowserProcCount'], 0),
    idleBrowserRssBytes: numOr(raw['idleBrowserRssBytes'], 0),
    slices,
    failedSystemUnits: strList(raw['failedSystemUnits']),
    failedUserUnits: strList(raw['failedUserUnits']),
    timers,
    releaseDirCounts: relCounts,
    exitedContainers: optNumOrNull(raw['exitedContainers']),
    staleCaddyBackupCount: optNumOrNull(raw['staleCaddyBackupCount']),
    pg: pgRaw
      ? {
          ok: pgRaw['ok'] === true,
          error: typeof pgRaw['error'] === 'string' ? pgRaw['error'] : undefined,
          archiveMode: strOrNull(pgRaw['archiveMode']),
          walLevel: strOrNull(pgRaw['walLevel']),
          maxConnections: optNumOrNull(pgRaw['maxConnections']),
          sharedBuffersMb: optNumOrNull(pgRaw['sharedBuffersMb']),
          activeConnections: optNumOrNull(pgRaw['activeConnections']),
          idleConnections: optNumOrNull(pgRaw['idleConnections']),
          archiverFailedCount: optNumOrNull(pgRaw['archiverFailedCount']),
        }
      : undefined,
    backups: bRaw
      ? {
          backupAgeHours: optNumOrNull(bRaw['backupAgeHours']),
          backupResult: strOrNull(bRaw['backupResult']),
          doctorResult: strOrNull(bRaw['doctorResult']),
          restoreDrillAgeDays: optNumOrNull(bRaw['restoreDrillAgeDays']),
          restoreDrillResult: strOrNull(bRaw['restoreDrillResult']),
          deadmanStatus: bRaw['deadmanStatus'] === 'configured' || bRaw['deadmanStatus'] === 'not_configured'
            ? bRaw['deadmanStatus']
            : 'unknown',
        }
      : undefined,
    security: sRaw
      ? {
          ufwActive: typeof sRaw['ufwActive'] === 'boolean' ? sRaw['ufwActive'] : null,
          sshRateLimited: typeof sRaw['sshRateLimited'] === 'boolean' ? sRaw['sshRateLimited'] : null,
          sshPasswordAuth: typeof sRaw['sshPasswordAuth'] === 'boolean' ? sRaw['sshPasswordAuth'] : null,
          sshPermitRootLogin: strOrNull(sRaw['sshPermitRootLogin']),
          listeners: (Array.isArray(sRaw['listeners']) ? sRaw['listeners'] : []).filter(isRecord).map((l) => ({
            address: typeof l['address'] === 'string' ? l['address'] : '',
            port: numOr(l['port'], 0),
            process: typeof l['process'] === 'string' ? l['process'] : '',
          })),
          lockFiles,
          envDistDrift: typeof sRaw['envDistDrift'] === 'boolean' ? sRaw['envDistDrift'] : null,
        }
      : undefined,
    logs: lRaw
      ? {
          topRepeatedLines24h: (Array.isArray(lRaw['topRepeatedLines24h']) ? lRaw['topRepeatedLines24h'] : [])
            .filter(isRecord)
            .map((e) => ({
              source: typeof e['source'] === 'string' ? e['source'] : '',
              count: numOr(e['count'], 0),
              sample: typeof e['sample'] === 'string' ? e['sample'] : '',
            })),
          intentional401Configs: strList(lRaw['intentional401Configs']),
          deadUpstreamHits: (Array.isArray(lRaw['deadUpstreamHits']) ? lRaw['deadUpstreamHits'] : [])
            .filter(isRecord)
            .map((e) => ({
              source: typeof e['source'] === 'string' ? e['source'] : '',
              count: numOr(e['count'], 0),
              sample: typeof e['sample'] === 'string' ? e['sample'] : '',
            })),
          stockHits: (Array.isArray(lRaw['stockHits']) ? lRaw['stockHits'] : [])
            .filter(isRecord)
            .map((h) => ({
              unit: typeof h['unit'] === 'string' ? h['unit'] : '',
              label: typeof h['label'] === 'string' ? h['label'] : '',
              matchedPattern: typeof h['matchedPattern'] === 'string' ? h['matchedPattern'] : '',
              sample: typeof h['sample'] === 'string' ? h['sample'] : '',
            })),
        }
      : undefined,
  };
  return redactHostSnapshot(snap);
}

export async function probeLiveHost(spec: HostTargetSpec, opts: ProbeRuntimeOptions = {}): Promise<HostProbeSnapshot> {
  const started = performance.now();
  const timeoutMs = opts.sshTimeoutMs ?? 12_000;
  let target: string;
  try {
    target = resolveSshTarget(spec.sshTarget, opts.env);
  } catch (err) {
    return unreachableSnapshot(spec.name, Math.round(performance.now() - started), err instanceof Error ? err.message : String(err));
  }
  const cfgB64 = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64');
  try {
    const child = execFileAsync(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-o', 'StrictHostKeyChecking=accept-new',
        target,
        'python3', '-', cfgB64,
      ],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
    );
    child.child.stdin?.end(REMOTE_HOST_COLLECTOR_PY);
    const { stdout } = await child;
    const elapsedMs = Math.round(performance.now() - started);
    const parsed = parseJson(stdout.trim());
    return parseRemoteSnapshot(spec.name, parsed, elapsedMs);
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - started);
    const stderr = isRecord(err) && typeof err['stderr'] === 'string' && err['stderr'].trim()
      ? err['stderr'].trim()
      : err instanceof Error ? err.message : String(err);
    return unreachableSnapshot(spec.name, elapsedMs, stderr);
  }
}

async function probeDohDns(hostname: string, timeoutMs: number): Promise<{ readonly ok: boolean; readonly count: number; readonly error?: string }> {
  try {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`;
    const res = await fetch(url, {
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, count: 0, error: `DoH HTTP ${res.status}` };
    const body = parseJson(await res.text());
    if (!isRecord(body)) return { ok: false, count: 0, error: 'invalid DoH payload' };
    const status = body['Status'];
    const answers = Array.isArray(body['Answer']) ? body['Answer'] : [];
    if (status !== 0 || answers.length === 0) {
      return { ok: false, count: 0, error: `DNS status=${String(status)} answers=${answers.length}` };
    }
    return { ok: true, count: answers.length };
  } catch (err) {
    return { ok: false, count: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

function probeTlsCert(
  hostname: string,
  timeoutMs: number,
  nowMs: number,
): Promise<{ readonly ok: boolean; readonly days: number | null; readonly issuer: string | null; readonly error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: { readonly ok: boolean; readonly days: number | null; readonly issuer: string | null; readonly error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const sock = tlsConnect({ host: hostname, port: 443, servername: hostname, rejectUnauthorized: true });
    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      finish({ ok: false, days: null, issuer: null, error: 'TLS handshake timeout' });
    });
    sock.on('secureConnect', () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      if (!cert || !cert.valid_to) {
        finish({ ok: false, days: null, issuer: null, error: 'no peer certificate' });
        return;
      }
      const expiresMs = Date.parse(cert.valid_to);
      const days = Number.isFinite(expiresMs) ? Math.floor((expiresMs - nowMs) / 86_400_000) : null;
      const rawIssuer = cert.issuer?.CN ?? cert.issuer?.O ?? null;
      const issuer = Array.isArray(rawIssuer) ? (rawIssuer[0] ?? null) : rawIssuer;
      finish({ ok: days !== null, days, issuer });
    });
    sock.on('error', (err) => {
      sock.destroy();
      finish({ ok: false, days: null, issuer: null, error: err.message });
    });
  });
}

export async function probeEdgeTarget(spec: EdgeTargetSpec, nowMs: number, timeoutMs = 6000): Promise<EdgeProbeSnapshot> {
  const path = spec.path ?? '/';
  const [dns, tls] = await Promise.all([
    probeDohDns(spec.hostname, timeoutMs),
    probeTlsCert(spec.hostname, timeoutMs, nowMs),
  ]);

  let httpStatus: number | null = null;
  let latencyMs: number | null = null;
  let location: string | null = null;
  let httpError: string | undefined;
  const headers: Record<string, string> = {};

  if (!spec.tlsOnly) {
    const started = performance.now();
    try {
      const res = await fetch(`https://${spec.hostname}${path}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      latencyMs = Math.round(performance.now() - started);
      httpStatus = res.status;
      location = res.headers.get('location');
      for (const h of [
        'strict-transport-security',
        'x-content-type-options',
        'referrer-policy',
        'content-security-policy',
        'x-frame-options',
        'cache-control',
        'cf-cache-status',
      ]) {
        const v = res.headers.get(h);
        if (v !== null) headers[h] = v;
      }
      // Drain/cancel body to avoid lingering sockets.
      await res.body?.cancel();
    } catch (err) {
      latencyMs = Math.round(performance.now() - started);
      httpError = err instanceof Error ? err.message : String(err);
    }
  }

  return redactEdgeSnapshot({
    hostname: spec.hostname,
    path,
    dnsResolved: dns.ok,
    dnsRecordCount: dns.count,
    dnsError: dns.error,
    tlsOk: tls.ok,
    certDaysRemaining: tls.days,
    certIssuer: tls.issuer,
    tlsError: tls.error,
    httpStatus,
    latencyMs,
    location,
    headers,
    httpError,
  });
}

export async function collectLiveSnapshots(
  hosts: readonly HostTargetSpec[],
  edge: readonly EdgeTargetSpec[],
  nowMs: number,
  opts: ProbeRuntimeOptions = {},
): Promise<{ readonly hosts: readonly HostProbeSnapshot[]; readonly edge: readonly EdgeProbeSnapshot[] }> {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 6, 12));
  const [hostSnaps, edgeSnaps] = await Promise.all([
    mapBounded(hosts, concurrency, (h) => probeLiveHost(h, opts)),
    mapBounded(edge, concurrency, (e) => probeEdgeTarget(e, nowMs, opts.edgeTimeoutMs ?? 6000)),
  ]);
  return { hosts: hostSnaps, edge: edgeSnaps };
}
