// Test helpers: throwaway directories under the OS temp folder, removed by the caller's after() hook.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GateReport } from './types.ts';

export function tempTree(files: Readonly<Record<string, string>>): { readonly dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'gate-pack-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function codes(r: GateReport): string[] {
  return r.findings.map((f) => f.code).toSorted();
}
