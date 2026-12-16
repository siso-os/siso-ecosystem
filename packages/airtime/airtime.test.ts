import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMonotonicMs } from '../contract/index.ts';
import {
  DEFAULT_BREAKER_CONFIG,
  DEFAULT_QUOTA_THRESHOLDS,
  GITHUB_WIFI_CATALOG,
  LAPTOP_UPLOAD_PRESET,
  assessApiQuota,
  buildLinuxShaperPlan,
  buildMacShaperPlan,
  buildMirrorClonePlan,
  checkAdmission,
  classifyGuardError,
  completeGitFetch,
  computeDoubleHopLanCapKbps,
  createBreakerState,
  createCoalesceState,
  createGovernorState,
  createGuardState,
  defaultLaptopShaperSpec,
  defaultMiniShaperSpec,
  evaluateFleetHealth,
  evaluateGuardPreflight,
  evaluateInfraAudit,
  filterCatalog,
  fingerprintManifest,
  gradeBufferbloat,
  isBotBlockFingerprint,
  judgeIncident,
  kbps,
  micros,
  normalizeRemoteUrl,
  parseKbps,
  parseMicros,
  parseNetlogLine,
  parseRttMs,
  planDeltaTransfer,
  planDiskFloorBackoff,
  planGitFetch,
  recordBreakerEvent,
  recordGuardResult,
  rttMs,
  stepGovernor,
  summarizeLatencies,
  type ManifestEntry,
  type MonotonicMs,
} from './index.ts';
import { runAirCli } from '../../bin/siso-air.ts';

function ms(n: number): MonotonicMs {
  const parsed = parseMonotonicMs(n);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

test('airtime parsers accept valid bounds and reject invalid inputs', () => {
  assert.equal(parseKbps(20_000).ok, true);
  assert.equal(parseKbps(-1).ok, false);
  assert.equal(parseKbps(Number.NaN).ok, false);
  assert.equal(parseMicros(15_000).ok, true);
  assert.equal(parseMicros(-5).ok, false);
  assert.equal(parseRttMs(18.5).ok, true);
  assert.equal(parseRttMs(999_999).ok, false);
});

test('governor separates air congestion from line congestion and backs off cleanly', () => {
  let state = createGovernorState(LAPTOP_UPLOAD_PRESET);
  // Seed baseline: 3ms gateway, 18ms internet.
  const seed = stepGovernor(
    state,
    { now: ms(1_000), gatewayRttUs: micros(3_000), internetRttUs: micros(18_000), achievedKbps: kbps(10_000) },
    LAPTOP_UPLOAD_PRESET,
  );
  state = seed.state;
  assert.equal(seed.congestion, 'idle');
  assert.equal(seed.rateKbps, LAPTOP_UPLOAD_PRESET.baseKbps);

  // Inject 3 gateway air spikes (+80ms on gateway AND internet -> air, not line).
  let last = seed;
  for (let i = 1; i <= 3; i += 1) {
    last = stepGovernor(
      state,
      {
        now: ms(1_000 + i * 400),
        gatewayRttUs: micros(83_000),
        internetRttUs: micros(98_000),
        achievedKbps: kbps(11_000),
      },
      LAPTOP_UPLOAD_PRESET,
    );
    state = last.state;
  }
  assert.equal(last.congestion, 'air');
  assert.ok(last.rateKbps < LAPTOP_UPLOAD_PRESET.baseKbps, `expected backoff below base, got ${String(last.rateKbps)}`);
  assert.ok(last.rateKbps >= LAPTOP_UPLOAD_PRESET.minKbps);
});

test('governor ramps up under clean high load and computes double-hop Wi-Fi LAN cap', () => {
  let state = createGovernorState(LAPTOP_UPLOAD_PRESET);
  state = stepGovernor(
    state,
    { now: ms(0), gatewayRttUs: micros(3_000), internetRttUs: micros(18_000), achievedKbps: kbps(12_000) },
    LAPTOP_UPLOAD_PRESET,
  ).state;
  const ramped = stepGovernor(
    state,
    { now: ms(1_000), gatewayRttUs: micros(3_100), internetRttUs: micros(18_200), achievedKbps: kbps(34_000) },
    LAPTOP_UPLOAD_PRESET,
  );
  assert.equal(ramped.reason, 'ramp_up_high_load');
  assert.ok(ramped.rateKbps > LAPTOP_UPLOAD_PRESET.baseKbps);

  const lanCap = computeDoubleHopLanCapKbps({
    senderGoodputKbps: kbps(450_000),
    receiverGoodputKbps: kbps(260_000),
    maxAirtimeShare: 0.3,
  });
  assert.ok(lanCap >= 45_000 && lanCap <= 55_000, `expected ~49Mbps double-hop cap, got ${String(lanCap)} kbps`);
});

test('breaker immediately trips on YouTube bot-block fingerprint (lane.py regression)', () => {
  assert.equal(isBotBlockFingerprint('Sign in to confirm you’re not a bot'), true);
  const s0 = createBreakerState();
  const s1 = recordBreakerEvent(
    s0,
    {
      now: ms(10_000),
      ok: false,
      bytes: 250_000,
      errorFingerprint: "ERROR: [youtube] vJ7D8olYFjc: Sign in to confirm you're not a bot.",
    },
    DEFAULT_BREAKER_CONFIG,
  );
  const decision = checkAdmission(s1, ms(11_500));
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'bot_block_fingerprint');
  assert.ok(decision.retryAfterMs > 800_000);

  // After cooldown elapses, transitions to half_open probe and closes on success.
  const probe = checkAdmission(s1, ms(10_000 + DEFAULT_BREAKER_CONFIG.baseCooldownMs + 1));
  assert.equal(probe.allowed, true);
  assert.equal(probe.phase, 'half_open');
  const recovered = recordBreakerEvent(
    { ...s1, phase: 'half_open' },
    { now: ms(10_000 + DEFAULT_BREAKER_CONFIG.baseCooldownMs + 5), ok: true, bytes: 1024 },
  );
  assert.equal(recovered.phase, 'closed');
  assert.equal(recovered.strikes, 0);
});

