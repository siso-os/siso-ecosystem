// Scheduling, dispatch readiness and local dry runs. Only the caller can act on a plan.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeRepoPath } from '../../packages/host/index.ts';
import { count, json, name, names, record, rows } from './input.ts';

export const operationsUsage = `  waves CHANGES.json             check whether changes fit in one CI wave
  proof-lock FILES.json          find an edit requiring cold CI
  dispatch SNAPSHOT.json         check recorded path, binary and capacity probes
  cleanup PLAN.json              preview cleanup and refuse protected targets
  prekeys DIR LIMIT              preview oldest-first cache eviction
  chaos SCENARIO.json            check fault parameters and target boundaries
  media-replay PLAN.json         replay a checksummed RTMP/SRT fixture on loopback
  sandbox PLAN.json              validate an ephemeral worker plan
  ignores FILE.json              test ignore rules in a disposable Git repository
  slo SPEC.json                  evaluate multi-window SLO burn rates
  duty SPEC.json                 check whether a timestamp falls within IANA duty hours
  incident INPUT.json            scrub and pack an incident report
  fault-injection PLAN.json      run deterministic chaos fault-injection gate
  product SPEC.json              audit content, analytics, localization and regulated trades
  live-guard INPUT.json          evaluate fail-closed pre-flight live-change guard policy
  release-box INPUT.json         evaluate atomic slot-switch, walk-gate or restore-drill contract
`;

function files(input: unknown) {
  const paths = rows(input).map(name);
  if (!paths.every(safeRepoPath)) throw new Error('expected repository-relative paths');
  return paths;
}

async function ignores(input: unknown) {
  const { rules, ignored, tracked } = record(input, ['rules', 'ignored', 'tracked']);
  const hide = files(ignored), keep = files(tracked);
  const { fastInitGitRepo } = await import('../../packages/testloop/fast-git-template.api.ts');
  const cwd = mkdtempSync(join(tmpdir(), 'audit-ignore-'));
  try {
    fastInitGitRepo(cwd);
    writeFileSync(join(cwd, '.gitignore'), name(rules));
    const result = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
      cwd, timeout: 5000, encoding: 'utf8', input: [...hide, ...keep].join('\0') + '\0',
      env: { PATH: process.env['PATH'], HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
    });
    if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr || 'git check-ignore failed');
    const matched = new Set(result.stdout.split('\0'));
    const exposed = hide.filter(path => !matched.has(path)), hidden = keep.filter(path => matched.has(path));
    return { ok: !exposed.length && !hidden.length, exposed, hidden };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

async function dispatch(input: unknown) {
  const row = record(input, ['targetHost', 'model', 'briefText', 'requiredPaths', 'requiredBins', 'paths', 'bins', 'capacityExit', 'reasons']);
  const paths = new Set(names(row['paths'])), bins = new Set(names(row['bins']));
  const status = count(row['capacityExit'], 0, 255), reasons = names(row['reasons']);
  const { checkDispatchPreflight } = await import('../../packages/fleet/index.ts');
  return checkDispatchPreflight({
    targetHost: name(row['targetHost']), model: name(row['model']), briefText: name(row['briefText']),
    requiredPaths: names(row['requiredPaths']), requiredBins: names(row['requiredBins']),
    pathExists: path => paths.has(path), binExists: bin => bins.has(bin),
    capacityProbe: () => ({ status, stdout: JSON.stringify({ data: { reasons } }) }),
  });
}

export async function prekeys(dir: string, limit: string) {
  if (!/^\d+$/.test(limit)) throw new Error('expected a file limit');
  const { pruneDeadPrekeys } = await import('../../packages/host/index.ts');
  const plan = pruneDeadPrekeys(dir, { maxFiles: count(Number(limit)), dryRun: true });
  return { ok: !plan.triggeredBy.length, ...plan };
}

