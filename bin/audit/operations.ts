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