test('breaker detects regular-cadence clone/retry storms via gap CV', () => {
  let state = createBreakerState();
  // Simulate 8 regular 120s clones (like openai/plugins.git clone storm, 15MB each).
  for (let i = 0; i < 8; i += 1) {
    state = recordBreakerEvent(
      state,
      {
        now: ms(i * 120_000),
        ok: true,
        bytes: 15 * 1024 * 1024,
      },
      { ...DEFAULT_BREAKER_CONFIG, windowMs: 1_200_000 },
    );
  }
  const decision = checkAdmission(state, ms(8 * 120_000));
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'regular_cadence_loop');
});

test('delta-gate skips 100% of unchanged 1.08GB Đông A backups and computes 1000x delta reduction', () => {
  const baseEntries: readonly ManifestEntry[] = [
    { path: 'claude-seat-b/projects/a.jsonl', sizeBytes: 1_084_000_000, mtimeMs: 1_000, sha256: 'aaa111' },
    { path: 'codex-seat-b/sessions/b.jsonl', sizeBytes: 1_000_000, mtimeMs: 1_000, sha256: 'bbb222' },
  ];
  const same = planDeltaTransfer(baseEntries, baseEntries.toReversed(), {
    governorRateKbps: kbps(16_000),
    congestion: 'idle',
    doubleHopWifi: false,
    lanCapKbps: kbps(50_000),
  });
  assert.equal(same.shouldTransfer, false);
  assert.equal(same.skipReason, 'unchanged');
  assert.equal(same.deltaBytes, 0);
  assert.equal(same.bytesSaved, 1_085_000_000);
  assert.equal(fingerprintManifest(baseEntries), fingerprintManifest(baseEntries.toReversed()));

  const updatedEntries: readonly ManifestEntry[] = [
    baseEntries[0] as ManifestEntry,
    { path: 'codex-seat-b/sessions/b.jsonl', sizeBytes: 1_050_000, mtimeMs: 2_000, sha256: 'bbb333' },
  ];
  const delta = planDeltaTransfer(baseEntries, updatedEntries, {
    governorRateKbps: kbps(16_000),
    congestion: 'idle',
    doubleHopWifi: false,
    lanCapKbps: kbps(50_000),
  });
  assert.equal(delta.shouldTransfer, true);
  assert.equal(delta.deltaBytes, 1_050_000);
  assert.ok(delta.reductionRatio > 1_000, `expected >1000x reduction, got ${String(delta.reductionRatio)}`);

  const deferred = planDeltaTransfer(baseEntries, updatedEntries, {
    governorRateKbps: kbps(16_000),
    congestion: 'air',
    doubleHopWifi: true,
    lanCapKbps: kbps(50_000),
  });
  assert.equal(deferred.shouldTransfer, false);
  assert.equal(deferred.skipReason, 'air_congested_defer');
});

