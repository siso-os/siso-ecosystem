#!/usr/bin/env node
// speculative-train: plan a merge queue so that a red pull request costs only those behind it in its own lane.
//   plan  --queue queue.json [--mode cascade|head]     queue.json: { prs, conflictGraph?, outcomes? }; prints the plan, or the recovery
//   fresh --head SHA --tree OID --parent SHA --file PATH... [--repo DIR]   did the queue test this head? Ask before blaming the change
// Exit 0 = planned, or fresh; 1 = the snapshot is not the head's: do not blame the pull request; 2 = usage or unreadable input.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson } from '../../contract/contract.api.ts';
import {
  planSpeculativeBatch, recoverOnFailure, verifyQueueSnapshotFreshness, type ConflictGraph, type QueuedPr, type RunOutcome,
} from '../index.ts';

const USAGE = 'usage: speculative-train.ts plan --queue FILE [--mode cascade|head]\n'
  + '       speculative-train.ts fresh --head SHA --tree OID --parent SHA --file PATH... [--repo DIR]\n';

const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
function prOf(raw: unknown): QueuedPr {
  if (!isRecord(raw)) throw new Error('a queue entry is not an object');
  const { number, headSha, changedFiles, dependsOn = [] } = raw;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || typeof headSha !== 'string' || !isTexts(changedFiles)
    || !Array.isArray(dependsOn) || !dependsOn.every((n) => typeof n === 'number')) throw new Error(`bad queue entry ${String(number)}`);
  return { number, headSha, changedFiles, dependsOn };
}
function graphOf(raw: unknown): ConflictGraph {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new Error('conflictGraph is not an object');
  const { dependencies, inert = [] } = raw;
  if (!isTexts(inert)) throw new Error('inert is not a list of globs');
  if (dependencies === undefined) return { inert };
  if (!isRecord(dependencies)) throw new Error('dependencies is not an object');
  return { inert, dependencies: Object.fromEntries(Object.entries(dependencies).map(([k, v]) => {
    if (!isTexts(v)) throw new Error(`dependencies of ${k} are not a list`);
    return [k, v];
  })) };
}
function outcomesOf(raw: unknown): Map<string, RunOutcome> {
  if (!isRecord(raw)) throw new Error('outcomes is not an object');
  return new Map(Object.entries(raw).map(([id, v]) => {
    if (v !== 'green' && v !== 'red') throw new Error(`outcome of ${id} is neither green nor red`);
    return [id, v];
  }));
}

function run(argv: readonly string[]): 0 | 1 | 2 {
  try {
    const text = { type: 'string' } as const;
    const { values: v, positionals: [verb, ...rest] } = parseArgs({ args: [...argv], allowPositionals: true, options: {
      queue: text, mode: text, head: text, tree: text, parent: text, repo: text, file: { type: 'string', multiple: true } } });
    const mode = v.mode ?? 'cascade';
    if (verb === 'plan' && v.queue && rest.length === 0 && (mode === 'cascade' || mode === 'head')) {
      const doc = parseStrictJson(readFileSync(v.queue, 'utf8'));
      if (!doc.ok || !isRecord(doc.value) || !Array.isArray(doc.value['prs'])) throw new Error('the queue needs a list of prs');
      const { conflictGraph, outcomes } = doc.value, plan = planSpeculativeBatch(doc.value['prs'].map(prOf), graphOf(conflictGraph), mode);
      process.stdout.write(`${JSON.stringify(outcomes === undefined ? plan : recoverOnFailure(plan, outcomesOf(outcomes)), null, 1)}\n`);
      return 0;
    }
    if (verb === 'fresh' && v.head && v.tree && v.parent && v.file && rest.length === 0) {
      const verdict = verifyQueueSnapshotFreshness(v.head, v.tree, v.file, { repoRoot: v.repo ?? '.', parentSha: v.parent });
      process.stdout.write(`${JSON.stringify(verdict)}\n`);
      return verdict.fresh ? 0 : 1;
    }
    process.stderr.write(USAGE);
  } catch (error) {
    process.stderr.write(`speculative-train: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
  return 2;
}

process.exitCode = run(process.argv.slice(2));
