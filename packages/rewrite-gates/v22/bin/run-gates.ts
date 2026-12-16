// Runs the four structural gates read-only against a repo:
//   node bin/run-gates.ts --repo DIR --config gates.json [--json] [--report-only]
// gates.json: { "orphanMigrations": {roots, allow}, "schemaKeyAlign": {migrationRoots, externalTables},
//               "systemd": {liveMarkers, execRoots, healthPaths}, "routeWire": {clientRoots, serverRoots, manifests,
//               ignorePrefixes} }. A missing section skips that gate. Exit 1 on any hard finding unless --report-only.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_SYSTEMD_OPTIONS, checkOrphanMigrationsAt, checkRouteWireAt, checkSchemaKeyAlignAt, checkSystemdContractAt, formatReport, isRecord,
} from '../gates/index.ts';
import type { GateReport } from '../gates/index.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function strings(part: Record<string, unknown>, key: string, fallback: readonly string[] = []): string[] {
  const v = part[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [...fallback];
}

function stringMap(part: Record<string, unknown>, key: string): Record<string, string> {
  const v = part[key];
  if (!isRecord(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function section(config: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = config[key];
  return isRecord(v) ? v : undefined;
}

const repo = resolve(arg('--repo') ?? '.');
const configPath = arg('--config');
const parsed: unknown = configPath === undefined ? {} : JSON.parse(readFileSync(configPath, 'utf8'));
const config = isRecord(parsed) ? parsed : {};
const reports: GateReport[] = [];

const om = section(config, 'orphanMigrations');
if (om !== undefined) reports.push(checkOrphanMigrationsAt(repo, { roots: strings(om, 'roots'), allow: strings(om, 'allow') }));
const sk = section(config, 'schemaKeyAlign');
if (sk !== undefined) {
  reports.push(checkSchemaKeyAlignAt(repo, { migrationRoots: strings(sk, 'migrationRoots'), externalTables: strings(sk, 'externalTables') }));
}
const sd = section(config, 'systemd');
if (sd !== undefined) {
  reports.push(checkSystemdContractAt(repo, {
    liveMarkers: strings(sd, 'liveMarkers', DEFAULT_SYSTEMD_OPTIONS.liveMarkers),
    execRoots: stringMap(sd, 'execRoots'),
    healthPaths: strings(sd, 'healthPaths', DEFAULT_SYSTEMD_OPTIONS.healthPaths),
  }));
}
const rw = section(config, 'routeWire');
if (rw !== undefined) {
  reports.push(checkRouteWireAt(repo, {
    clientRoots: strings(rw, 'clientRoots'),
    serverRoots: strings(rw, 'serverRoots'),
    manifests: strings(rw, 'manifests'),
    ignorePrefixes: strings(rw, 'ignorePrefixes'),
  }));
}

if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
else process.stdout.write(`${reports.map(formatReport).join('\n')}\n`);
if (!process.argv.includes('--report-only') && reports.some((r) => !r.ok)) process.exitCode = 1;
