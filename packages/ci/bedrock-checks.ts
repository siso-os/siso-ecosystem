// Compatibility profile for repositories using the built-in Bedrock commands.
import { basename } from 'node:path';
import { sameArgs } from './static-cache-observed.ts';

export const BEDROCK_SIBLINGS = ['siso-ecosystem', 'siso-bedrock'];
const isNodeBinary = (cmd: string): boolean => /^node(?:\d+(?:\.\d+)*)?(?:\.exe)?$/.test(basename(cmd));

export function bedrockCheckId(cmd: string, args: readonly string[]): string | null {
  if (!isNodeBinary(cmd)) return null;
  const [entry = '', ...rest] = args;
  if (entry.endsWith('/bin/siso-doc-gc.ts') || entry === 'bin/siso-doc-gc.ts') return 'doc-gc';
  if (entry.endsWith('/packages/gates/bin/siso-gates.ts') || entry === 'packages/gates/bin/siso-gates.ts') {
    return rest.includes('--changed') ? null : 'siso-gates';
  }
  if (entry.endsWith('/packages/ci/wildcard-barrel.ts') || entry === 'packages/ci/wildcard-barrel.ts') {
    return rest.includes('--changed') ? null : 'wildcard-barrels';
  }
  if (entry === '.agents/siso-kit.ts' && sameArgs(rest, ['doctor', '.'])) return 'kit-doctor';
  return null;
}