async function mediaReplay(input: unknown) {
  const row = record(input, ['protocol', 'name', 'bytes', 'seed', 'dropEveryNth', 'path']);
  const protocol = row['protocol'];
  if (protocol !== 'rtmp' && protocol !== 'srt') throw new Error('expected rtmp or srt protocol');
  const fixtureName = name(row['name']), byteCount = count(row['bytes'], 1, 65_536);
  const seed = row['seed'] === undefined ? 1 : count(row['seed'], 0, 0xffffffff);
  const dropEveryNth = row['dropEveryNth'] === undefined ? undefined : count(row['dropEveryNth'], 1, 1000);
  const streamPath = row['path'] === undefined ? undefined : name(row['path']);
  const { fixtureOf, replayFixture, startHarness, summarize, syntheticRecording } = await import('../../packages/deploy/index.ts');
  const data = syntheticRecording(seed, byteCount);
  const fixture = fixtureOf(fixtureName, protocol, data);
  const harness = await startHarness({ mode: 'double', ...(streamPath === undefined ? {} : { path: streamPath }) });
  try {
    const replay = await replayFixture(harness, fixture, data, dropEveryNth === undefined ? {} : { dropEveryNth });
    try {
      await harness.waitFor(/stream is not available anymore/, 3000);
    } finally {
      await replay.close();
    }
    const summary = summarize(harness.events()), stats = harness.stats();
    const ok = summary.healthy && replay.skippedChunks === 0;
    return { ok, protocol, sentBytes: replay.sentBytes, skippedChunks: replay.skippedChunks, stats, summary };
  } finally {
    await harness.stop();
  }
}

export async function operations(command: string, file: string) {
  switch (command) {
    case 'waves': {
      const changes = rows(json(file)).map(item => {
        const { id, files: paths } = record(item, ['id', 'files']);
        return { id: name(id), files: files(paths) };
      });
      const { planWaves } = await import('../../packages/ci/warm-spawn-and-queue.api.ts');
      const { waves, plan } = planWaves(changes);
      return { ok: waves.length === 1 && !plan.barriers.length, waves, conflicts: plan.conflicts, barriers: plan.barriers };
    }
    case 'proof-lock': {
      const { findSelfEditLockout } = await import('../../packages/testloop/index.ts');
      const locked = findSelfEditLockout(files(json(file)), process.cwd());
      return { ok: locked === null, locked };
    }
    case 'dispatch': return dispatch(json(file));
    case 'ignores': return ignores(json(file));
    case 'cleanup': {
      const { policy, targets } = record(json(file), ['policy', 'targets']);
      const { parseCleanupPolicy, planCleanup } = await import('../../packages/host/index.ts');
      const plan = planCleanup(parseCleanupPolicy(JSON.stringify(record(policy))), rows(targets).map(name));
      return { ok: plan.refusedCount === 0, ...plan };
    }
    case 'sandbox': {
      const { project, name: box, size, subnet } = record(json(file), ['project', 'name', 'size', 'subnet']);
      if (size !== '8g' && size !== '16g' && size !== '32g') throw new Error('expected 8g, 16g or 32g');
      const options = { project: name(project), name: name(box), subnet: name(subnet) };
      const { buildCloudBoxPlan } = await import('../../packages/host/index.ts');
      try { return { ok: true, plan: buildCloudBoxPlan({ ...options, size }) }; }
      catch (error) { return { ok: false, reason: String(error) }; }
    }
    case 'chaos': return (await import('../../packages/deploy/index.ts')).validateScenario(json(file));
    case 'media-replay': return mediaReplay(json(file));
    case 'slo': return slo(json(file));
    case 'duty': return duty(json(file));
    case 'incident': return incident(json(file));
    case 'fault-injection': return faultInjection(json(file));
    case 'product': return product(json(file));
    case 'live-guard': return liveGuard(json(file));
    case 'release-box': return releaseBox(json(file));
    default: return undefined;
  }
}

async function slo(input: unknown) {
  const row = record(input, ['spec', 'samples', 'nowMs']);
  const specRow = record(row['spec'], ['id', 'objective', 'rules', 'minEvents']);
  const objective = specRow['objective'];
  if (typeof objective !== 'number' || !Number.isFinite(objective)) throw new Error('expected numeric objective');
  const rules = specRow['rules'] === undefined ? undefined : rows(specRow['rules']).map(item => {
    const r = record(item, ['id', 'shortMs', 'longMs', 'factor', 'severity']);
    const sev = r['severity'];
    if (sev !== 'page' && sev !== 'ticket') throw new Error('expected page or ticket severity');
    if (typeof r['factor'] !== 'number' || !Number.isFinite(r['factor'])) throw new Error('expected numeric factor');
    return { id: name(r['id']), shortMs: count(r['shortMs'], 1), longMs: count(r['longMs'], 1), factor: r['factor'], severity: sev } as const;
  });
  const samples = Array.isArray(row['samples']) ? row['samples'].map(item => {
    const s = record(item, ['atMs', 'total', 'bad']);
    return { atMs: count(s['atMs']), total: count(s['total']), bad: count(s['bad']) };
  }) : (() => { throw new Error('expected samples array'); })();
  const { evaluateSlo } = await import('../../packages/host/index.ts');
  const verdict = evaluateSlo({
    id: name(specRow['id']), objective,
    ...(rules === undefined ? {} : { rules }),
    ...(specRow['minEvents'] === undefined ? {} : { minEvents: count(specRow['minEvents'], 1) }),
  }, samples, count(row['nowMs']));
  return { ok: verdict.status === 'ok', ...verdict };
}

