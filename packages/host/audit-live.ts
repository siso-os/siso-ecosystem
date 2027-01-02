// Audit OS orchestrator & CLI entrypoint (`siso audit live`).
// Strictly read-only across all 6 layers, fail-closed exit codes (0=ok, 1=red/strict-warn, 2=usage, 4=unreachable).
import { readFileSync } from 'node:fs';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { diffLiveAuditReceipts, evaluateLiveAudit, formatLiveAuditTable } from './audit-live-eval.ts';
import { collectLiveSnapshots, type ProbeRuntimeOptions } from './audit-live-probe.ts';
import { SAMPLE_LIVE_ESTATE_MANIFEST } from './audit-live.sample.ts';
import {
  LIVE_AUDIT_SCHEMA, parseLiveAuditManifest,
  type EdgeProbeSnapshot, type HostProbeSnapshot, type LiveAuditDiff, type LiveAuditManifest, type LiveAuditReceipt,
} from './audit-live-types.ts';

export const LIVE_AUDIT_USAGE = `usage: siso audit live --manifest <estate.json> [--host <name|all>] [--json] [--diff <prev.json>] [--strict]
       siso audit live --sample
  --manifest FILE   Estate manifest (schema: siso.live-estate/1)
  --sample          Print a generic redacted siso.live-estate/1 manifest template
  --host NAME|all   Filter to one host alias or 'all' (default: all)
  --json            Emit redacted siso.live-audit/1 JSON receipt
  --diff FILE       Compare against a prior siso.live-audit/1 JSON receipt
  --strict          Exit 1 on AMBER warnings as well as RED failures
Exit codes: 0=ok, 1=RED (or AMBER with --strict), 2=usage/manifest error, 4=BLOCK_HOST_UNREACHABLE\n`;

export interface LiveAuditCliOptions {
  readonly manifestPath: string;
  readonly hostFilter: string;
  readonly json: boolean;
  readonly diffPath: string | null;
  readonly strict: boolean;
  readonly sample: boolean;
  readonly help: boolean;
}

export interface LiveAuditDeps {
  readonly collect?: (
    manifest: LiveAuditManifest,
    nowMs: number,
    opts?: ProbeRuntimeOptions,
  ) => Promise<{ readonly hosts: readonly HostProbeSnapshot[]; readonly edge: readonly EdgeProbeSnapshot[] }>;
  readonly nowMs?: number;
  readonly probeOptions?: ProbeRuntimeOptions;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
}

export function parseLiveAuditArgs(argv: readonly string[]): LiveAuditCliOptions {
  let manifestPath = '';
  let hostFilter = 'all';
  let json = false;
  let diffPath: string | null = null;
  let strict = false;
  let sample = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--sample') {
      sample = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--manifest') {
      const next = argv[++i];
      if (!next) throw new Error('missing value for --manifest');
      manifestPath = next;
    } else if (arg === '--host') {
      const next = argv[++i];
      if (!next) throw new Error('missing value for --host');
      hostFilter = next;
    } else if (arg === '--diff') {
      const next = argv[++i];
      if (!next) throw new Error('missing value for --diff');
      diffPath = next;
    } else {
      throw new Error(`unknown flag: ${String(arg)}`);
    }
  }
  return { manifestPath, hostFilter, json, diffPath, strict, sample, help };
}

export function filterManifestByHost(manifest: LiveAuditManifest, hostFilter: string): LiveAuditManifest {
  if (!hostFilter || hostFilter === 'all') return manifest;
  const hosts = manifest.hosts.filter((h) => h.name === hostFilter);
  if (hosts.length === 0) {
    const names = manifest.hosts.map((h) => h.name).join(', ');
    throw new Error(`host "${hostFilter}" not found in manifest (available: ${names || 'none'})`);
  }
  return { ...manifest, hosts, edge: [] };
}

