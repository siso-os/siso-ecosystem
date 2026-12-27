// Classifies test files as shareable (isolation=none) vs process-isolated (spawns, process-wide mutations, root hooks).
import { GLOBAL_IO, type Graph } from './graph.ts';
export type Isolation = 'none' | 'process';
export interface Classified { readonly isolation: Isolation; readonly why: readonly string[] }
const MARKER = /@isolated\b/;
const RULES: readonly (readonly [RegExp, string])[] = [
  [/(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(?:child_process|worker_threads|cluster)['"]/, 'spawns processes or threads'],
  [GLOBAL_IO, 'uses global I/O'],
  [/\bprocess\.chdir\s*\(/, 'changes process.cwd()'],
  [/\bprocess\.env(?:\.\w+|\[[^\]]+\])\s*(?:[-+*/|&]?=(?!=)|\+\+|--)|\bdelete\s+process\.env\b|\bObject\.assign\(\s*process\.env\b/, 'writes process.env'],
  [/\bprocess\.exitCode\s*=(?!=)|\bprocess\.exit\s*\(|\bprocess\.abort\s*\(/, 'sets the exit code or exits'],
  [/\bprocess\.(?:on|once|addListener|prependListener|prependOnceListener|removeAllListeners|setUncaughtExceptionCaptureCallback)\s*\(/,
    'adds process listeners'],
  [/\bprocess\.umask\s*\(\s*\w|\bprocess\.(?:title|argv)\s*=(?!=)/, 'writes process state'],
  [/\bglobalThis\.\w+\s*=(?!=)|\bmock\.timers\b/, 'writes globals or mocks timers'],
  [/(?:^|;\s*)(?:before|after|beforeEach|afterEach)\s*\(/, 'registers root suite hooks'],
];
const fileRulesMemo = new WeakMap<Graph, Map<string, readonly string[]>>();
function rulesForFile(graph: Graph, f: string): readonly string[] {
  let byFile = fileRulesMemo.get(graph);
  if (!byFile) { byFile = new Map(); fileRulesMemo.set(graph, byFile); }
  let hit = byFile.get(f);
  if (!hit) {
    const lines = graph.text(f).split('\n');
    const matches: string[] = [];
    for (const [rx, what] of RULES) {
      const at = lines.findIndex((l) => rx.test(l));
      if (at >= 0) matches.push(`${f}:${at + 1} ${what}`);
    }
    hit = matches;
    byFile.set(f, hit);
  }
  return hit;
}
export function classify(graph: Graph, file: string): Classified {
  const why: string[] = [];
  if (MARKER.test(graph.text(file))) why.push(`${file} is marked @isolated`);
  for (const f of graph.closure(file).reachable) {
    for (const match of rulesForFile(graph, f)) why.push(match);
  }
  return { isolation: why.length ? 'process' : 'none', why };
}