async function duty(input: unknown) {
  const row = record(input, ['nowMs', 'timeZone', 'start', 'end', 'days']);
  const days = row['days'] === undefined ? undefined : rows(row['days']).map(d => {
    const day = count(d, 0, 6);
    return day as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  });
  const { isWithinDutyHours } = await import('../../packages/host/index.ts');
  const onDuty = isWithinDutyHours(count(row['nowMs']), {
    timeZone: name(row['timeZone']), start: name(row['start']), end: name(row['end']),
    ...(days === undefined ? {} : { days }),
  });
  return { ok: onDuty, onDuty, timeZone: name(row['timeZone']) };
}

async function incident(input: unknown) {
  const row = record(input);
  const sev = row['severity'];
  if (sev !== 'critical' && sev !== 'warning' && sev !== 'info') throw new Error('expected critical, warning or info severity');
  const release = row['release'] === undefined ? undefined : name(row['release']);
  const evidence = row['evidence'] === undefined ? undefined : names(row['evidence']);
  const { buildIncidentPacket } = await import('../../packages/host/index.ts');
  const packet = buildIncidentPacket({
    ...row,
    id: name(row['id']), service: name(row['service']), severity: sev,
    startedAtMs: count(row['startedAtMs']), summary: name(row['summary']),
    ...(release === undefined ? {} : { release }),
    ...(evidence === undefined ? {} : { evidence }),
  });
  return { ok: packet.id !== '[redacted]' && packet.service !== '[redacted]' && packet.omitted.fields === 0, packet };
}

async function faultInjection(input: unknown) {
  const row = record(input, ['mode', 'profiles', 'maxSteps', 'latencyMs', 'deadlineMs', 'skewMs']);
  const modes = ['atomic', 'non-atomic', 'swallow-error', 'leak-handle', 'unbounded-retry', 'clock-naive', 'non-idempotent', 'hung'] as const;
  const mode = modes.find(m => m === (row['mode'] ?? 'atomic'));
  if (!mode) throw new Error('unknown ledger mode');
  const { createLedgerChaosTarget, FAULT_PROFILES, runChaosGate } = await import('../../packages/truth/index.ts');
  const profiles = row['profiles'] === undefined ? FAULT_PROFILES : rows(row['profiles']).map(p => {
    const found = FAULT_PROFILES.find(fp => fp === p);
    if (!found) throw new Error(`unknown fault profile: ${String(p)}`);
    return found;
  });
  const skewMs = row['skewMs'] === undefined ? undefined : (() => {
    if (typeof row['skewMs'] !== 'number' || !Number.isSafeInteger(row['skewMs'])) throw new Error('expected integer skewMs');
    return row['skewMs'];
  })();
  return runChaosGate(createLedgerChaosTarget(mode), {
    profiles,
    config: {
      ...(row['maxSteps'] === undefined ? {} : { maxSteps: count(row['maxSteps'], 1, 1000) }),
      ...(row['latencyMs'] === undefined ? {} : { latencyMs: count(row['latencyMs'], 1) }),
      ...(row['deadlineMs'] === undefined ? {} : { deadlineMs: count(row['deadlineMs'], 1) }),
      ...(skewMs === undefined ? {} : { skewMs }),
    },
  });
}