test('git-coalesce deduplicates in-flight and fresh fetches and emits grokmirror clone args', () => {
  assert.equal(normalizeRemoteUrl('git@github.com:openai/plugins.git'), 'https://github.com/openai/plugins');
  let state = createCoalesceState();
  const d1 = planGitFetch(state, 'https://github.com/openai/plugins.git', 'main', ms(1_000), 120_000);
  assert.equal(d1.action, 'fetch_now');
  state = d1.state;

  const d2 = planGitFetch(state, 'git@github.com:openai/plugins.git', 'main', ms(5_000), 120_000);
  assert.equal(d2.action, 'join_inflight');

  state = completeGitFetch(state, d1.key, ms(6_000), true);
  const d3 = planGitFetch(state, 'https://github.com/openai/plugins', 'main', ms(30_000), 120_000);
  assert.equal(d3.action, 'skip_fresh');

  const d4 = planGitFetch(state, 'https://github.com/openai/plugins', 'main', ms(130_000), 120_000);
  assert.equal(d4.action, 'fetch_now');

  const plan = buildMirrorClonePlan('https://github.com/sisodias/siso.git', '/var/cache/git/siso.git', '/tmp/wt', 'main');
  assert.ok(plan.cloneArgs.includes('--filter=blob:none'));
  assert.ok(plan.cloneArgs.includes('--reference-if-able'));
  assert.ok(plan.mirrorFetchArgs.includes('fetch.negotiationAlgorithm=skipping'));
});

test('grade and netlog parser accurately score bufferbloat and classify Dec 13 OURS incident', () => {
  const s = summarizeLatencies([19, 22, 18, 250, 20, 21]);
  assert.equal(s.minMs, 18);
  assert.equal(s.maxMs, 250);
  assert.equal(gradeBufferbloat(rttMs(18), rttMs(21)).grade, 'A+');
  assert.equal(gradeBufferbloat(rttMs(18), rttMs(40)).grade, 'A');
  assert.equal(gradeBufferbloat(rttMs(18), rttMs(450)).grade, 'F');

  const laptop = parseNetlogLine(
    '2026-12-13T07:29:05Z gw 0 3.0 261.0 net 0 18.0 289.0 link -60dBm 720.5Mbps dn 0.4 up 2.2 hubup 449000',
  );
  const mini = parseNetlogLine(
    '2026-12-13T07:29:05Z gw 0 2.5 5.0 net 0 22.0 300.0 link 0dBm 432.0Mbps if en1 dn 11.4 up 1.8 inet 11.2/1.8 tcp 351 cap 4.000/ top node:3.5,node:1.5,',
  );
  assert.ok(laptop !== null && mini !== null);
  const judgment = judgeIncident(laptop, mini);
  assert.equal(judgment.verdict, 'OURS');
  assert.equal(judgment.congestion, 'air');
});

