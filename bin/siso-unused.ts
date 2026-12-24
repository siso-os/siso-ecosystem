#!/usr/bin/env node
// siso-unused: knip's JSON report of a checkout, without knip where that is known to say the same (packages/engine/unused-or-knip.ts).
//   siso-unused.ts --config <knip.json> [--skip a,b] [--unnamed a,b] -- <knip> <its arguments, --reporter json among them>
// The command behind `--` is run when it has to be asked; why is one line on the error stream. It may not have --cache: knip's own cache
// goes on finding a file that was deleted. --skip: folder names with no source of this repo in them, wherever they are; --unnamed: folders
// whose package.json files name no package. SISO_UNUSED=knip always runs it.
// Exit: knip's own (0 nothing found, 1 findings, 2 and up it did not run), 2 bad usage.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { sha256 } from '../packages/contract/contract.api.ts';
import { modules } from '../packages/engine/graph.api.ts';
import { PIN_FILE } from '../packages/engine/index.ts';
import { unusedOrKnip, type UnusedAsk } from '../packages/engine/unused-or-knip.ts';

const KIT = resolve(import.meta.dirname, '..'), root = process.cwd(), args = process.argv.slice(2), cut = args.indexOf('--');
const words = new Map<string, string>(), [cmd, ...rest] = cut < 0 ? [] : args.slice(cut + 1);
for (let i = 0; i + 1 < cut; i += 2) words.set(args[i] ?? '', args[i + 1] ?? '');
const config = words.get('--config'), list = (k: string): string[] => (words.get(k) ?? '').split(',').filter((x) => x !== '');
const run = (c: string, a: readonly string[]): { code: number; out: string; err: string } => {
  const r = spawnSync(c, a, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status ?? 2, out: r.stdout ?? '', err: r.stderr || (r.error?.message ?? '') };
};
const say = (l: string): void => { process.stderr.write(`siso-unused: ${l}\n`); };

/** The version of the knip that would run: its package.json, up from where the command really is. */
function versionOf(bin: string): string {
  for (let d = dirname(realpathSync(bin)); d !== dirname(d); d = dirname(d)) {
    const p = join(d, 'package.json');
    if (existsSync(p)) return sha256(readFileSync(p));
  }
  throw new Error(`no package.json of ${bin}`);
}

async function main(): Promise<{ code: number; out: string; err: string }> {
  if (cmd === undefined || config === undefined || cut % 2 !== 0 || [...words.keys()].some((k) => !['--config', '--skip', '--unnamed'].includes(k))) {
    return { code: 2, out: '', err: 'usage: siso-unused.ts --config <knip.json> [--skip a,b] [--unnamed a,b] -- <knip> <arguments>\n' };
  }
  if (rest.includes('--cache')) return { code: 2, out: '', err: 'siso-unused: knip without --cache: it goes on finding a file that was deleted\n' };
  const knip = (): { code: number; out: string; err: string } => run(cmd, rest);
  if (process.env['SISO_UNUSED'] === 'knip') return knip();
  let ask: UnusedAsk;
  try {
    const kit = await modules(KIT), files = run('git', ['ls-files', '-co', '--exclude-standard', '-z']);
    if (files.code !== 0) throw new Error(`git lists no files here: ${files.err}`);
    const own = [PIN_FILE, 'packages/engine/unused.ts', 'packages/engine/unused-or-knip.ts'].map((f) => sha256(readFileSync(join(KIT, f))));
    ask = {
      root, config, files: files.out.split('\0').filter((f) => f !== ''), about: [...own, versionOf(cmd), ...rest, args.slice(0, cut).join(' ')].join('\n'),
      keptIn: join(homedir(), '.cache', 'siso-unused'), named: () => kit.named(root, { skip: list('--skip'), unnamed: list('--unnamed') }), knip, say,
    };
  } catch (e) { say(`knip is asked: ${e instanceof Error ? e.message : String(e)}`); return knip(); }
  return unusedOrKnip(ask);
}
const r = await main();
process.stderr.write(r.err);
process.stdout.write(r.out, () => { process.exitCode = r.code; });
