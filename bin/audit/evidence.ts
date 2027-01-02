// Offline checks of build artifacts and dry-run plans. No external tools or database connections.
import { dirname, resolve } from 'node:path';
import { safeRepoPath } from '../../packages/host/index.ts';
import { count, findings, json, list, name, names, read, record, rows } from './input.ts';

export const evidenceUsage = `  locks SQL_FILE                 flag unnecessarily strong row locks
  pg-plan PLAN.json              emit template, idempotency table and clone SQL
  n1-migrations TREE.json        verify N-1 rolling-deploy migration compatibility
  holdout SPEC.json              run out-of-band behavioral and effects holdout gate
  shadow PAIR.json               compare responses, outbound calls and database changes
  pool POOL.json                 check if CI can share or refresh a service pool
  loop-room BYTES.json           check backing reserve and plan a space adjustment
  fragments DIR                  merge package-owned metadata and detect collisions
  release-run RUN.json           verify release suites and planned jobs ran
  decimals VALUES.json           check and normalize decimal strings
  seams REPORT.json              fail on unsuppressed seam-xray findings
  plants PLAN.json               check screen map and fault plan coverage
  visual REPORT.json             gate a Bloodshot lint report
  motion REPORT.json             gate a motion-judge video report
`;

function snapshot(value: unknown) {
  return Object.fromEntries(Object.entries(record(value)).map(([table, data]) => [table, list(data)]));
}
function observation(value: unknown) {
  const row = record(value, ['status', 'body', 'before', 'after', 'calls']);
  if (!('body' in row)) throw new Error('missing response body');
  const calls = list(row['calls']).map(item => {
    const call = record(item, ['method', 'path', 'body']);
    if (!('body' in call)) throw new Error('missing outbound body');
    return { method: name(call['method']), path: name(call['path']), body: call['body'] };
  });
  return { status: count(row['status'], 100, 599), body: row['body'], calls,
    before: snapshot(row['before']), after: snapshot(row['after']) };
}
function pairs(value: unknown) {
  return list(value).map(item => {
    const pair = names(item);
    if (pair.length !== 2 || !pair[0] || !pair[1]) throw new Error('expected job pairs');
    return [pair[0], pair[1]] as const;
  });
}

async function releaseRun(input: unknown) {
  const { releasePassed } = await import('../../packages/scar-promote/vaccines/index.ts');
  const { rc, passed, skipped, failed, workers, required, executed, planned, completed } =
    record(input, ['rc', 'passed', 'skipped', 'failed', 'workers', 'required', 'executed', 'planned', 'completed']);
  const run = { rc: count(rc), passed: count(passed), skipped: count(skipped), failed: count(failed), workers: name(workers),
    required: names(required), executed: names(executed), planned: pairs(planned), completed: pairs(completed) };
  return { ok: releasePassed(run), passed, failed, skipped, planned: run.planned.length, completed: run.completed.length };
}

async function pool(input: unknown) {
  const { decidePool } = await import('../../packages/ci/index.ts');
  const { live, key, leases } = record(input, ['live', 'key', 'leases']);
  const current = live === null ? null : record(live, ['socket', 'snapshotKey', 'pid']);
  const decision = decidePool(current && {
    socket: name(current['socket']), snapshotKey: name(current['snapshotKey']), pid: count(current['pid'], 1),
  }, key === null ? null : name(key), leases === null ? null : count(leases));
  return { ok: !('private' in decision), decision };
}

async function reports(command: string, file: string) {
  switch (command) {
    case 'seams': {
      const { parseSeamXrayReport } = await import('../../packages/scan/index.ts');
      const { findings: { allowed, ...open } } = parseSeamXrayReport(read(file));
      return { ok: Object.values(open).every(items => !items.length), findings: open, allowed: allowed.length };
    }
    case 'plants': {
      const { parseScreenMap, parseScreenPlants } = await import('../../packages/screen-check/screen-map/index.ts');
      const plan = record(json(file), ['map', 'plants']);
      const map = parseScreenMap(plan['map']), plants = parseScreenPlants(plan['plants']);
      if (!map.ok) return map;
      if (!plants.ok) return plants;
      const screens = new Set(map.value.screens.map(s => s.id)), covered = new Set(plants.value.map(p => p.screen));
      const unplanted = [...screens].filter(id => !covered.has(id)), unknown = [...covered].filter(id => !screens.has(id));
      return { ok: !unplanted.length && !unknown.length, unplanted, unknown };
    }
    case 'visual': {
      const { parseBloodshotLintOutput } = await import('../../packages/ui-verify/index.ts');
      const data = record(json(file));
      const report = parseBloodshotLintOutput(JSON.stringify(data));
      if (list(data['findings']).length !== report.findings.length) throw new Error('malformed visual findings');
      return { ok: report.passed && !report.findings.some(f => f.severity === 'error'), ...report };
    }
    case 'motion': {
      const { parseMotionJudgeReport } = await import('../../packages/ui-verify/index.ts');
      const data = record(json(file));
      const { videos } = parseMotionJudgeReport(JSON.stringify(data));
      if (rows(data['videos']).length !== videos.length) throw new Error('malformed videos');
      return { ok: videos.every(v => v.result === 'clean' && v.frames > 0), videos };
    }
    default: return undefined;
  }
}