test('governor activates House-Active Auto-Yield (Dad Mode) when Wi-Fi spikes while this host is quiet', () => {
  let state = createGovernorState(LAPTOP_UPLOAD_PRESET);
  state = stepGovernor(
    state,
    { now: ms(0), gatewayRttUs: micros(3_000), internetRttUs: micros(18_000), achievedKbps: kbps(200) },
    LAPTOP_UPLOAD_PRESET,
  ).state;

  let res = stepGovernor(
    state,
    { now: ms(400), gatewayRttUs: micros(35_000), internetRttUs: micros(52_000), achievedKbps: kbps(200) },
    LAPTOP_UPLOAD_PRESET,
  );
  state = res.state;
  res = stepGovernor(
    state,
    { now: ms(800), gatewayRttUs: micros(38_000), internetRttUs: micros(56_000), achievedKbps: kbps(200) },
    LAPTOP_UPLOAD_PRESET,
  );
  state = res.state;
  res = stepGovernor(
    state,
    { now: ms(1_200), gatewayRttUs: micros(42_000), internetRttUs: micros(60_000), achievedKbps: kbps(200) },
    LAPTOP_UPLOAD_PRESET,
  );
  assert.equal(res.congestion, 'air');
  assert.equal(res.yieldToHouse, true);
  assert.equal(res.reason, 'yield_to_house_air');
  assert.ok(res.rateKbps < LAPTOP_UPLOAD_PRESET.baseKbps * 0.6);
});

test('watchdog flags bot-block loops, high failure counts, and Dad Mode bulk traffic', () => {
  const clean = evaluateFleetHealth([{ name: 't3', pid: 100, host: 'laptop', sustainedMbps: 0.4, failuresLastHour: 0 }], 'idle', false);
  assert.equal(clean.status, 'ok');
  assert.equal(clean.findings.length, 0);

  const report = evaluateFleetHealth(
    [
      {
        name: 'lane.py',
        pid: 65170,
        host: 'mini',
        sustainedMbps: 4.5,
        failuresLastHour: 12,
        sampleError: "ERROR: [youtube] Sign in to confirm you're not a bot",
      },
      { name: 'local_metadata.py', pid: 8821, host: 'mini', sustainedMbps: 0.5, failuresLastHour: 90 },
      { name: 'restic', pid: 4001, host: 'laptop', sustainedMbps: 3.1, failuresLastHour: 0 },
    ],
    'air',
    true,
  );
  assert.equal(report.status, 'critical');
  assert.equal(report.findings.length, 3);
  assert.equal(report.findings[0]?.action, 'trip_breaker');
  assert.equal(report.findings[1]?.action, 'trip_breaker');
  assert.equal(report.findings[2]?.action, 'defer_bulk');
});

test('shaper plans fix CAKE ingress/diffserv4/ack-filter, level-5 bulk cgroup, and macOS split pipes', () => {
  const linuxPlan = buildLinuxShaperPlan(defaultLaptopShaperSpec('wlan0', true));
  const joinedLinux = linuxPlan.commands.join('\n');
  assert.match(joinedLinux, /diffserv4/);
  assert.match(joinedLinux, /ack-filter/);
  assert.match(joinedLinux, /wash ingress/);
  assert.match(joinedLinux, /docsis/);
  assert.match(joinedLinux, /protocol ipv6/);
  assert.ok(linuxPlan.nftablesSnippet?.includes('socket cgroupv2 level 5'));
  assert.ok(linuxPlan.nftablesSnippet?.includes('ip dscp set cs1'));
  assert.ok(linuxPlan.nftablesSnippet?.includes('ip dscp set cs4'));

  const macPlan = buildMacShaperPlan(defaultMiniShaperSpec('en1', 'wifi'));
  const joinedMac = macPlan.commands.join('\n');
  assert.match(joinedMac, /dnctl pipe 11 config bw 2000Kbit\/s queue 16/);
  assert.match(joinedMac, /ifconfig awdl0 down/);
  assert.ok(macPlan.pfRules?.includes('pipe 11'));
  assert.ok(macPlan.pfRules?.includes('pipe 21'));
});

