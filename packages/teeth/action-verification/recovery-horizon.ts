import { proof, validId, type VerificationProof } from './solver.ts';

export const RECOVERY_OBJECTS = Object.freeze([
  'code', 'config', 'secrets', 'schema', 'data', 'donorRevision', 'route', 'connectorCredentials',
] as const);
export type RecoveryObject = typeof RECOVERY_OBJECTS[number];

export interface RecoveryManifest {
  readonly maxRecoverySeconds: number;
  readonly supportSeconds: number;
  readonly windows: Readonly<Record<RecoveryObject, number>>;
  readonly runtimeOwner: string;
  readonly stateFence: { readonly boundary: string; readonly writers: readonly string[] };
  readonly rollback: {
    readonly action: string;
    readonly receiptId: string;
    readonly verified: boolean;
    readonly durationSeconds: number;
  };
  readonly healthProbe: { readonly id: string; readonly timeoutSeconds: number };
}

function seconds(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The caller supplies the recovery budget independently of the deployment. All windows are in seconds. */
export function verifyRecovery(manifest: RecoveryManifest, limitSeconds: number): VerificationProof {
  if (!manifest || !seconds(limitSeconds)) return proof(['recovery.policy']);
  const { maxRecoverySeconds, supportSeconds, windows, rollback, runtimeOwner, stateFence, healthProbe } = manifest;
  const failures: string[] = [];
  if (!seconds(maxRecoverySeconds) || maxRecoverySeconds > limitSeconds) failures.push('maxRecoverySeconds');
  if (!seconds(supportSeconds)) failures.push('supportSeconds');
  if (!validId(runtimeOwner)) failures.push('runtimeOwner');
  if (!validId(stateFence?.boundary) || !Array.isArray(stateFence.writers)
    || stateFence.writers.length !== 1 || stateFence.writers[0] !== runtimeOwner) failures.push('stateFence');
  if (!validId(rollback?.action) || rollback.verified !== true || !validId(rollback.receiptId)
    || !seconds(rollback.durationSeconds)) failures.push('rollback');
  if (!validId(healthProbe?.id) || !seconds(healthProbe.timeoutSeconds)) failures.push('healthProbe');
  // A restore is complete only after the probe confirms health.
  if (seconds(rollback?.durationSeconds) && seconds(healthProbe?.timeoutSeconds)
    && rollback.durationSeconds + healthProbe.timeoutSeconds > maxRecoverySeconds) failures.push('recovery.duration');

  for (const object of RECOVERY_OBJECTS) {
    const window = windows?.[object];
    if (!seconds(window) || window < supportSeconds || window < maxRecoverySeconds) failures.push('window.' + object);
  }
  return proof(failures);
}