async function product(input: unknown) {
  const { auditProductIntegrity, parseProductIntegrityInput } = await import('../../packages/truth/index.ts');
  const parsed = parseProductIntegrityInput(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return auditProductIntegrity(parsed.value);
}

async function liveGuard(input: unknown) {
  const row = record(input, ['hosts', 'policy', 'request']);
  const policyRow = record(row['policy'], [
    'surface', 'blastRadius', 'requiredHosts', 'isSharedSupervisor',
    'protectsLiveSessions', 'protectsActiveUploads', 'protectsRecentTraffic',
  ]);
  const blast = policyRow['blastRadius'];
  if (blast !== 'LOW' && blast !== 'MEDIUM' && blast !== 'HIGH' && blast !== 'CRITICAL') {
    throw new Error('expected LOW, MEDIUM, HIGH or CRITICAL blastRadius');
  }
  const reqRow = record(row['request'], ['surface', 'action', 'devProof', 'inGit', 'rollback', 'emergencyOutage']);
  const action = reqRow['action'];
  if (action !== 'read' && action !== 'edit' && action !== 'restart' && action !== 'deploy') {
    throw new Error('expected read, edit, restart or deploy action');
  }
  const hosts = rows(row['hosts']).map((item) => {
    const h = record(item, [
      'host', 'reachable', 'error', 'activeSessions', 'activeUploadsOrPreps',
      'recentTrafficHits', 'envDistDrift', 'envDistDriftDetail', 'activeRelease',
    ]);
    if (typeof h['reachable'] !== 'boolean' || typeof h['envDistDrift'] !== 'boolean') {
      throw new Error('host telemetry requires boolean reachable and envDistDrift');
    }
    return {
      host: name(h['host']),
      reachable: h['reachable'],
      ...(h['error'] === undefined ? {} : { error: name(h['error']) }),
      activeSessions: count(h['activeSessions']),
      activeUploadsOrPreps: count(h['activeUploadsOrPreps']),
      recentTrafficHits: count(h['recentTrafficHits']),
      envDistDrift: h['envDistDrift'],
      ...(h['envDistDriftDetail'] === undefined ? {} : { envDistDriftDetail: name(h['envDistDriftDetail']) }),
      ...(h['activeRelease'] === undefined ? {} : { activeRelease: h['activeRelease'] === null ? null : name(h['activeRelease']) }),
    };
  });
  const optBool = (v: unknown, label: string): boolean | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw new Error(`expected boolean ${label}`);
    return v;
  };
  const optStr = (v: unknown): string | null | undefined => {
    if (v === undefined || v === null) return v;
    return name(v);
  };
  const isShared = optBool(policyRow['isSharedSupervisor'], 'isSharedSupervisor');
  const liveSessions = optBool(policyRow['protectsLiveSessions'], 'protectsLiveSessions');
  const activeUploads = optBool(policyRow['protectsActiveUploads'], 'protectsActiveUploads');
  const recentTraffic = optBool(policyRow['protectsRecentTraffic'], 'protectsRecentTraffic');
  const inGit = optBool(reqRow['inGit'], 'inGit');
  const devProof = optStr(reqRow['devProof']);
  const rollback = optStr(reqRow['rollback']);
  const emergencyOutage = optStr(reqRow['emergencyOutage']);
  const { evaluateBedrockLiveGuard } = await import('../../packages/deploy/index.ts');
  const verdict = evaluateBedrockLiveGuard(
    hosts,
    {
      surface: name(policyRow['surface']),
      blastRadius: blast,
      requiredHosts: names(policyRow['requiredHosts']),
      ...(isShared === undefined ? {} : { isSharedSupervisor: isShared }),
      ...(liveSessions === undefined ? {} : { protectsLiveSessions: liveSessions }),
      ...(activeUploads === undefined ? {} : { protectsActiveUploads: activeUploads }),
      ...(recentTraffic === undefined ? {} : { protectsRecentTraffic: recentTraffic }),
    },
    {
      surface: name(reqRow['surface']),
      action,
      ...(devProof === undefined ? {} : { devProof }),
      ...(inGit === undefined ? {} : { inGit }),
      ...(rollback === undefined ? {} : { rollback }),
      ...(emergencyOutage === undefined ? {} : { emergencyOutage }),
    },
  );
  return { ok: verdict.exitCode === 0, ...verdict };
}