test('governor backs off immediately on a single severe router spike during heavy self-upload (04:33Z regression)', () => {
  let state = createGovernorState(LAPTOP_UPLOAD_PRESET);
  state = stepGovernor(
    state,
    { now: ms(0), gatewayRttUs: micros(3_000), internetRttUs: micros(18_000), achievedKbps: kbps(30_000) },
    LAPTOP_UPLOAD_PRESET,
  ).state;

  // Single 110ms router spike while laptop is heavily uploading at 34 Mbit/s (>= 50% of 36 Mbit/s base).
  const spike = stepGovernor(
    state,
    { now: ms(500), gatewayRttUs: micros(110_000), internetRttUs: micros(128_000), achievedKbps: kbps(34_000) },
    LAPTOP_UPLOAD_PRESET,
  );
  assert.equal(spike.congestion, 'air');
  assert.equal(spike.reason, 'fast_backoff_air');
  assert.ok(spike.rateKbps < LAPTOP_UPLOAD_PRESET.baseKbps, `expected immediate 1-tick backoff, got ${String(spike.rateKbps)}`);
});

test('quota governor projects GitHub API burn rate and plans exponential disk-full CI backoff', () => {
  const ok = assessApiQuota(
    { resource: 'core', limit: 5_000, used: 400, remaining: 4_600, resetEpochSec: 3_600 },
    1_800,
    DEFAULT_QUOTA_THRESHOLDS,
  );
  assert.equal(ok.health, 'ok');
  assert.equal(ok.policy, 'allow_all');
  assert.equal(ok.burnPerHour, 800);

  // 3,800 used in first 30 min -> ~7,600/hr burn will exhaust remaining 1,200 in 9.5 min (< 30m to reset) -> critical!
  const burning = assessApiQuota(
    { resource: 'core', limit: 5_000, used: 3_800, remaining: 1_200, resetEpochSec: 3_600 },
    1_800,
    DEFAULT_QUOTA_THRESHOLDS,
  );
  assert.equal(burning.health, 'critical');
  assert.equal(burning.policy, 'pause_background');
  assert.ok(burning.minutesToExhaust !== null && burning.minutesToExhaust < 15);

  const gib = 1024 * 1024 * 1024;
  assert.equal(planDiskFloorBackoff(50 * gib, 40 * gib, 0).blocked, false);
  const b0 = planDiskFloorBackoff(23 * gib, 40 * gib, 0);
  const b2 = planDiskFloorBackoff(23 * gib, 40 * gib, 2);
  const b9 = planDiskFloorBackoff(23 * gib, 40 * gib, 9);
  assert.equal(b0.blocked, true);
  assert.equal(b0.backoffSeconds, 60);
  assert.equal(b2.backoffSeconds, 240);
  assert.equal(b9.backoffSeconds, 600);
});

