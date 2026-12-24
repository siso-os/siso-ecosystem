#!/usr/bin/env node
// siso-mistakes: does this project hold a mistake we have already paid for? Reads JavaScript, TypeScript and Postgres migrations
// in any git repo, needs no install, and says how to fix each one. Exit 0 = none, 1 = found, 2 = could not look.
//
// With --rule and --caught it judges a rule instead: would it have stopped the bug that each of these commits mended? It must find the
// mistake in a file as it was before the commit, and find less of it after. Exit 0 = every one of them, 1 = not every one.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { knownMistakes, type Mistake } from '../packages/gates/index.ts';

const USAGE = 'usage: siso-mistakes.ts [folder] [--rule NAME] | --rule NAME --caught FOLDER@COMMIT [--caught ...]\n';
const READS = /\.(?:sql|[cm]?[jt]s|[jt]sx)$/;
const say = (text: string): void => { process.stdout.write(`${text}\n`); };
const stop = (why: string): never => { process.stderr.write(`siso-mistakes: ${why}\n`); process.exit(2); };
const git = (dir: string, ...args: readonly string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 });
  return r.status === 0 ? r.stdout : stop(`git ${args[0] ?? ''} failed in ${basename(dir)}: ${r.stderr.trim().slice(0, 200)}`);
};

function parse(): { readonly dir: string; readonly rule: string | undefined; readonly caught: readonly string[] } {
  try {
    const options = { rule: { type: 'string' }, caught: { type: 'string', multiple: true, default: [] } } as const;
    const { values, positionals } = parseArgs({ allowPositionals: true, options });
    return { dir: resolve(positionals[0] ?? '.'), rule: values.rule, caught: values.caught };
  } catch (e) {
    return stop(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  }
}
const { dir, rule, caught } = parse();
const wanted = (m: Mistake): boolean => rule === undefined || m.rule === rule;

/** Whether the rule sees the bug this commit mended: some file held more of it before than after. */
function sees(one: string): boolean {
  const [, from = '', commit = ''] = /^(.+)@([0-9a-f]{7,40})$/.exec(one) ?? stop(`"${one}" is not FOLDER@COMMIT\n${USAGE}`), repo = resolve(from);
  const changed = git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=M', '-z', `${commit}^`, commit).split('\0');
  const held = (at: string, file: string): Mistake[] => knownMistakes(file, git(repo, 'show', `${at}:${file}`)).filter(wanted);
  const mended = changed.filter((f) => READS.test(f)).flatMap((file) => {
    const before = held(`${commit}^`, file);
    return before.length > held(commit, file).length ? before.slice(0, 1) : [];
  });
  const [first] = mended;
  say(first ? `caught ${commit}: ${first.file}:${first.line} ${first.rule}` : `MISSED ${commit}: ${rule ?? ''} does not see what this commit mended`);
  return mended.length > 0;
}

if (caught.length > 0) {
  if (rule === undefined) stop(`--caught needs --rule\n${USAGE}`);
  const seen = caught.map(sees).filter(Boolean).length;
  say(`siso-mistakes: ${String(rule)} catches ${seen} of ${caught.length}`);
  process.exitCode = seen === caught.length ? 0 : 1;
} else {
  if (spawnSync('git', ['-C', dir, 'rev-parse']).status !== 0) stop(`${dir} is not a git project`);
  const files = [...new Set(git(dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0'))]
    .filter((f) => READS.test(f) && statSync(join(dir, f), { throwIfNoEntry: false })?.isFile());
  const found = files.flatMap((f) => knownMistakes(f, readFileSync(join(dir, f), 'utf8'))).filter(wanted);
  for (const m of found) say(`${m.file}:${m.line} ${m.rule}: ${m.message}\n  fix: ${m.fix}`);
  say(`siso-mistakes: ${found.length === 0 ? 'none found' : `${found.length} found`}`);
  process.exitCode = found.length > 0 ? 1 : 0;
}
