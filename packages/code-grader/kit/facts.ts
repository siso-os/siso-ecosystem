// Facts: everything a signal may read, built from one walk of the repo. The graph, function table, receipts and lock
// status are lazy and cached, so a signal that needs them pays once and the rest reuse the result.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { functionsOf } from './functions.ts';
import { buildGraph } from './graph.ts';
import { lockStatus } from './lock.ts';
import { findReceipts, latestDate } from './receipts.ts';
import { makeFile, readConfig, walkRepo } from './walk.ts';
import type { Facts, FnInfo, Graph, GradeConfig, LockStatus, Receipt, SourceFile } from './types.ts';

function lazy<T>(make: () => T): () => T {
  let held: { readonly v: T } | null = null;
  return () => {
    if (held === null) held = { v: make() };
    return held.v;
  };
}

function stripJsonComments(text: string): string {
  return makeFile('x.ts', text).noComments.replace(/,(\s*[}\]])/g, '$1');
}

function parseJson(text: string): unknown {
  for (const t of [text, stripJsonComments(text)]) {
    try {
      const v: unknown = JSON.parse(t);
      return v;
    } catch (e: unknown) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return null;
}

function headTime(root: string): number | null {
  const r = spawnSync('git', ['-C', root, 'log', '-1', '--format=%ct'], { encoding: 'utf8', timeout: 5000 });
  const n = Number(r.stdout.trim());
  return r.status === 0 && Number.isInteger(n) && n > 0 ? n : null;
}

export function factsFrom(root: string, files: readonly SourceFile[], config: GradeConfig, gitTime: number | null): Facts {
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const jsonCache = new Map<string, unknown>();
  const json = (rel: string): unknown => {
    if (!jsonCache.has(rel)) jsonCache.set(rel, parseJson(byRel.get(rel)?.text ?? ''));
    return jsonCache.get(rel);
  };
  const code = files.filter((f) => f.ts && f.kind !== 'fixture' && f.kind !== 'other');
  const prod = code.filter((f) => f.kind === 'prod');
  const tests = code.filter((f) => f.kind === 'test');
  const receipts = lazy((): readonly Receipt[] => findReceipts(files, json));
  const sum = (xs: readonly SourceFile[]): number => xs.reduce((n, f) => n + f.loc, 0);
  const receiptTime = (): number => {
    let best = 0;
    for (const r of receipts()) best = Math.max(best, latestDate(r.data) ?? 0);
    return best;
  };
  return {
    root,
    config,
    files,
    byRel,
    code,
    prod,
    tests,
    ui: prod.filter((f) => f.ui),
    sql: files.filter((f) => f.ext === 'sql' && f.kind !== 'fixture'),
    get prodLoc() { return sum(prod); },
    get testLoc() { return sum(tests); },
    refTimeSec: Math.max(gitTime ?? 0, receiptTime()),
    receipts,
    graph: lazy((): Graph => buildGraph(code, files, json)),
    functions: lazy((): readonly FnInfo[] => prod.flatMap(functionsOf)),
    lock: lazy((): LockStatus => lockStatus(root, files)),
    json,
  };
}

export function collectFacts(repo: string): Facts {
  const root = resolve(repo);
  const config = readConfig(root);
  return factsFrom(root, walkRepo(root, config.exclude), config, headTime(root));
}
