#!/usr/bin/env node
// Verify pristine probes, then plant each of the five survivor faults in a private copy (in parallel).
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { fastClone, writeMutatedFile } from '../../truth/index.ts';
import { MUTANTS, PROBES, runProbes, type ProbeResult } from '../survivors.ts';

const SELF = fileURLToPath(import.meta.url);
const COPY_SKIP = new Set(['node_modules', '.git', '.out', '.siso', 'scratch', 'coverage']);

export interface Kill { readonly id: string; readonly fault: string; readonly killed: boolean; readonly by: readonly string[]; readonly detail: string }
export interface Campaign { readonly pristine: readonly ProbeResult[]; readonly kills: readonly Kill[]; readonly ok: boolean }

/** Probes in a fresh process, so the pristine and the mutated modules never share a module cache; every probe unless one is named. */
async function probeInChild(root: string, work: string, one?: string): Promise<ProbeResult[]> {
  const only = one === undefined ? Object.keys(PROBES) : [one];
  const args = [SELF, 'probe', '--bedrock', root, '--work', work, '--json', ...(one === undefined ? [] : ['--only', one])];
  const { stdout, red } = await new Promise<{ stdout: string; red: boolean }>((done, fail) => {
    execFile(process.execPath, args, { timeout: 600_000 }, (error, out) => {
      if (error && error.code !== 1) fail(new Error(error.message, { cause: error }));
      else done({ stdout: out, red: error !== null });
    });
  });
  const rows = parseJson(stdout);
  if (Array.isArray(rows) === false || rows.length !== only.length) throw new Error('incomplete probe results');
  const results = rows.map((row: unknown, i) => {
    if (isRecord(row) && row['id'] === only[i] && typeof row['id'] === 'string' && typeof row['ok'] === 'boolean' && typeof row['detail'] === 'string') {
      return { id: row['id'], ok: row['ok'], detail: row['detail'] };
    }
    throw new Error('invalid probe result');
  });
  if (red === results.every((r) => r.ok)) throw new Error(`the probes' exit code says ${red ? 'red' : 'green'}, their results do not`);
  return results;
}

export async function campaign(bedrock: string, workRoot: string): Promise<Campaign> {
  const copy = mkdtempSync(join(workRoot, 'survivors-'));
  try {
    await fastClone(bedrock, copy, { skip: COPY_SKIP });
    if (existsSync(join(bedrock, 'node_modules'))) symlinkSync(join(bedrock, 'node_modules'), join(copy, 'node_modules'));
    // Every mutant's clone is taken before any probe runs, so the pristine probes and the five mutants run side by side.
    const clones = MUTANTS.map((m) => ({ m, dir: mkdtempSync(join(workRoot, 'survivor-mutant-')) }));
    await mapBounded(clones, 5, ({ dir }) => fastClone(copy, dir, { hardlink: true }));
    const [pristine, kills] = await Promise.all([probeInChild(copy, workRoot), mapBounded(clones, 5, async ({ m, dir }): Promise<Kill> => {
      try {
        const file = join(dir, m.file);
        const before = readFileSync(file, 'utf8');
        const count = before.split(m.from).length - 1;
        if (count !== 1) return { id: m.id, fault: m.fault, killed: false, by: [], detail: `the fault's anchor occurs ${count} times in ${m.file}; update MUTANTS` };
        writeMutatedFile(file, before.replace(m.from, m.to));
        const results = await probeInChild(dir, workRoot, m.id); // its own probe alone decides; the others cost four times as much
        const by = results.filter((r) => r.ok === false).map((r) => r.id);
        return { id: m.id, fault: m.fault, killed: by.includes(m.id), by, detail: results.find((r) => r.id === m.id)?.detail ?? 'no result' };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })]);
    return { pristine, kills, ok: pristine.every((p) => p.ok) && kills.every((k) => k.killed) };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: { bedrock: { type: 'string' }, work: { type: 'string' }, only: { type: 'string' }, json: { type: 'boolean', default: false } } });
  } catch (error) {
    process.stderr.write(`siso-survivors: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const cmd = positionals[0];
  const bedrock = values.bedrock === undefined ? '' : resolve(values.bedrock);
  if ((cmd !== 'probe' && cmd !== 'campaign') || !bedrock || !existsSync(bedrock)) {
    process.stderr.write('usage: siso-survivors.ts probe|campaign --bedrock DIR [--work DIR] [--only A1,A2] [--json]\n');
    return 2;
  }
  const work = resolve(values.work ?? tmpdir());
  if (cmd === 'probe') {
    const only = values.only ? values.only.split(',') : Object.keys(PROBES);
    const results = await runProbes(bedrock, work, only);
    if (values.json) process.stdout.write(`${JSON.stringify(results)}\n`);
    else for (const r of results) process.stdout.write(`${r.ok ? 'HOLDS ' : 'BROKEN'} ${r.id}: ${r.detail}\n`);
    return results.every((r) => r.ok) ? 0 : 1;
  }
  const c = await campaign(bedrock, work);
  if (values.json) process.stdout.write(`${JSON.stringify(c, null, 2)}\n`);
  else {
    for (const p of c.pristine) process.stdout.write(`pristine ${p.ok ? 'HOLDS ' : 'BROKEN'} ${p.id}: ${p.detail}\n`);
    for (const k of c.kills) process.stdout.write(`${k.killed ? 'KILLED  ' : 'SURVIVED'} ${k.id} (${k.fault}): ${k.detail}\n`);
    process.stdout.write(`siso-survivors: ${c.kills.filter((k) => k.killed).length}/${c.kills.length} killed, pristine ${c.pristine.every((p) => p.ok) ? 'green' : 'RED'}\n`);
  }
  return c.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
