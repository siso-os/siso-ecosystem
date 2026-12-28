// SPDX-License-Identifier: MIT
// Read a conservative subset of run steps and literal script calls. Never interpret shell
// expressions. An unrecognized command breaks adjacency and cannot confirm a finding.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { field, isRecord, parseJson } from '../../contract/contract.api.ts';
import { cachedCommand, finding, type Finding } from '../proof-events.ts';

interface Env { options: string; cache: string }
interface Launch extends Env { major: number; command: string; scope: number }
const empty: Env = { options: '', cache: '' };

function source(root: string, file: string): string {
  const path = join(root, file);
  if (!existsSync(path) || relative(realpathSync(root), realpathSync(path)).startsWith('..') || !statSync(path).isFile()) return '';
  return readFileSync(path, 'utf8');
}

function environment(text: string, inherited: Env): Env {
  const env = /\benv\s+(?:-i|--ignore-environment)\b/.test(text) ? { ...empty } : { ...inherited };
  for (const m of text.matchAll(/\b(NODE_OPTIONS|NODE_COMPILE_CACHE)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,}]*)/g)) {
    const value = (m[2] ?? '').replace(/['"]/g, '');
    if (m[1] === 'NODE_OPTIONS') env.options = value;
    else env.cache = value;
  }
  if (/(?:unset|-u)\s+NODE_OPTIONS/.test(text)) env.options = '';
  if (/(?:unset|-u)\s+NODE_COMPILE_CACHE/.test(text)) env.cache = '';
  return env;
}

function yamlEnv(text: string, inherited: Env): Env {
  const lines = text.split('\n').filter((l) => /^\s*(?:- )?(?:env|NODE_OPTIONS|NODE_COMPILE_CACHE):/.test(l));
  return environment(lines.join('\n'), inherited);
}

function expand(root: string, scripts: Record<string, unknown>, script: string, base: Launch, seen: Set<string>): Launch[] {
  const result: Launch[] = [];
  let inherited: Env = base;
  for (const line of script.split(/\n|&&|;/)) {
    const step = line.trim();
    if (!step || step.startsWith('#')) continue;
    const env = environment(step, inherited);
    if (/^(export|unset)\s/.test(step)) { inherited = env; continue; }
    const command = step.replace(/^(?:(?:env|--ignore-environment|-i|-u\s+\w+|\w+=(?:"[^"]*"|'[^']*'|\S*))\s+)+/, '');
    const launch = { ...base, ...env, command };
    const npm = /^npm\s+(?:run\s+)?([\w:-]+)$/.exec(command)?.[1];
    const shell = /^(?:(?:ba)?sh\s+)?(?:\.\/)?([\w./-]+\.sh)$/.exec(command)?.[1];
    const nested = npm ? scripts[npm] : shell ? source(root, shell) : null;
    if (nested && typeof nested === 'string' && !seen.has(command)) {
      result.push(...expand(root, scripts, nested, launch, new Set([...seen, command])));
    } else result.push(launch);
  }
  return result;
}

function runSteps(text: string, major: number, base: Env, scope: number) {
  const lines = text.split('\n'), result: Launch[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(- )?run:\s*(.*)/.exec(lines[i] ?? '');
    if (!match) continue;
    let command = match[3] ?? '';
    if (/^[|>]/.test(command)) {
      const indent = (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
      const block = [];
      while (i + 1 < lines.length && ((lines[i + 1] ?? '').search(/\S/) > indent || !lines[i + 1]?.trim())) {
        block.push(lines[++i]);
      }
      command = block.join('\n');
    }
    result.push({ ...base, major, scope, command: command.replace(/^(['"])(.*)\1$/, '$2') });
  }
  return result;
}

export function launches(root: string): Launch[] {
  const pkg = parseJson(source(root, 'package.json') || '{}');
  const raw = field(pkg, 'scripts'), scripts = isRecord(raw) ? raw : {};
  const pin = source(root, '.nvmrc') || source(root, '.node-version') || String(field(field(pkg, 'engines'), 'node'));
  const major = Number(/\d+/.exec(pin)?.[0]);
  const dir = join(root, '.github/workflows'), commands: Launch[] = [];
  let scope = 0;
  for (const file of existsSync(dir) ? readdirSync(dir).toSorted() : []) {
    if (!/\.ya?ml$/.test(file)) continue;
    const workflow = source(root, `.github/workflows/${file}`);
    const [header = '', ...jobs] = workflow.split(/(?=^  [\w-]+:\s*$)/m);
    const global = yamlEnv(header, empty);
    for (const job of jobs.length ? jobs : [workflow]) {
      const [setup = '', ...blocks] = job.split(/(?=^ *- +(?:uses|name|run|env|shell):)/m);
      const version = /node-version:\s*['"]?v?(\d+)/.exec(job)?.[1];
      const env = yamlEnv(setup, global);
      scope++;
      for (const block of blocks.length ? blocks : [job]) {
        commands.push(...runSteps(block, Number(version ?? major), yamlEnv(block, env), scope));
      }
    }
  }
  if (!commands.length) {
    for (const key of Object.keys(scripts)) commands.push({ ...empty, major, scope: ++scope, command: `npm run ${key}` });
  }
  return commands.flatMap((c) => expand(root, scripts, c.command, c, new Set()));
}

export function missingStrip(steps: readonly Launch[]): boolean {
  return steps.some(({ major, command, options, cache }) => major === 22 && /^node\s/.test(command)
    && /(?:--test\b|\.[mc]?ts\b)/.test(command) && !/\b(?:siso-test|vitest|tsx)\b|--no-experimental-strip-types/.test(command)
    && !/\.[mc]?js(?:\s|$)/.test(command.split('--test').at(-1) ?? '')
    && !/strip-cache|--no-strip-types/.test(`${options} ${command}`) && !cache);
}

export function commandCandidates(steps: readonly Launch[], strip: boolean): Finding[] {
  const out: Finding[] = [];
  if (strip) {
    const refs = steps.flatMap((step, i) => missingStrip([step]) ? [[i + 1]] : []);
    out.push(finding('NODE22_STRIP_CACHE_MISSING', refs, null, true));
  }
  for (const [i, { command, scope }] of steps.entries()) {
    if (/^(?:node\b.*--test\b|(?:node\s+)?\S*siso-test\b|vitest\b)/.test(command) && !cachedCommand(command, false, false)) {
      out.push(finding('MISSING_TEST_CAS', [[i + 1]], null, true));
    }
    const prev = steps[i - 1];
    if (/^(?:tsc|tsgo|oxlint|eslint|ast-grep)\b/.test(command) && prev?.command === command && prev.scope === scope) {
      out.push(finding('DUPLICATE_STATIC_SCAN', [[i], [i + 1]], null, true));
    }
  }
  return out;
}