test('guard classifies permanent failures, backs off immediately, and enforces disk/quota/airtime gates', () => {
  assert.equal(classifyGuardError(127, 'No such file or directory'), 'enoent');
  assert.equal(classifyGuardError(1, 'Error: EPERM: operation not permitted'), 'eperm');
  assert.equal(classifyGuardError(1, 'ENOSPC: no space left on device'), 'disk_full');
  assert.equal(classifyGuardError(1, 'WARN WebSocket failed: unexpected status code: 404'), 'http_404');
  assert.equal(classifyGuardError(1, 'Sign in to confirm you are not a bot'), 'rate_limit_or_bot');
  assert.equal(classifyGuardError(1, 'temporary ECONNRESET'), 'transient');

  let st = createGuardState('dispo-outreach');
  st = recordGuardResult(st, 1, 'Error: EPERM contacts.csv', 40, 1_000);
  assert.equal(st.lastErrorClass, 'eperm');
  assert.equal(st.backoffUntilEpochSec, 1_060);
  const blocked = evaluateGuardPreflight(st, { nowEpochSec: 1_010 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.kind, 'skip_backoff');

  // Disk-floor, GitHub-quota, and Dad-Mode airtime gates block cleanly before spawning.
  const fresh = createGuardState('sync-job');
  assert.equal(evaluateGuardPreflight(fresh, { nowEpochSec: 2_000, minDiskGib: 40, freeDiskGib: 16.2 }).kind, 'skip_disk_floor');
  assert.equal(evaluateGuardPreflight(fresh, { nowEpochSec: 2_000, minGhQuota: 500, ghRemaining: 120 }).kind, 'skip_gh_quota');
  assert.equal(
    evaluateGuardPreflight(fresh, { nowEpochSec: 2_000, yieldOnAir: true, congestion: 'air', yieldToHouse: true }).kind,
    'skip_air_congestion',
  );
  assert.equal(evaluateGuardPreflight(fresh, { nowEpochSec: 2_000, minDiskGib: 20, freeDiskGib: 56 }).allowed, true);
});

test('infra audit scores clean hosts at 100 (A+) and ranks zombie/hog/disk/quota waste on degraded hosts', () => {
  const clean = evaluateInfraAudit({
    host: 'clean-box',
    os: 'linux',
    freeDiskGib: 120,
    diskFloorGib: 40,
    totalProcesses: 180,
    failedServices: [],
    orphanLeaks: [],
    runawayLogs: [],
    resourceHogs: [],
    githubRestBurnPerHour: 120,
    githubRestLimit: 5_000,
    wifiGrade: 'A+',
    shaperIssues: [],
  });
  assert.equal(clean.score, 100);
  assert.equal(clean.grade, 'A+');
  assert.equal(clean.findings.length, 0);

  const messy = evaluateInfraAudit({
    host: 'mini',
    os: 'darwin',
    freeDiskGib: 16.2,
    diskFloorGib: 23,
    totalProcesses: 594,
    failedServices: ['com.siso.dispo-outreach'],
    orphanLeaks: [
      { pid: 43088, ppid: 1, kind: 'orphan_postgres', ageHours: 78, estDiskMb: 100, estChildProcs: 5, target: '/tmp/app-pg-a' },
      { pid: 43213, ppid: 1, kind: 'orphan_postgres', ageHours: 78, estDiskMb: 100, estChildProcs: 5, target: '/tmp/app-pg-b' },
    ],
    runawayLogs: [{ path: '/tmp/beszel.log', sizeMb: 33 }],
    resourceHogs: [{ pid: 96, name: 'fseventsd', cpuPercent: 100, memPercent: 32.7 }],
    githubRestBurnPerHour: 4_200,
    githubRestLimit: 5_000,
    wifiGrade: 'A',
    shaperIssues: [],
  });
  assert.ok(messy.score < 50, `expected degraded score < 50, got ${String(messy.score)}`);
  assert.equal(messy.leakedProcesses, 12);
  assert.equal(messy.reclaimableMb, 233);
  assert.ok(messy.findings.length >= 5);
  // Sorted highest penalty first.
  assert.ok((messy.findings[0]?.penalty ?? 0) >= (messy.findings.at(-1)?.penalty ?? 0));
});

test('catalog contains vetted GitHub repos and siso-air CLI executes cleanly', async () => {
  assert.ok(GITHUB_WIFI_CATALOG.length >= 18);
  assert.ok(filterCatalog('sqm-adaptive').some((r) => r.repo === 'lynxthecat/cake-autorate'));
  assert.equal(await runAirCli(['plan', 'linux', '--json']), 0);
  assert.equal(await runAirCli(['plan', 'darwin', '--wired', '--json']), 0);
  assert.equal(await runAirCli(['setup', '--os', 'darwin']), 0);
  assert.equal(await runAirCli(['setup', '--os', 'linux']), 0);
  assert.equal(await runAirCli(['reap', '--json']), 0);
  assert.equal(await runAirCli(['catalog', '--category', 'benchmark', '--json']), 0);
  assert.equal(await runAirCli(['watchdog', '--state', '/nonexistent/state.json', '--no-systemd', '--json']), 0);

  const tmpDir = mkdtempSync(join(tmpdir(), 'siso-air-guard-test-'));
  try {
    assert.equal(await runAirCli(['guard', 'smoke-ok', '--state-dir', tmpDir, '--', 'true']), 0);
    // Permanent ENOENT failure trips immediately -> second invocation skips cleanly with exit 0!
    assert.notEqual(
      await runAirCli(['guard', 'smoke-enoent', '--state-dir', tmpDir, '--', '/nonexistent-siso-bin-xyz']),
      0,
    );
    assert.equal(
      await runAirCli(['guard', 'smoke-enoent', '--state-dir', tmpDir, '--', '/nonexistent-siso-bin-xyz']),
      0,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
