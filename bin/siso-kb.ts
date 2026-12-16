#!/usr/bin/env node
// siso-kb: one door to what the stack already knows, hot (the repo's registries) and cold (the vault).
import { parseStrictJson } from '../packages/contract/contract.api.ts';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { formatQuery, formatStatus, propose, query, status } from '../packages/kb/index.ts';

const USAGE = 'usage: siso-kb.ts query <term...> | propose --id --title --claim --falsifier --category [--bottleneck] [--reopen-evidence REF] [--trial FILE]'
  + ' | status [--now YYYY-MM-DD] [--repo DIR] [--vault DIR] [--corpus DIR] [--json]';
const OPTIONS = {
  repo: { type: 'string', default: '.' }, vault: { type: 'string' }, corpus: { type: 'string' }, json: { type: 'boolean', default: false }, now: { type: 'string' },
  id: { type: 'string', default: '' }, title: { type: 'string', default: '' }, claim: { type: 'string', default: '' }, falsifier: { type: 'string', default: '' },
  trial: { type: 'string' }, category: { type: 'string', default: '' }, bottleneck: { type: 'string' }, 'reopen-evidence': { type: 'string' },
} as const;

class Usage extends Error {}
const out = (s: string): void => { process.stdout.write(s); };

function main(argv: string[]): number {
  const { values: v, positionals: [cmd, ...rest] } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const repo = resolve(v.repo);
  const vaultArg = v.vault ?? process.env['SISO_VAULT'];
  const vault = vaultArg ? resolve(vaultArg) : null;
  const localCorpus = resolve(repo, 'corpus');
  const siblingCorpus = resolve(repo, '..', 'siso-corpus');
  const defaultCorpus = existsSync(join(localCorpus, 'corpus-index.json')) ? localCorpus
    : existsSync(join(siblingCorpus, 'corpus-index.json')) ? siblingCorpus : undefined;
  const corpusArg = v.corpus ?? process.env['SISO_CORPUS_DIR'] ?? defaultCorpus;
  const corpusDir = corpusArg ? resolve(corpusArg) : null;
  if (!existsSync(repo)) throw new Usage(`--repo ${repo} does not exist`);
  if (vault && !existsSync(vault)) throw new Usage(`--vault ${vault} does not exist`);
  if (corpusDir && !existsSync(corpusDir)) throw new Usage(`--corpus ${corpusDir} does not exist`);
  if (cmd === 'query') {
    if (!rest.length) throw new Usage('query needs a term');
    const r = query(repo, vault, rest.join(' '), corpusDir);
    out(v.json ? `${JSON.stringify({ schema: 'siso.kb-query/1', ...r }, null, 1)}\n` : formatQuery(r));
    return 0;
  }
  if (cmd === 'status') {
    const now = v.now ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(now)) throw new Usage('--now takes YYYY-MM-DD');
    const s = status(repo, vault, now);
    out(v.json ? `${JSON.stringify({ schema: 'siso.kb-status/1', ...s }, null, 1)}\n` : formatStatus(s));
    return 0;
  }
  if (cmd === 'propose') {
    if (!vault) throw new Usage('propose checks the vault\'s tombstones first: pass --vault DIR or set SISO_VAULT');
    const input = v.trial === undefined ? undefined : parseStrictJson(readFileSync(v.trial, 'utf8'));
    if (input && !input.ok) throw new Usage(input.error);
    const r = propose({ id: v.id, title: v.title, claim: v.claim, falsifier: v.falsifier, category: v.category, bottleneck: v.bottleneck ?? null, trial: input?.value }, repo, vault, v['reopen-evidence'] ?? null);
    if (v.json) out(`${JSON.stringify({ schema: 'siso.kb-propose/1', ...r }, null, 1)}\n`);
    else out(r.ok ? `ACCEPTED ${v.id}: appended to ${r.file}${r.reopened.length ? ` (reopens ${r.reopened.join(', ')})` : ''}\n` : `REFUSED ${v.id}:\n${r.reasons.map((x) => `  - ${x}`).join('\n')}\n`);
    return r.ok ? 0 : r.code;
  }
  throw new Usage(cmd ? `unknown command ${cmd}` : 'a command is required');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`siso-kb: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    process.exitCode = 2;
  }
}
