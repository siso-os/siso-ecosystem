#!/usr/bin/env node
// siso-greens: every feature's verifier was green twice on this commit, wherever the runs were made.
//   siso-greens.ts [--repo DIR] FOLDER    reads each .json below FOLDER (`siso-test --greens`, `siso-prove --greens`)
// Exit 0 = two clean greens for every command of every feature, 1 = at least one lacks them, 2 = usage. It needs no node_modules.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseFeatureMap, readJsonFile } from '../../contract/contract.api.ts';
import { joinGreens } from '../lib/greens.ts';
import { treeSha } from '../lib/tree.ts';

function main(argv: string[]): number {
  const { values, positionals: [folder, ...more] } = parseArgs({ args: argv, allowPositionals: true, options: { repo: { type: 'string', default: '.' } } });
  const repo = resolve(values.repo);
  if (folder === undefined || more.length > 0 || !existsSync(folder)) throw new Error('names one folder that exists');
  const map = parseFeatureMap(readJsonFile(join(repo, 'feature-map.json')));
  if (!map.ok) throw new Error(map.error);
  const names = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json')).toSorted((a, b) => (a < b ? -1 : 1));
  const { commands, bad } = joinGreens(map.value.features, new Map(names.map((f) => [f, readFileSync(join(folder, f), 'utf8')])), treeSha(repo));
  for (const line of bad) console.log(`RED ${line}`);
  console.log(bad.length > 0 ? `siso-greens: ${bad.length} lines are red, read from ${names.length} files`
    : `siso-greens: all ${commands} commands of ${map.value.features.length} features were green twice on this commit, read from ${names.length} files`);
  return bad.length > 0 ? 1 : 0;
}

try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
  console.error(`siso-greens: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 2;
}
