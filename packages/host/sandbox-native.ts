// Linux Landlock launcher. Callers grant executable and runtime paths explicitly.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { resolveNativeBinary, type NativeOptions } from './native-bin.api.ts';
import { findOnPath } from './tool-probe.ts';

export interface SandboxPolicy {
  readonly ro?: readonly string[];
  readonly rw?: readonly string[];
  readonly denyNet?: boolean;
  readonly allowTcpPorts?: readonly number[];
  readonly envClear?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly chdir?: string;
  readonly timeoutMs?: number;
}

export interface SandboxResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The named binary, or else a build in CARGO_TARGET_DIR, one on PATH, the one `siso hydrate-native` keeps in the cache, or this
 *  checkout's own build. A cached one whose bytes are not the pinned ones throws: it must not pass for one that is absent. */
export function findSandboxBinary(env: NodeJS.ProcessEnv = process.env, options: Pick<NativeOptions, 'cacheDir' | 'repoRoot'> = {}): string | null {
  const override = env['SISO_SANDBOX_BIN'];
  if (override !== undefined) return findOnPath(resolve(override));
  const target = env['CARGO_TARGET_DIR'];
  return (target && findOnPath(resolve(target, 'release/siso-sandbox'))) || findOnPath('siso-sandbox', env['PATH'] ?? '')
    || resolveNativeBinary('siso-sandbox', { ...options, env });
}

function failed(reason: string): SandboxResult {
  return { status: 78, stdout: '', stderr: JSON.stringify({ schema: 'siso.sandbox-error/1', reason }) };
}

function invoke(binary: string | null, args: string[]): SandboxResult {
  if (!binary) return failed('missing-binary');
  const timeout = args[0] === '--probe-json' ? 5_000 : undefined;
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout });
  if (result.error || result.status === null) return failed('launcher-failed');
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function probeSandbox(binary = findSandboxBinary()) {
  const result = invoke(binary, ['--probe-json']);
  const unavailable = { ready: false, landlock_abi: 0, seccomp_net_deny: false, reason: 'probe-failed' };
  if (result.status !== 0) return unavailable;
  try {
    const v = parseJson(result.stdout);
    if (!isRecord(v) || v['schema'] !== 'siso.sandbox-probe/1') return unavailable;
    const abi = v['landlock_abi'];
    const net = v['seccomp_net_deny'] === true;
    if (typeof abi !== 'number' || !Number.isSafeInteger(abi)) return unavailable;
    return {
      schema: v['schema'], os: v['os'], arch: v['arch'], landlock_abi: abi, seccomp_net_deny: net,
      ready: v['ready'] === true && v['os'] === 'linux' && abi > 0 && net, reason: v['reason'],
    };
  } catch { return unavailable; }
}

export function runSandboxed(command: readonly string[], policy: SandboxPolicy, binary = findSandboxBinary()): SandboxResult {
  const args: string[] = [];
  for (const path of policy.ro ?? []) args.push('--ro', path);
  for (const path of policy.rw ?? []) args.push('--rw', path);
  if (policy.denyNet) args.push('--deny-net');
  for (const port of policy.allowTcpPorts ?? []) args.push('--allow-tcp-port', String(port));
  if (policy.envClear) args.push('--env-clear');
  for (const [key, value] of Object.entries(policy.env ?? {})) {
    if (!key || key.includes('=')) return failed('invalid-env');
    args.push('--env', key + '=' + value);
  }
  if (policy.chdir !== undefined) args.push('--chdir', policy.chdir);
  if (policy.timeoutMs !== undefined) args.push('--timeout-ms', String(policy.timeoutMs));
  return invoke(binary, [...args, '--', ...command]);
}
