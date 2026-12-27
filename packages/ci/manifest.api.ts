import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isoDay } from '../contract/contract.api.ts';
import { inputDigester, manifestContext, readCiSigner, verifyManifestV2 } from '../testloop/manifest.api.ts';
import type { TracedAction } from '../testloop/index.ts';

export async function manifestMain(verb: 'verify' | 'prove-trunk', args: readonly string[], repo: string,
  env: NodeJS.ProcessEnv, out: (s: string) => void): Promise<number> {
  const str = { type: 'string' } as const;
  const { values: v, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    repo: str, manifest: str, 'signer-pub': str, 'signing-key-file': str, 'service-digest': str, 'trunk-sha': str,
    'service-daemon': str, 'service-env': str, today: str, id: str, kid: str,
  } });
  const root = realpathSync(v.repo ?? repo);
  const today = v.today ?? new Date().toISOString().slice(0, 10);
  if (isoDay(today) === null) throw new Error('expected --today YYYY-MM-DD');
  const head = () => execFileSync('git', ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
  const expected = v['trunk-sha'] ?? env['SISO_CI_TRUNK_SHA'] ?? (verb === 'prove-trunk' ? env['GITHUB_SHA'] : undefined);
  const trunk = verb === 'prove-trunk' ? head() : expected ?? head();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(trunk) || (expected && trunk !== expected)) throw new Error('invalid trunk commit');
  const ctx = manifestContext(root, trunk, today, v['service-digest'], v.id);
  if (verb === 'verify') {
    const signer = readCiSigner(v['signer-pub'] ?? '');
    if (!v.manifest || !signer) throw new Error('verify needs --manifest FILE --signer-pub FILE');
    const raw = readFileSync(v.manifest);
    const plan = verifyManifestV2(raw, signer, ctx, Date.now(), inputDigester(root));
    if (!plan) { out(JSON.stringify({ ok: false, reason: 'invalid manifest or context' }) + '\n'); return 1; }
    const hits = new Set(plan.hits);
    out(JSON.stringify(positionals.length ? {
      hits: positionals.filter(f => hits.has(f)), misses: positionals.filter(f => !hits.has(f)),
    } : plan) + '\n');
    return 0;
  }
  const { publishTrunkManifest, requireTrunkSigner, runSuite } = await import('../testloop/index.ts');
  const signing = { ...env };
  if (v['signing-key-file']) signing['SISO_CI_SIGNING_KEY_FILE'] = v['signing-key-file'];
  if (v.kid) signing['SISO_CI_SIGNER_KID'] = v.kid;
  requireTrunkSigner(signing);
  if (v['service-daemon'] && !v['service-digest']) throw new Error('daemon proofs need --service-digest');
  const actions = new Map<string, TracedAction>();
  const result = await runSuite({
    root, files: positionals, mode: 'cold', isolation: 'process', concurrency: 4, changed: false, base: 'HEAD', timeoutMs: 600_000, trace: 'on',
    ...(v['service-daemon'] ? { serviceDaemon: v['service-daemon'] } : {}),
    ...(v['service-env'] ? { serviceEnv: v['service-env'] } : {}),
    ...(ctx.serviceDigest ? { serviceDigest: ctx.serviceDigest } : {}),
    collectTrace: (name, action) => actions.set(name, action),
  });
  if (!result.ok || head() !== trunk) throw new Error('trunk changed or tests failed');
  const raw = publishTrunkManifest(ctx, Object.fromEntries(actions), signing);
  const file = resolve(v.manifest ?? join(root, '.out', 'ci-manifest.json'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, raw);
  out(JSON.stringify({ manifest: file, signed: actions.size, unshared: result.files.filter(r => !actions.has(r.file)).map(r => r.file) }) + '\n');
  return 0;
}