async function releaseBox(input: unknown) {
  const row = record(input, ['kind', 'payload']);
  const kind = row['kind'];
  const { evaluateRestoreDrill, evaluateWalkGate, planAtomicSlotSwitch } = await import('../../packages/deploy/index.ts');
  if (kind === 'slot-switch') {
    const p = record(row['payload']);
    const activeSlot = p['activeSlot'];
    if (activeSlot !== 'a' && activeSlot !== 'b') throw new Error('expected activeSlot a or b');
    const sh = record(p['standbyHealth'], ['slot', 'httpStatus', 'reportedSha', 'latencyMs', 'dbOk']);
    if ((sh['slot'] !== 'a' && sh['slot'] !== 'b') || typeof sh['dbOk'] !== 'boolean') {
      throw new Error('invalid standbyHealth');
    }
    const lk = record(p['locks'], ['liveManual', 'liveHold', 'signedOrderSha']);
    if (typeof lk['liveManual'] !== 'boolean' || typeof lk['liveHold'] !== 'boolean') {
      throw new Error('invalid locks');
    }
    return planAtomicSlotSwitch({
      activeSlot,
      activeSha: name(p['activeSha']),
      targetSha: name(p['targetSha']),
      expectedArtifactSha256: name(p['expectedArtifactSha256']),
      verifiedArtifactSha256: name(p['verifiedArtifactSha256']),
      standbyHealth: {
        slot: sh['slot'],
        httpStatus: count(sh['httpStatus']),
        reportedSha: name(sh['reportedSha']),
        latencyMs: count(sh['latencyMs']),
        dbOk: sh['dbOk'],
      },
      locks: {
        liveManual: lk['liveManual'],
        liveHold: lk['liveHold'],
        signedOrderSha: lk['signedOrderSha'] === null ? null : name(lk['signedOrderSha']),
      },
      activeSessions: count(p['activeSessions']),
      existingReleaseShas: names(p['existingReleaseShas']),
      ...(p['keepReleases'] === undefined ? {} : { keepReleases: count(p['keepReleases'], 1) }),
      ...(p['maxStandbyLatencyMs'] === undefined ? {} : { maxStandbyLatencyMs: count(p['maxStandbyLatencyMs'], 1) }),
    });
  }
  if (kind === 'walk-gate') {
    const p = record(row['payload']);
    if (typeof p['rollbackSlotReady'] !== 'boolean') throw new Error('expected boolean rollbackSlotReady');
    const steps = rows(p['steps']).map((s) => {
      const st = record(s, ['name', 'httpStatus', 'serverErrors', 'passed']);
      if (typeof st['passed'] !== 'boolean') throw new Error('step requires boolean passed');
      return { name: name(st['name']), httpStatus: count(st['httpStatus']), serverErrors: count(st['serverErrors']), passed: st['passed'] };
    });
    return evaluateWalkGate({
      targetSha: name(p['targetSha']),
      walkedSha: name(p['walkedSha']),
      walkedAtMs: count(p['walkedAtMs']),
      nowMs: count(p['nowMs']),
      ...(p['maxWalkAgeMs'] === undefined ? {} : { maxWalkAgeMs: count(p['maxWalkAgeMs'], 1) }),
      steps,
      baselineSignedInSites: names(p['baselineSignedInSites']),
      postWalkSignedInSites: names(p['postWalkSignedInSites']),
      rollbackSlotReady: p['rollbackSlotReady'],
    });
  }
  if (kind === 'restore-drill') {
    const p = record(row['payload']);
    const dmStatus = p['deadmanStatus'];
    if (dmStatus !== 'ok' && dmStatus !== 'not_configured' && dmStatus !== 'stale' && dmStatus !== 'error') {
      throw new Error('invalid deadmanStatus');
    }
    if (typeof p['encrypted'] !== 'boolean' || typeof p['checksumsVerified'] !== 'boolean' || typeof p['deadmanConfigured'] !== 'boolean') {
      throw new Error('restore-drill requires boolean encrypted, checksumsVerified and deadmanConfigured');
    }
    const dmAge = p['deadmanLastPingAgeHours'];
    if (dmAge !== null && (typeof dmAge !== 'number' || !Number.isFinite(dmAge))) {
      throw new Error('deadmanLastPingAgeHours must be number or null');
    }
    return evaluateRestoreDrill({
      runId: name(p['runId']),
      encrypted: p['encrypted'],
      checksumsVerified: p['checksumsVerified'],
      backupCompletedAtMs: count(p['backupCompletedAtMs']),
      drillCompletedAtMs: count(p['drillCompletedAtMs']),
      nowMs: count(p['nowMs']),
      sourceTables: count(p['sourceTables']),
      restoredTables: count(p['restoredTables']),
      sourceRows: count(p['sourceRows']),
      restoredRows: count(p['restoredRows']),
      rowMismatchCount: count(p['rowMismatchCount']),
      deadmanConfigured: p['deadmanConfigured'],
      deadmanStatus: dmStatus,
      deadmanLastPingAgeHours: dmAge,
      ...(p['pgArchiveMode'] === undefined ? {} : { pgArchiveMode: name(p['pgArchiveMode']) }),
      ...(p['pgArchiverFailedCount'] === undefined ? {} : { pgArchiverFailedCount: count(p['pgArchiverFailedCount']) }),
      ...(p['requirePitr'] === undefined ? {} : { requirePitr: Boolean(p['requirePitr']) }),
    });
  }
  throw new Error('expected release-box kind: slot-switch, walk-gate or restore-drill');
}
