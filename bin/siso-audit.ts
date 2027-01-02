// Offline gates for evidence collected by a client or CI.
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord, unknownKeys } from '../packages/contract/contract.api.ts';
import { safeRepoPath } from '../packages/host/index.ts';
import { findings, json, list, names, read } from './audit/input.ts';
import { evidenceCheck, evidenceUsage } from './audit/evidence.ts';
import { leases, modelUsage, relay, sessionCheck, writes } from './audit/models.ts';
import { operations, operationsUsage, prekeys } from './audit/operations.ts';
import { policy, policyUsage, receipt } from './audit/policy.ts';
import { brief, quality, qualityUsage } from './audit/quality.ts';
import { durabilityUsage, ownership, redelivery } from './audit/durability.ts';

const usage = `usage: siso audit <check> <input> [args...]
  live --manifest ESTATE.json    read-only 6-layer live host & edge audit (--host, --json, --diff, --strict)
  kv DIR                         lint prompt cache prefixes
  claims CLAIMS.json FILE...     scan documents for retired claims
  coverage RULES.json MAP.json   check rule gates and fixtures relative to MAP
  parity INVENTORY.json          compare incumbent and rewrite capabilities
  expiry ROWS.json [YYYY-MM-DD]  check policy windows (default today UTC)
  mutants OUTCOMES.json          require kills against green baselines
  egress TRAP.jsonl              check recorded boot egress
  sql DIR MANIFEST.json          check static query coverage before sql-compat
  grants MATRIX.json [BASE.json] check grant references, inheritance and drift
  rls TABLE.json                 emit row policies for a table
  patch PATCH.json               verify both hashes against the adjacent tree
  ratchet BASE.json NOW.json     compare version 1 rule counts
  scar BUG.json                  compile a regression guard against the adjacent tree
  shard ITEMS.json INDEX COUNT   select a zero-based CI shard
${evidenceUsage}${modelUsage}${operationsUsage}${policyUsage}${qualityUsage}${durabilityUsage}`;