function parsePriorReceipt(raw: unknown): LiveAuditReceipt {
  if (!isRecord(raw) || raw['schema'] !== LIVE_AUDIT_SCHEMA || !Array.isArray(raw['findings'])) {
    throw new Error(`--diff file must be a valid ${LIVE_AUDIT_SCHEMA} receipt`);
  }
  const status = raw['status'];
  if (status !== 'RED' && status !== 'AMBER' && status !== 'GREEN') {
    throw new Error('--diff receipt has invalid status');
  }
  const auditedAt = typeof raw['auditedAt'] === 'string' ? raw['auditedAt'] : '';
  const estate = typeof raw['estate'] === 'string' ? raw['estate'] : '';
  const digestSha256 = typeof raw['digestSha256'] === 'string' ? raw['digestSha256'] : '';
  const strField = (v: unknown): string => (typeof v === 'string' ? v : '');
  const findings = raw['findings'].filter(isRecord).map((f) => ({
    id: strField(f['id']),
    target: strField(f['target']),
    layer: (typeof f['layer'] === 'number' ? f['layer'] : 1) as 1 | 2 | 3 | 4 | 5 | 6,
    severity: f['severity'] === 'fail' ? ('fail' as const) : ('warn' as const),
    code: strField(f['code']),
    detail: strField(f['detail']),
  }));
  return {
    schema: LIVE_AUDIT_SCHEMA,
    estate,
    auditedAt,
    status,
    unreachableHosts: [],
    summary: { hostsChecked: 0, edgeChecked: 0, failCount: 0, warnCount: 0 },
    hosts: [],
    edge: [],
    findings,
    digestSha256,
  };
}

export function exitCodeForReceipt(receipt: LiveAuditReceipt, strict: boolean): 0 | 1 | 4 {
  if (receipt.unreachableHosts.length > 0) return 4;
  if (receipt.status === 'RED') return 1;
  if (strict && receipt.status === 'AMBER') return 1;
  return 0;
}

export async function runLiveAudit(
  manifest: LiveAuditManifest,
  deps: LiveAuditDeps = {},
): Promise<LiveAuditReceipt> {
  const nowMs = deps.nowMs ?? Date.now();
  const collector = deps.collect
    ?? ((m, now, opts) => collectLiveSnapshots(m.hosts, m.edge, now, opts));
  const { hosts, edge } = await collector(manifest, nowMs, deps.probeOptions);
  return evaluateLiveAudit(manifest, hosts, edge, nowMs);
}

export async function runLiveAuditCli(argv: readonly string[], deps: LiveAuditDeps = {}): Promise<number> {
  const out = deps.writeOut ?? ((text: string) => { process.stdout.write(text); });
  const err = deps.writeErr ?? ((text: string) => { process.stderr.write(text); });
  try {
    const opts = parseLiveAuditArgs(argv);
    if (opts.help) {
      out(LIVE_AUDIT_USAGE);
      return 0;
    }
    if (opts.sample) {
      out(`${JSON.stringify(SAMPLE_LIVE_ESTATE_MANIFEST, null, 2)}\n`);
      return 0;
    }
    if (!opts.manifestPath) {
      err(`siso audit live: missing --manifest\n${LIVE_AUDIT_USAGE}`);
      return 2;
    }
    const manifest = filterManifestByHost(
      parseLiveAuditManifest(parseJson(readFileSync(opts.manifestPath, 'utf8'))),
      opts.hostFilter,
    );
    const receipt = await runLiveAudit(manifest, deps);
    let diff: LiveAuditDiff | undefined;
    if (opts.diffPath) {
      const prev = parsePriorReceipt(parseJson(readFileSync(opts.diffPath, 'utf8')));
      diff = diffLiveAuditReceipts(prev, receipt);
    }
    if (opts.json) {
      const payload = diff ? { ...receipt, diff } : receipt;
      out(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      out(formatLiveAuditTable(receipt, diff));
    }
    return exitCodeForReceipt(receipt, opts.strict);
  } catch (e) {
    err(`siso audit live: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
