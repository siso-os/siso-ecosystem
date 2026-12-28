// Clean-room zero-blast-radius GCP Spot cloud box planner & CLI (`siso-cloud-box`).
// Enforces dedicated non-prod project fence, --no-service-account --no-scopes, SPOT preemption,
// and an automatic systemd self-shutdown timer so idle spend always returns to $0/day.
import { sha256 } from '../contract/contract.api.ts';

export type BoxSize = '8g' | '16g' | '32g';
export type BoxNetworkMode = 'nat' | 'standard-ip';

export interface BoxProfile {
  readonly size: BoxSize;
  readonly machineType: string;
  readonly vcpu: number;
  readonly ramGb: number;
  readonly estCentsPerHr: number;
}

export const BOX_PROFILES: Readonly<Record<BoxSize, BoxProfile>> = {
  '8g': { size: '8g', machineType: 'e2-standard-2', vcpu: 2, ramGb: 8, estCentsPerHr: 3 },
  '16g': { size: '16g', machineType: 'e2-standard-4', vcpu: 4, ramGb: 16, estCentsPerHr: 6 },
  '32g': { size: '32g', machineType: 't2d-standard-8', vcpu: 8, ramGb: 32, estCentsPerHr: 14 },
};

/** Bounds for GCP compute-level --max-run-duration (1 minute to 24 hours). */
export const MAX_RUN_DURATION_MIN_MINUTES = 1;
export const MAX_RUN_DURATION_MAX_MINUTES = 1440;

const FORBIDDEN_PROJECT_RE = /(?:^|[-_])(prod|production|live|billing|master)(?:$|[-_])/i;
/** Private org names a project-id segment may not be, kept as the sha256 of the lower-case segment: the fence holds and
 *  the source names none of them (oss-check's private-term scan). */
export const FENCED_ORG_SEGMENTS: ReadonlySet<string> = new Set(['a4e63bcacf6c172ad84f9f4523c8f1acaf33676fa76d3258c67b7e7bbf16d777']);
const SAFE_IDENT_RE = /^[a-z][a-z0-9-]{2,48}$/;
/** RFC 1035 GCP subnet identifier (1..63 lowercase alphanumeric or hyphen; no leading/trailing hyphen or commas). */
const SAFE_SUBNET_RE = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface BoxPlanOptions {
  readonly project: string;
  readonly zone?: string;
  readonly name: string;
  readonly size: BoxSize;
  readonly ttlMinutes?: number;
  readonly diskGb?: number;
  /** 'nat' (default) emits --no-address; 'standard-ip' attaches a STANDARD ephemeral IP to avoid Cloud NAT per-GB fees. */
  readonly networkMode?: BoxNetworkMode;
  /** VPC subnet identifier (default 'default'); validated against RFC 1035 to block flag injection. */
  readonly subnet?: string;
  /** Optional GCP compute-level hard cap (minutes) emitted as --max-run-duration=<N>s alongside DELETE and systemd TTL. */
  readonly maxRunDurationMinutes?: number;
}

export interface BoxPlan {
  readonly profile: BoxProfile;
  readonly project: string;
  readonly zone: string;
  readonly name: string;
  readonly ttlMinutes: number;
  readonly networkMode: BoxNetworkMode;
  readonly subnet: string;
  readonly maxRunDurationSeconds: number | null;
  readonly estMaxCostCents: number;
  readonly createArgs: readonly string[];
  readonly deleteArgs: readonly string[];
}

export function assertSafeSandboxProject(project: string, fenced: ReadonlySet<string> = FENCED_ORG_SEGMENTS): void {
  if (!SAFE_IDENT_RE.test(project)) throw new Error(`INVALID_GCP_PROJECT: "${project}" must match ${SAFE_IDENT_RE.source}`);
  if (project.split(/[-_]/).some((s) => fenced.has(sha256(s.toLowerCase())))) {
    throw new Error(`FORBIDDEN_PROJECT_FENCE: "${project}" belongs to a fenced org; use a dedicated sandbox project`);
  }
  if (FORBIDDEN_PROJECT_RE.test(project)) {
    throw new Error(`FORBIDDEN_PROJECT_FENCE: "${project}" looks like a production or fenced project; use a dedicated sandbox project`);
  }
}

