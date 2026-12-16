import { canPublishProof, readCiSigningKey } from './proof-envelope.ts';
import { mintManifestV2, signManifestV2, type ManifestContext, type TracedAction } from './manifest.ts';

export function requireTrunkSigner(env: NodeJS.ProcessEnv) {
  if ([process.env, env].some(e => e['GITHUB_EVENT_NAME']?.startsWith('pull_request'))) throw new Error('PR is read-only');
  if (env['SISO_CI_PROOF_WRITE'] === '0' || env['SISO_CI_PROOF_WRITE'] === 'false') throw new Error('write-disabled');
  if (env['GITHUB_ACTIONS'] === 'true' || env['GITHUB_EVENT_NAME']) {
    const policy = canPublishProof(env);
    if (!policy.allowed) throw new Error(policy.reason);
  }
  const key = readCiSigningKey(env);
  if (!key) throw new Error('missing trunk signing key');
  return key;
}

export function publishTrunkManifest(ctx: ManifestContext, actions: Readonly<Record<string, TracedAction>>, env = process.env): Buffer {
  const key = requireTrunkSigner(env);
  if (!Object.keys(actions).length) throw new Error('no shareable kernel-traced actions');
  const manifest = mintManifestV2(ctx, env['SISO_CI_SIGNER_KID'] ?? 'ci-1', actions, Date.now());
  return signManifestV2(manifest, key);
}
