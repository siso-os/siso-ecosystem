// Audit changed-mode decisions with fresh executions. A failed sample is a failed suite.
import { join } from 'node:path';
import { writeFileWhole } from '../contract/contract.api.ts';
import { readJson } from './parse.ts';
import { sha256 } from './state.ts';
import { readSymbolMap, type SymbolMap } from './symbol-select.ts';

export function auditTurn(dir: string, readOnly: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const run = Number(env['GITHUB_RUN_NUMBER']);
  if (join(dir, '../..') === env['GITHUB_WORKSPACE'] && Number.isSafeInteger(run) && run > 0) return run;
  const path = join(dir, 'selection-turn.json');
  const old = readJson(path);
  const turn = typeof old === 'number' && Number.isSafeInteger(old) && old >= 0 ? old + 1 : 1;
  if (!readOnly) writeFileWhole(path, String(turn));
  return turn;
}

export function symbolRecording(root: string, warn: (line: string) => void = line => { process.stderr.write(line); }): SymbolMap | null {
  try {
    const map = readSymbolMap(join(root, '.out', 'symbol-select', 'symbol-map.json'));
    if (map?.node === process.version && Object.values(map.cover).every(group =>
      Object.values(group).every(e => e.r.length && e.r.every(([lo, hi]) => lo > 0 && lo <= hi)))) return map;
  } catch { warn('siso-test: unreadable symbol map, using graph selection\n'); return null; }
  warn('siso-test: missing, invalid or incompatible symbol map, using graph selection\n');
  return null;
}

export function shadow(file: string, turn: number): boolean {
  return Number.parseInt(sha256(`${turn}\0${file}`).slice(0, 8), 16) % 20 === 0;
}