export function assertSafeSubnet(subnet: string): void {
  if (!SAFE_SUBNET_RE.test(subnet)) {
    throw new Error(`INVALID_GCP_SUBNET: "${subnet}" must match ${SAFE_SUBNET_RE.source}`);
  }
}

export function buildCloudBoxPlan(opts: BoxPlanOptions): BoxPlan {
  assertSafeSandboxProject(opts.project);
  if (!SAFE_IDENT_RE.test(opts.name)) throw new Error(`INVALID_BOX_NAME: "${opts.name}"`);
  const networkMode: BoxNetworkMode = opts.networkMode ?? 'nat';
  if (networkMode !== 'nat' && networkMode !== 'standard-ip') {
    throw new Error(`INVALID_NETWORK_MODE: "${String(networkMode)}" must be "nat" or "standard-ip"`);
  }
  const subnet = opts.subnet ?? 'default';
  assertSafeSubnet(subnet);
  if (
    opts.maxRunDurationMinutes !== undefined
    && (
      !Number.isInteger(opts.maxRunDurationMinutes)
      || opts.maxRunDurationMinutes < MAX_RUN_DURATION_MIN_MINUTES
      || opts.maxRunDurationMinutes > MAX_RUN_DURATION_MAX_MINUTES
    )
  ) {
    throw new Error(
      `INVALID_MAX_RUN_DURATION: ${String(opts.maxRunDurationMinutes)} must be an integer in `
      + `[${MAX_RUN_DURATION_MIN_MINUTES}, ${MAX_RUN_DURATION_MAX_MINUTES}] minutes`,
    );
  }
  const profile = BOX_PROFILES[opts.size];
  const zone = opts.zone ?? 'europe-west2-b';
  const ttlMinutes = Math.max(15, Math.min(opts.ttlMinutes ?? 120, 480));
  const diskGb = Math.max(20, Math.min(opts.diskGb ?? 40, 200));
  const maxRunDurationSeconds = opts.maxRunDurationMinutes !== undefined ? opts.maxRunDurationMinutes * 60 : null;
  const worstCaseMinutes = opts.maxRunDurationMinutes !== undefined
    ? Math.max(ttlMinutes, opts.maxRunDurationMinutes)
    : ttlMinutes;
  const estMaxCostCents = Math.ceil((profile.estCentsPerHr * worstCaseMinutes) / 60);
  const startupScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `systemd-run --on-active=${ttlMinutes}m /sbin/poweroff`,
  ].join('\n');

  const networkArgs: readonly string[] = networkMode === 'standard-ip'
    ? [`--network-interface=network-tier=STANDARD,subnet=${subnet}`]
    : ['--no-address'];
  const maxRunArgs: readonly string[] = maxRunDurationSeconds !== null
    ? [`--max-run-duration=${maxRunDurationSeconds}s`]
    : [];

  const createArgs: readonly string[] = [
    'compute',
    'instances',
    'create',
    opts.name,
    `--project=${opts.project}`,
    `--zone=${zone}`,
    `--machine-type=${profile.machineType}`,
    '--provisioning-model=SPOT',
    '--instance-termination-action=DELETE',
    ...maxRunArgs,
    ...networkArgs,
    '--no-service-account',
    '--no-scopes',
    `--boot-disk-size=${diskGb}GB`,
    '--boot-disk-type=pd-balanced',
    '--image-family=debian-12',
    '--image-project=debian-cloud',
    '--labels=managed-by=siso-cloud-box,ephemeral=true',
    `--metadata=startup-script=${startupScript}`,
  ];

  const deleteArgs: readonly string[] = [
    'compute',
    'instances',
    'delete',
    opts.name,
    `--project=${opts.project}`,
    `--zone=${zone}`,
    '--quiet',
  ];

  return {
    profile,
    project: opts.project,
    zone,
    name: opts.name,
    ttlMinutes,
    networkMode,
    subnet,
    maxRunDurationSeconds,
    estMaxCostCents,
    createArgs,
    deleteArgs,
  };
}
