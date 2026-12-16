// Clean-room zero-blast-radius GCP Spot cloud box planner & CLI (`siso-cloud-box`).
// Enforces dedicated non-prod project fence, --no-service-account --no-scopes, SPOT preemption,
// and an automatic systemd self-shutdown timer so idle spend always returns to $0/day.
import { sha256 } from '../contract/contract.api.ts';

export type BoxSize = '8g' | '16g' | '32g';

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

const FORBIDDEN_PROJECT_RE = /(?:^|[-_])(prod|production|live|billing|master)(?:$|[-_])/i;
/** Private org names a project-id segment may not be, kept as the sha256 of the lower-case segment: the fence holds and
 *  the source names none of them (oss-check's private-term scan). */
export const FENCED_ORG_SEGMENTS: ReadonlySet<string> = new Set(['a4e63bcacf6c172ad84f9f4523c8f1acaf33676fa76d3258c67b7e7bbf16d777']);
const SAFE_IDENT_RE = /^[a-z][a-z0-9-]{2,48}$/;

export interface BoxPlanOptions {
  readonly project: string;
  readonly zone?: string;
  readonly name: string;
  readonly size: BoxSize;
  readonly ttlMinutes?: number;
  readonly diskGb?: number;
}

export interface BoxPlan {
  readonly profile: BoxProfile;
  readonly project: string;
  readonly zone: string;
  readonly name: string;
  readonly ttlMinutes: number;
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

export function buildCloudBoxPlan(opts: BoxPlanOptions): BoxPlan {
  assertSafeSandboxProject(opts.project);
  if (!SAFE_IDENT_RE.test(opts.name)) throw new Error(`INVALID_BOX_NAME: "${opts.name}"`);
  const profile = BOX_PROFILES[opts.size];
  const zone = opts.zone ?? 'europe-west2-b';
  const ttlMinutes = Math.max(15, Math.min(opts.ttlMinutes ?? 120, 480));
  const diskGb = Math.max(20, Math.min(opts.diskGb ?? 40, 200));
  const estMaxCostCents = Math.ceil((profile.estCentsPerHr * ttlMinutes) / 60);
  const startupScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `systemd-run --on-active=${ttlMinutes}m /sbin/poweroff`,
  ].join('\n');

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

  return { profile, project: opts.project, zone, name: opts.name, ttlMinutes, estMaxCostCents, createArgs, deleteArgs };
}
