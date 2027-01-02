#!/usr/bin/env node
// siso-kb: one door to what the stack already knows, hot (the repo's registries) and cold (the vault).
import { parseStrictJson } from '../packages/contract/contract.api.ts';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  answerLines, askSure, formatAnswer, formatNext, formatOpen, formatQuery, formatStatus, loadAsked, loadMap, loadOpen, loadShelf,
  nextUp, openNear, propose, query, status, wantedHere, type Asked,
} from '../packages/knowledge/kb/index.ts';

const USAGE = 'usage: siso-kb.ts ask <question...> [--also "<the words an expert would use>"] [--limit N] [--near] [--feeds DIR]'
  + ' | ask --next'
  + ' | query <term...> | propose --id --title --claim --falsifier --category [--bottleneck] [--reopen-evidence REF] [--trial FILE]'
  + ' | status [--now YYYY-MM-DD] [--repo DIR] [--vault DIR] [--corpus DIR] [--json]';
const OPTIONS = {
  limit: { type: 'string', default: '5' }, also: { type: 'string', multiple: true }, feeds: { type: 'string' }, next: { type: 'boolean', default: false },
  near: { type: 'boolean', default: false },
  repo: { type: 'string', default: '.' }, vault: { type: 'string' }, corpus: { type: 'string' }, json: { type: 'boolean', default: false }, now: { type: 'string' },
  id: { type: 'string', default: '' }, title: { type: 'string', default: '' }, claim: { type: 'string', default: '' }, falsifier: { type: 'string', default: '' },
  trial: { type: 'string' }, category: { type: 'string', default: '' }, bottleneck: { type: 'string' }, 'reopen-evidence': { type: 'string' },
} as const;

class Usage extends Error {}
type Say = (s: string) => void;

/** What was asked on this machine, one line each. It never leaves the machine. An empty SISO_ASKED switches it off. */
const askedFile = (): string => process.env['SISO_ASKED'] ?? join(homedir(), '.siso', 'asked.jsonl');
function remember(row: Asked): void {
  const file = askedFile();
  if (file === '' || !existsSync(dirname(file))) return;
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`siso-kb: the question was not written down: ${e instanceof Error ? e.message : String(e)}\n`); // the answer still counts
  }
}

function command(argv: readonly string[], out: Say, load: typeof loadShelf): number {
  const { values: v, positionals: [cmd, ...rest] } = parseArgs({ args: [...argv], allowPositionals: true, options: OPTIONS });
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
  if (cmd === 'ask') {
    const limit = Number(v.limit), own = v.corpus === undefined && existsSync(join(localCorpus, 'corpus-index.json')) ? localCorpus : corpusDir;
    // What other systems collected about building software. Private to each machine, so it lives outside the repo.
    const feeds = resolve(v.feeds ?? process.env['SISO_ASK_FEEDS'] ?? join(homedir(), '.siso', 'ask-feeds'));
    if (v.next) {
      const today = v.now ?? new Date().toISOString();
      out(formatNext(nextUp(loadMap(repo), loadAsked(askedFile()), 10), loadOpen(feeds), wantedHere(repo, feeds, today)));
      return 0;
    }
    if (!rest.length) throw new Usage('ask needs a question');
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Usage('--limit takes a whole number from 1 to 20');
    const shelf = load(repo, own, feeds), said = rest.join(' ');
    const r = v.near ? shelf.ask(said, limit, v.also ?? []) : askSure(shelf, said, limit, v.also ?? []);
    // The nearest question nobody has settled. It is no answer, so it changes neither `known` nor the exit code.
    const open = openNear(loadOpen(feeds), [said, ...(v.also ?? [])].filter((x) => x !== r.problem?.id), r.problem?.id ?? null);
    const { question, known, records, lessons, problem, heard: leads } = r, near = r.near.map((p) => ({ id: p.id, question: p.question }));
    const body = { schema: 'siso.kb-ask/1', question, known, records, answers: answerLines(r), lessons, problem, near, open, leads };
    remember({ question, known, problem: problem?.id ?? '' });
    out(v.json ? `${JSON.stringify(body, null, 1)}\n` : `${formatAnswer(r)}${formatOpen(open)}`);
    return r.known || v.json ? 0 : 1; // JSON carries `known`; a caller reading it should not also have to catch an exit code
  }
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

/** The command, with its exit code. `load` is there for whoever has the shelf already. */
export function main(argv: readonly string[], out: Say, err: Say, load = loadShelf): number {
  try {
    return command(argv, out, load);
  } catch (e) {
    err(`siso-kb: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), (s) => { process.stdout.write(s); }, (s) => { process.stderr.write(s); });
}
