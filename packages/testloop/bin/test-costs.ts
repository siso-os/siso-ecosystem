#!/usr/bin/env node
// test-costs: writes packages/testloop/test-costs.json, by which the shares of `tests` are cut, from the logs of `tests` jobs that ran.
//   test-costs.ts [--repo DIR] <log ..>     one file for each job; this prints one:
//   gh api repos/<owner>/<repo>/actions/jobs/<id>/logs --allow-escape-sequences      without the flag gh gives nothing for a log with colours
// Give it several landings: one machine is up to twice as fast as the next. Exit 2: no log, or logs in which no test file of this repo passed.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readBedrockCi } from '../../contract/contract.api.ts';
import { readJson, testGlobs } from '../parse.ts';
import { DEFAULT_GLOBS, discover } from '../glob.ts';
import { costsFrom, costTable, testCosts } from '../shard.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string', default: '.' } } });
const repo = resolve(values.repo), table = costTable(repo);
const config = readBedrockCi(repo), standalone = table === 'test-costs.json';
const globs = config?.testGlobs.length ? config.testGlobs : testGlobs(readJson(join(repo, 'package.json')));
const fallback = standalone ? ['**/*.test.ts', '**/*.test.js', '**/*.test.mjs'] : DEFAULT_GLOBS;
const files = discover(repo, globs.length ? globs : fallback), logs = positionals.map((f) => readFileSync(f, 'utf8'));
if (!Object.keys(costsFrom(logs, files, () => 0, 1)).length) {
  console.error('test-costs: name the logs of `tests` jobs; no test file of this repo passed in what was given'
    + (logs.some((l) => l.trim() === '') ? '. An empty log: `gh api .../logs` needs --allow-escape-sequences' : ''));
  process.exit(2);
}
const costs = costsFrom(logs, files, testCosts(repo), standalone ? 1 : undefined), all = Object.values(costs).reduce((a, b) => a + b, 0);
writeFileSync(join(repo, table), `${JSON.stringify(costs, null, 2)}\n`);
console.log(`test-costs: ${Object.keys(costs).length} of ${files.length} files hold ${Math.round(all / 1000)} s`);
