// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { constants, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { measure } from './ci-bench/probes.ts';
import { sources } from './ci-bench/static.ts';
import { pct } from './ci-bench/stats.ts';

export interface TestValueOptions {
  repo: string;
  faults?: number;
  /** A single test path is appended as a quoted argument. */
  testCmd?: string;
}

const flips = new Map([['true', 'false'], ['false', 'true'], ['===', '!=='], ['!==', '==='], ['>', '<'], ['<', '>']]);
function* mutations(cwd: string, files: string[]) {
  for (const file of files) {
    const path = join(cwd, file);
    const source = readFileSync(path, 'utf8');
    // Ignore comments and quoted literals. Only replace one token per trial.
    const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:true|false)\b|[!=]==|(?<=[\w)\]\s])[<>](?=[\w(\s])|(?<![.\w])\d+(?![.\w])|\breturn(?=\s+[^;\s])/g;
    for (const match of source.matchAll(tokens)) {
      const token = match[0];
      if (/^['"`/]/.test(token)) continue;
      const change = flips.get(token) ?? (token === 'return' ? 'return true ? undefined :' : String(Number(token) + 1));
      if (change === token) continue;
      const mutated = source.slice(0, match.index) + change + source.slice(match.index + token.length);
      yield { path, source, mutated };
    }
  }
}

function trial(cwd: string, root: string, command: string, file: string) {
  const cache = mkdtempSync(join(root, 'cache-'));
  try {
    const quoted = "'./" + file.replaceAll("'", "'\\''") + "'";
    const result = measure(cwd, cache, command + ' ' + quoted, true, true);
    if (result.exit > 1) throw new Error('Test runner failed for ' + file + ' (exit ' + result.exit + ')');
    return result;
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

export function auditTestValue({ repo, faults = 10, testCmd = 'node --test' }: TestValueOptions) {
  if (!Number.isSafeInteger(faults) || faults < 1) throw new Error('Expected positive fault count');
  const root = mkdtempSync(join(tmpdir(), 'test-value-'));
  try {
    const cwd = join(root, 'checkout');
    const src = resolve(repo);
    cpSync(src, cwd, {
      recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true,
      filter: path => path === src || !['.git', '.out', 'target', '.cache'].includes(basename(path)),
    });
    const files = sources(cwd).filter(f => /\.[cm]?[jt]s$/.test(f)).toSorted();
    const tests = files.filter(f => /(?:^|[./])(?:test|spec)\.[cm]?[jt]s$/.test(f));
    const code = files.filter(f => !tests.includes(f) && !/(^|\/)(?:__tests__|tests?|fixtures)\/|\.d\.ts$/.test(f));
    if (!tests.length) throw new Error('No test files found');
    const scores = tests.map(file => {
      if (trial(cwd, root, testCmd, file).exit) throw new Error('Baseline test failed: ' + file);
      return { file, faultsCaught: 0, totalWallMs: 0 };
    });
    let injected = 0;
    let killed = 0;
    for (const { path, source, mutated } of mutations(cwd, code)) {
      writeFileSync(path, mutated);
      // A parse error would incorrectly credit every test importing this module.
      const syntax = spawnSync(process.execPath, ['--check', path], { cwd, timeout: 10000 });
      if (syntax.status !== 0) {
        writeFileSync(path, source);
        if (syntax.status !== 1) throw new Error('Unable to validate mutation');
        continue;
      }
      let caught = false;
      for (const score of scores) {
        const { exit, wall } = trial(cwd, root, testCmd, score.file);
        score.totalWallMs += wall;
        if (exit) {
          score.faultsCaught++;
          caught = true;
        }
      }
      writeFileSync(path, source);
      if (caught) killed++;
      if (++injected === faults) break;
    }
    return {
      injected, killed, killRatePct: pct(killed, injected),
      tests: scores.map(s => ({ ...s, faultsPerSec: s.totalWallMs ? 1000 * s.faultsCaught / s.totalWallMs : 0 })),
      zeroValueCandidates: scores.filter(s => injected && !s.faultsCaught).map(s => s.file),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