export async function evidenceCheck(command: string, file: string) {
  switch (command) {
    case 'locks': {
      const { checkForUpdateLockSafety } = await import('../../packages/db/index.ts');
      const { safe, findings: issues } = checkForUpdateLockSafety(name(read(file)));
      return { ok: safe, findings: issues };
    }
    case 'pg-plan': {
      const { templateSql, onceTableSql, cloneSql } = await import('../../packages/db/index.ts');
      const { template, table, clone } = record(json(file), ['template', 'table', 'clone']);
      const { create, seal } = templateSql(name(template));
      return { ok: true, create, migrate: onceTableSql(name(table)), seal, clone: cloneSql(name(clone), name(template)) };
    }
    case 'shadow': {
      const { compareObservations } = await import('../../packages/deploy/shadow/index.ts');
      const { baseline, candidate } = record(json(file), ['baseline', 'candidate']);
      return findings(compareObservations(observation(baseline), observation(candidate)));
    }
    case 'pool': return pool(json(file));
    case 'loop-room': {
      const { planLoopRoomGuard } = await import('../../packages/host/index.ts');
      const { backingFreeBytes, loopAvailBytes, reserveBytes, currentHeldBytes } =
        record(json(file), ['backingFreeBytes', 'loopAvailBytes', 'reserveBytes', 'currentHeldBytes']);
      const plan = planLoopRoomGuard({ backingFreeBytes: count(backingFreeBytes), loopAvailBytes: count(loopAvailBytes),
        ...(reserveBytes === undefined ? {} : { reserveBytes: count(reserveBytes) }),
        ...(currentHeldBytes === undefined ? {} : { currentHeldBytes: count(currentHeldBytes) }) });
      return { ok: plan.admitSafe && plan.overcommitBytes <= 0, plan };
    }
    case 'fragments': {
      const { collectMetaFragments, overlayPackageMeta } = await import('../../packages/fleet/index.ts');
      const parts = collectMetaFragments(file);
      if (!parts.length) throw new Error('no packages/*/pkg.meta.json files');
      return { ok: true, metadata: overlayPackageMeta({ bin: {}, exports: {}, layers: {}, entries: [] }, parts) };
    }
    case 'release-run': return releaseRun(json(file));
    case 'decimals': {
      const { parseDecimal } = await import('../../packages/rewrite-gates/index.ts');
      const results = rows(json(file)).map(value => parseDecimal(value));
      return { ok: results.every(r => r.ok), results };
    }
    case 'n1-migrations': return n1Migrations(json(file));
    case 'holdout': return holdout(file, json(file));
    default: return reports(command, file);
  }
}

async function n1Migrations(input: unknown) {
  const row = record(input, ['base', 'head']);
  const tree = (value: unknown): Record<string, string> => Object.fromEntries(
    Object.entries(record(value)).map(([path, sql]) => {
      if (!safeRepoPath(path) || typeof sql !== 'string') throw new Error('expected repo-relative migration paths and SQL strings');
      return [path, sql];
    }),
  );
  const { verifyN1Migrations } = await import('../../packages/db/index.ts');
  return verifyN1Migrations(tree(row['base']), tree(row['head']));
}

async function holdout(file: string, input: unknown) {
  const baseDir = dirname(resolve(file));
  const localPath = (value: unknown): string => {
    const rel = name(value);
    if (!safeRepoPath(rel)) throw new Error('expected relative paths under spec directory');
    return resolve(baseDir, rel);
  };
  const row = record(input, ['reference', 'candidate', 'generator', 'seed', 'visibleCases', 'checkEffects', 'requireNonVacuous']);
  const target = (value: unknown) => {
    const t = record(value, ['file', 'exportName', 'allowRead']);
    return {
      file: localPath(t['file']),
      exportName: name(t['exportName']),
      ...(t['allowRead'] === undefined ? {} : { allowRead: names(t['allowRead']).map(localPath) }),
    };
  };
  const genRow = record(row['generator'], ['file', 'exportName', 'count', 'lawExportName']);
  const visibleCases = row['visibleCases'] === undefined ? undefined : list(row['visibleCases']).map(item => {
    const c = record(item, ['id', 'args']);
    return { id: name(c['id']), args: list(c['args']) };
  });
  const { runHoldoutGate } = await import('../../packages/truth/index.ts');
  const report = await runHoldoutGate({
    reference: target(row['reference']),
    candidate: target(row['candidate']),
    generator: {
      file: localPath(genRow['file']),
      exportName: name(genRow['exportName']),
      count: count(genRow['count'], 1, 500),
      ...(genRow['lawExportName'] === undefined ? {} : { lawExportName: name(genRow['lawExportName']) }),
    },
    ...(row['seed'] === undefined ? {} : { seed: count(row['seed'], 0, 0xffffffff) }),
    ...(visibleCases === undefined ? {} : { visibleCases }),
    ...(typeof row['checkEffects'] === 'boolean' ? { checkEffects: row['checkEffects'] } : {}),
    ...(typeof row['requireNonVacuous'] === 'boolean' ? { requireNonVacuous: row['requireNonVacuous'] } : {}),
  });
  return { ok: report.ok, report };
}
