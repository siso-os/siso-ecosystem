// For tests: a folder with these files, and what one run of the engine says of them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { passFiles, type FilePass, type FilePassInput } from './file-pass.ts';
import { buildGraphFromFacts, type Graph } from './layer-order.ts';
import { astGrepRules } from './lint-owners.ts';

export async function withFiles<T>(files: Readonly<Record<string, string>>, then: (repo: string) => Promise<T>): Promise<T> {
  const repo = mkdtempSync(join(tmpdir(), 'gates-files-'));
  try {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); }
    return await then(repo);
  } finally { rmSync(repo, { recursive: true, force: true }); }
}
export const passOver = (files: Readonly<Record<string, string>>, more: Partial<FilePassInput> = {}): Promise<FilePass> =>
  withFiles(files, (repo) => passFiles({ repo, files: Object.keys(files), today: '2026-12-10', liveHosts: [], layers: null,
    ruleDirs: astGrepRules.dirs, ...more }));
export async function graphOfFiles(files: Readonly<Record<string, string>>): Promise<Graph> {
  const { files: said } = await passOver(files), facts = new Map(said.map((a) => [a.file, a.graph]));
  return buildGraphFromFacts('/nonexistent', Object.keys(files), (f) => facts.get(f) ?? { imports: [], exports: [] });
}
