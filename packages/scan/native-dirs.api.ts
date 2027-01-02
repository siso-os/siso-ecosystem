// Where hydrated native binaries are kept. Every lookup asks here, so that no two of them disagree about a machine.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const given = (dir: string | undefined): readonly string[] => (dir === undefined || dir === '' ? [] : [resolve(dir)]);

/** SISO_ECOSYSTEM_NATIVE_DIR, when it is set: the folder a host keeps Bedrock's own binaries in. */
export const ecosystemNativeDir = (env: NodeJS.ProcessEnv): readonly string[] => given(env['SISO_ECOSYSTEM_NATIVE_DIR']);

/**
 * The folders to look in, first one first. SISO_ECOSYSTEM_NATIVE_DIR is before the older SISO_NATIVE_BIN_DIR, because hosts also point that
 * one at binaries of other programs. SISO_NATIVE_BIN_DIR still takes the place of `defaults`, the caches of this machine.
 */
export function nativeBinDirs(env: NodeJS.ProcessEnv, defaults?: readonly string[]): readonly string[] {
  const named = given(env['SISO_NATIVE_BIN_DIR']);
  const caches = named.length > 0 ? named : defaults ?? [join(homedir(), '.cache/siso-ecosystem/bin')];
  return [...new Set([...ecosystemNativeDir(env), ...caches])];
}