function matrix(file: string) {
  const data = json(file);
  if (!isRecord(data) || !isRecord(data['roles']) || !Object.keys(data['roles']).length || unknownKeys(data, ['roles', 'capabilities', 'tiers']).length) {
    throw new Error('expected capabilities, roles and optional tiers');
  }
  const roles = Object.fromEntries(Object.entries(data['roles']).map(([name, role]) => {
    if (!isRecord(role) || typeof role['tier'] !== 'string' || unknownKeys(role, ['grants', 'tier', 'inherits']).length) throw new Error('invalid role');
    return [name, { tier: role['tier'], grants: names(role['grants']), inherits: names(role['inherits'] ?? []) }];
  }));
  return { capabilities: names(data['capabilities']), roles, ...(data['tiers'] === undefined ? {} : { tiers: names(data['tiers']) }) };
}
function capability(row: unknown) {
  if (!isRecord(row) || typeof row['kind'] !== 'string' || typeof row['id'] !== 'string' || !row['id'].trim() || !row['kind'].trim()) {
    throw new Error('capabilities need kind and id');
  }
  return { kind: row['kind'], id: row['id'] };
}
function observations(value: unknown) {
  return list(value).map(row => {
    if (!isRecord(row)) throw new Error('expected a rewrite observation');
    const { implemented, reachable, stub } = row;
    if (typeof implemented !== 'boolean' || typeof reachable !== 'boolean' || typeof stub !== 'boolean') throw new Error('invalid rewrite flags');
    return { ...capability(row), implemented, reachable, stub };
  });
}
function outcomes(value: unknown) {
  return list(value).map(row => {
    if (!isRecord(row)) throw new Error('expected a mutant outcome');
    const { id, invariant, baselineGreen, killedOnBaselineGreen, canaryKilled } = row;
    if (typeof id !== 'string' || !id.trim() || typeof invariant !== 'string' || !invariant.trim()
      || typeof baselineGreen !== 'boolean' || typeof killedOnBaselineGreen !== 'boolean'
      || (canaryKilled !== undefined && typeof canaryKilled !== 'boolean')) {
      throw new Error('invalid mutant outcome');
    }
    return { id, invariant, baselineGreen, killedOnBaselineGreen, ...(canaryKilled === undefined ? {} : { canaryKilled }) };
  });
}
async function check(command: string, file: string, args: readonly string[]) {
  const [second, third] = args;
  if (command === 'claims' && second) {
    const docs = await import('../packages/knowledge/docgc/index.ts');
    const inputs = Object.fromEntries(args.map(path => [path, read(path)]));
    return findings(docs.scanRetiredClaims(docs.validateRetiredClaimsSchema(json(file)), inputs));
  }
  if (command === 'shard' && args.length === 2 && second && third && /^\d+$/.test(second) && /^\d+$/.test(third)) {
    const { selectShardItems } = await import('../packages/ci/index.ts');
    return { ok: true, items: selectShardItems(names(json(file)), Number(second), Number(third)) };
  }
  if (args.length > 1) throw new Error(usage);
  if (command === 'prekeys' && second) return prekeys(file, second);
  if (command === 'receipt' && second) return receipt(file, second);
  if (command === 'brief' && second) return brief(file, second);
  if (command === 'expiry') {
    const { checkPolicyRowExpiry } = await import('../packages/rewrite-gates/index.ts');
    return checkPolicyRowExpiry(list(json(file)), second ?? new Date().toISOString().slice(0, 10));
  }
  if (command === 'grants') {
    const { checkMatrix } = await import('../packages/db/index.ts');
    return findings(checkMatrix(matrix(file), [], second ? matrix(second) : undefined));
  }
  if (command === 'coverage' && second) {
    const gates = await import('../packages/rewrite-gates/index.ts');
    const { rules, errors } = gates.parseCorpus(json(file));
    const map = gates.parseMappings(json(second));
    if (errors.length || map.errors.length) throw new Error([...errors, ...map.errors].join('\n'));
    return gates.checkCoverage({ rules, mappings: map.mappings,
      exists: path => safeRepoPath(path) && statSync(join(dirname(second), path), { throwIfNoEntry: false })?.isFile() === true });
  }
  if (command === 'ratchet' && second) {
    const { checkRatchet, parseBaseline } = await import('../packages/kit/index.ts');
    return findings(checkRatchet(parseBaseline(read(file)), parseBaseline(read(second)).rules));
  }
  if (command === 'sql' && second) {
    const { extractQueries, parseCompatManifest } = await import('../packages/db/index.ts');
    const manifest = parseCompatManifest(read(second));
    const { sites, dynamic, nonLiteral } = extractQueries(file);
    const covered = new Set(manifest.queries.map(q => q.sql));
    const missing = sites.filter(site => !covered.has(site.sql)).map(({ file: path, line }) => ({ path, line }));
    return { ok: sites.length > 0 && !missing.length && !dynamic && !nonLiteral, release: manifest.release,
      checked: sites.length, dynamic, nonLiteral, missing };
  }
  if (args.length) throw new Error(usage);
  switch (command) {
    case 'kv': return (await import('../packages/bench/cachelint/index.ts')).lintKvPrefixRepo(file);
    case 'mutants': return (await import('../packages/truth/index.ts')).evaluateMutantRun(outcomes(json(file)));
    case 'parity': {
      const { buildLedger, verifyLedger } = await import('../packages/rewrite-gates/index.ts');
      const data = json(file);
      if (!isRecord(data)) throw new Error('expected incumbent and rewrite arrays');
      const inventory = list(data['incumbent']).map(capability);
      const ledger = buildLedger(inventory, observations(data['rewrite']));
      return { ...verifyLedger(inventory, ledger), ledger };
    }
    case 'egress': {
      const { parseEgressLog, normalizeProbeFindings } = await import('../packages/deploy/index.ts');
      const log = read(file), events = parseEgressLog(log);
      if (events.length !== log.split('\n').filter(line => line.trim()).length) throw new Error('malformed egress event');
      const rows = normalizeProbeFindings(events, 0, null, false);
      return { ok: !rows.some(row => row.severity === 'hard'), findings: rows };
    }
    case 'rls': {
      const { rlsSql } = await import('../packages/contract/policy-rls.api.ts');
      const data = json(file);
      if (!isRecord(data)) throw new Error('expected a table specification');
      const { table, tenant, owner, approved, idType } = data;
      if (typeof table !== 'string' || typeof tenant !== 'string' || typeof owner !== 'string' || typeof approved !== 'string'
        || (idType !== 'uuid' && idType !== 'text' && idType !== 'bigint')) throw new Error('invalid RLS columns or idType');
      return { ok: true, sql: rlsSql({ table, tenant, owner, approved, idType }) };
    }
    case 'patch': {
      const kit = await import('../packages/kit/index.ts');
      const patch = kit.validatePatchManifest(json(file));
      if (!patch.ok) return patch;
      const verified = kit.verifyAndApplyPatchContent(readFileSync(join(dirname(file), patch.value.file)), patch.value);
      return verified.ok ? { ok: true, id: patch.value.id } : verified;
    }
    case 'scar': {
      const { compileBugToScar } = await import('../packages/scar-promote/flywheel/index.ts');
      const bug = json(file);
      if (!isRecord(bug) || typeof bug['targetFile'] !== 'string' || !safeRepoPath(bug['targetFile'])) throw new Error('expected a relative targetFile');
      return { ok: true, ...compileBugToScar(bug, read(join(dirname(file), bug['targetFile']))) };
    }
    case 'ownership': return ownership(json(file));
    case 'redelivery': return redelivery(json(file));
    case 'leases': return leases(json(file));
    case 'relay': return relay(json(file));
    case 'writes': return writes(json(file));
    case 'session': return sessionCheck(json(file));
    default: {
      const result = await evidenceCheck(command, file) ?? await operations(command, file)
        ?? await policy(command, file) ?? await quality(command, file);
      if (!result) throw new Error(usage);
      return result;
    }
  }
}

export async function auditMain([command, file, ...rest]: readonly string[]): Promise<number> {
  if (command === '--help') { process.stdout.write(usage); return 0; }
  if (command === 'live') {
    const { runLiveAuditCli } = await import('../packages/host/index.ts');
    return runLiveAuditCli(file === undefined ? [] : [file, ...rest]);
  }
  try {
    if (!command || !file) throw new Error(usage);
    const report = await check(command, file, rest);
    process.stdout.write(JSON.stringify(report) + '\n');
    return report.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write('siso audit: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 2;
  }
}

if (import.meta.main) process.exitCode = await auditMain(process.argv.slice(2));
