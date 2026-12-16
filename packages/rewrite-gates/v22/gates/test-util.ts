// Test helpers: throwaway trees under the OS temp folder; callers remove them in after().
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GateReport } from './shared.ts';

export function tempTree(files: Readonly<Record<string, string>>): { readonly dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'v22-gate-'));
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

export function tree(files: Readonly<Record<string, string>>): Map<string, string> {
  return new Map(Object.entries(files));
}
