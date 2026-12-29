#!/usr/bin/env node
// siso-door-tester: CLI wrapper around packages/ui-verify/door-tester.ts. Loopback origins only.
//   node bin/siso-door-tester.ts --config <spec.json> [--origin http://127.0.0.1:<port>] [--json]
// Exit: 0 CLEAN, 1 VULN_FOUND/LEAK, 2 invalid arguments, refused non-loopback origin, or invalid spec.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { assertLoopbackOrigin } from '../dev-fuzz-guard.ts';
import { formatDoorReport, runDoorTester } from '../door-tester.ts';
import type { DoorActorSpec, DoorRecordSpec, DoorRoleSpec, DoorSpoiledAuth, DoorTargetSpec } from '../door-tester.ts';

const USAGE = 'usage: siso-door-tester --config <spec.json> [--origin http://127.0.0.1:<port>] [--run-timeout-ms MS] [--json]\n';

function stringRecord(v: unknown): Record<string, string> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string') return null;
    out[k] = val;
  }
  return out;
}

function parseSpec(raw: unknown, originOverride?: string): DoorTargetSpec | string {
  if (!isRecord(raw)) return 'spec must be a JSON object';
  const origin = originOverride ?? (typeof raw['origin'] === 'string' ? raw['origin'] : '');
  if (origin === '') return 'origin is required (in spec.origin or --origin)';
  if (!isRecord(raw['roles'])) return 'roles must be an object mapping role names to { capabilities: string[] }';
  const roles: Record<string, DoorRoleSpec> = {};
  for (const [k, v] of Object.entries(raw['roles'])) {
    if (!isRecord(v) || !Array.isArray(v['capabilities']) || !v['capabilities'].every((c) => typeof c === 'string')) {
      return `roles.${k}.capabilities must be a string array`;
    }
    roles[k] = { capabilities: v['capabilities'] };
  }
  if (!Array.isArray(raw['actors']) || raw['actors'].length === 0) return 'actors must be a non-empty array';
  const actors: DoorActorSpec[] = [];
  for (const a of raw['actors']) {
    if (!isRecord(a) || typeof a['id'] !== 'string' || typeof a['role'] !== 'string') return 'each actor needs string id and role';
    const authHeaders = stringRecord(a['authHeaders']);
    if (authHeaders === null) return `actor ${a['id']} authHeaders must be a string map`;
    const ownParams = a['ownParams'] === undefined ? undefined : stringRecord(a['ownParams']);
    if (ownParams === null) return `actor ${a['id']} ownParams must be a string map`;
    const allowedCanaries = Array.isArray(a['allowedCanaries']) && a['allowedCanaries'].every((c) => typeof c === 'string')
      ? a['allowedCanaries'] : undefined;
    actors.push({
      id: a['id'], role: a['role'], authHeaders,
      ...(ownParams !== undefined ? { ownParams } : {}),
      ...(allowedCanaries !== undefined ? { allowedCanaries } : {}),
      ...(a['canReadAllRecords'] === true ? { canReadAllRecords: true } : {}),
    });
  }
  const records: DoorRecordSpec[] = [];
  if (raw['records'] !== undefined) {
    if (!Array.isArray(raw['records'])) return 'records must be an array';
    for (const r of raw['records']) {
      if (!isRecord(r) || typeof r['id'] !== 'string' || typeof r['ownerActorId'] !== 'string') return 'each record needs string id and ownerActorId';
      const params = stringRecord(r['params']), canaries = stringRecord(r['canaries']);
      if (params === null || canaries === null) return `record ${r['id']} params and canaries must be string maps`;
      records.push({ id: r['id'], ownerActorId: r['ownerActorId'], params, canaries });
    }
  }
  const spoiledAuth: DoorSpoiledAuth[] = [];
  if (raw['spoiledAuth'] !== undefined) {
    if (!Array.isArray(raw['spoiledAuth'])) return 'spoiledAuth must be an array';
    for (const s of raw['spoiledAuth']) {
      if (!isRecord(s) || typeof s['id'] !== 'string') return 'each spoiledAuth needs string id';
      const headers = stringRecord(s['headers']);
      if (headers === null) return `spoiledAuth ${s['id']} headers must be a string map`;
      spoiledAuth.push({ id: s['id'], headers });
    }
  }
  const openapi = isRecord(raw['openapi']) ? raw['openapi'] : undefined;
  if (openapi === undefined) return 'CLI JSON config requires an "openapi" 3.1 document (produced by exportOpenApi)';
  return {
    origin, openapi, roles, actors, records, spoiledAuth,
    ...(typeof raw['healthPath'] === 'string' ? { healthPath: raw['healthPath'] } : {}),
    ...(typeof raw['oversizeBytes'] === 'number' ? { oversizeBytes: raw['oversizeBytes'] } : {}),
    ...(typeof raw['runTimeoutMs'] === 'number' ? { runTimeoutMs: raw['runTimeoutMs'] } : {}),
  };
}

export async function runDoorTesterCli(argv: readonly string[]): Promise<number> {
  if (argv[0] === '--contracts') return (await import('../route-contracts.ts')).verifyRoutes(argv.slice(1));
  if (argv.includes('--help')) { process.stdout.write(USAGE); return 0; }
  const val = (k: string): string | undefined => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
  const cfgPath = val('--config');
  if (cfgPath === undefined || cfgPath === '') { process.stderr.write(`--config is required\n${USAGE}`); return 2; }
  const abs = resolve(cfgPath);
  if (!existsSync(abs)) { process.stderr.write(`siso-door-tester: config not found: ${abs}\n`); return 2; }
  let raw: unknown;
  try { raw = parseJson(readFileSync(abs, 'utf8')); } catch (err: unknown) {
    process.stderr.write(`siso-door-tester: invalid JSON: ${err instanceof Error ? err.message : String(err)}\n`); return 2;
  }
  const timeoutRaw = val('--run-timeout-ms');
  const runTimeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
  if (runTimeoutMs !== undefined && (!Number.isInteger(runTimeoutMs) || runTimeoutMs < 1)) {
    process.stderr.write(`siso-door-tester: --run-timeout-ms must be a positive integer\n`); return 2;
  }
  const spec = parseSpec(raw, val('--origin'));
  if (typeof spec === 'string') { process.stderr.write(`siso-door-tester: invalid spec: ${spec}\n`); return 2; }
  const finalSpec = runTimeoutMs === undefined ? spec : { ...spec, runTimeoutMs };
  try { assertLoopbackOrigin(finalSpec.origin); } catch (err: unknown) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); return 2;
  }
  const report = await runDoorTester(finalSpec);
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : formatDoorReport(report));
  return report.verdict === 'CLEAN' ? 0 : 1;
}

if (import.meta.main) process.exitCode = await runDoorTesterCli(process.argv.slice(2));
