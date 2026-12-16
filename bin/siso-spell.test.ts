import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { field, parseJson } from '../packages/contract/contract.api.ts';
import { compileCorpusBrief } from '../packages/think/index.ts';
import { spellCli } from './siso-spell.ts';

const repo = resolve(import.meta.dirname, '..');
const ids = ['god-questions', 'rls-breach-hunter', 'spell-evolve', 'superintelligence'];

test('standalone and unified spell entry points reach the sealed grimoire', () => {
  for (const argv of [['bin/siso.ts', 'spell'], ['bin/siso-spell.ts']]) {
    const result = spawnSync(process.execPath, [...argv, 'validate'], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseJson(result.stdout), ids);
  }
});

test('spell CLI handles compilation, verification, casts, evidence and per-question review', t => {
  const dir = mkdtempSync(join(tmpdir(), 'spell-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['spells', 'GOD-QUESTIONS']) cpSync(join(repo, name), join(dir, name), { recursive: true });
  function run(status: number, ...args: string[]) {
    const lines: string[] = [];
    const actual = spellCli(args, dir, line => { lines.push(line); return true; });
    assert.equal(actual, status, args.join(' '));
    return lines.join('\n');
  }
  const decision = (...args: string[]) => parseJson(run(0, 'steward-check', ...args));
  assert.match(run(2), /usage: spell/);
  assert.match(run(2, 'bad', 'spell-evolve'), /usage/);
  assert.match(run(2, 'echo', 'example'), /echo/);
  assert.deepEqual(parseJson(run(0, 'validate')), ids);
  const target = join(dir, 'target');
  assert.match(run(1, 'compile', target, '--verify'), /drift/);
  assert.equal(run(0, 'compile', target), run(0, 'compile', target, '--verify'));
  assert.equal(run(0, 'compile'), run(0, 'compile', '--verify'));
  assert.equal(run(0, 'cast', 'spell-evolve'), readFileSync(join(dir, 'spells/spell-evolve/SPELL.md'), 'utf8'));
  assert.match(run(0, 'cast', 'superintelligence'), /B \/ general/);
  assert.match(run(0, 'cast', 'superintelligence', 'database'), /serial execution/);
  assert.match(run(1, 'cast', 'missing'), /Unknown spell/);
  assert.match(run(1, 'cast', 'superintelligence', 'bad'), /Unknown realm/);
  const check = ['cast', 'superintelligence', '--check'];
  run(1, ...check, '{}');
  run(0, ...check, JSON.stringify({ DELETED: 'cache', PHYSICS_FLOOR: '1ms', KILLS_IT: 'timeout', DECISIVE_PROBE: 'node --test' }));
  assert.match(run(1, 'echo', 'spell-evolve', '{'), /Invalid JSON/);
  run(1, 'echo', 'spell-evolve', '{}');
  const scar = '{"exitCode":1,"severity":"scar"}';
  assert.deepEqual(parseJson(run(0, 'echo', 'spell-evolve', scar)), { accepted: true });
  assert.equal(field(decision('spell-evolve', '999'), 'conserved'), false);
  assert.equal(field(decision('spell-evolve', '--record-wake'), 'wake'), true);
  assert.equal(field(decision('spell-evolve'), 'wake'), false);
  for (const id of ['MGQ-260', 'GQ-023']) {
    assert.equal(field(parseJson(run(0, 'gq-lookup', id)), 'id'), id);
    run(0, 'gq-echo', id, scar);
    assert.equal(field(decision(id, '--record-wake'), 'wake'), true);
    assert.equal(field(decision(id), 'wake'), false);
  }
  assert.ok(field(parseJson(run(0, 'gq-lookup', 'MGQ-001')), 'cliff'));
  run(1, 'gq-lookup', 'MGQ-999');
  run(1, 'steward-check', 'GQ-999');
});

test('each Stratum 14 query retrieves its own decision first', () => {
  const queries = ['spell manifest seal', 'grimoire skill shadowing', 'superintelligence realm collision', 'anti-larp contract',
    'stigmergic stewards echoes', 'metamagic token conservation', 'abjuration review fence', 'living god questions',
    'moonshot pack 13', 'SASR world spell discovery'];
  for (const [i, query] of queries.entries()) {
    const result = compileCorpusBrief(query, { repoDir: repo, corpusDir: join(repo, 'corpus') });
    assert.equal(result.principles[0]?.id, 'S14-' + String(i + 1).padStart(3, '0'), query);
  }
});

test('SISO_GOD_QUESTIONS_BANK answers MGQ and PGQ rows first and the canary answers the rest', t => {
  const dir = mkdtempSync(join(tmpdir(), 'spell-bank-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['spells', 'GOD-QUESTIONS']) cpSync(join(repo, name), join(dir, name), { recursive: true });
  const bank = join(dir, 'bank'), bare = join(dir, 'bare');
  mkdirSync(bank);
  mkdirSync(bare);
  writeFileSync(join(bank, 'moonshot-questions.jsonl'), '{"id":"MGQ-100","question":"row"}\n{"id":"MGQ-101"}\n');
  writeFileSync(join(bank, 'context.json'), JSON.stringify({ 'MGQ-100': { question: 'context', cliff: 'c' }, 'MGQ-101': 'flat' }));
  writeFileSync(join(bank, 'pantheon-16-realms.jsonl'), '{"id":"PGQ-001","realm_id":"R01"}\n');
  writeFileSync(join(bare, 'moonshot-questions.jsonl'), '{"id":"MGQ-100"}\n');
  function run(env: Record<string, string>, ...args: string[]) {
    const lines: string[] = [];
    const status = spellCli(args, dir, line => { lines.push(line); return true; }, env);
    return { status, out: lines.join('\n') };
  }
  const full = { SISO_GOD_QUESTIONS_BANK: bank };
  for (const id of ['MGQ-100', 'PGQ-001']) assert.deepEqual(run({}, 'gq-lookup', id), { status: 1, out: '' });
  assert.deepEqual(parseJson(run(full, 'gq-lookup', 'MGQ-100').out), { question: 'row', cliff: 'c', id: 'MGQ-100' });
  assert.deepEqual(parseJson(run(full, 'gq-lookup', 'MGQ-101').out), { id: 'MGQ-101' });
  assert.deepEqual(parseJson(run(full, 'gq-lookup', 'PGQ-001').out), { id: 'PGQ-001', realm_id: 'R01' });
  assert.deepEqual(parseJson(run({ SISO_GOD_QUESTIONS_BANK: bare }, 'gq-lookup', 'MGQ-100').out), { id: 'MGQ-100' });
  assert.deepEqual(run({ SISO_GOD_QUESTIONS_BANK: bare }, 'gq-lookup', 'PGQ-001'), { status: 1, out: '' });
  assert.ok(field(parseJson(run(full, 'gq-lookup', 'MGQ-001').out), 'cliff'));
  assert.deepEqual(run(full, 'gq-lookup', 'MGQ-999'), { status: 1, out: '' });
  assert.equal(field(parseJson(run(full, 'steward-check', 'PGQ-001').out), 'wake'), false);
  assert.equal(run({}, 'steward-check', 'PGQ-001').status, 1);
  assert.match(run({}, 'gq-lookup').out, /SISO_GOD_QUESTIONS_BANK=<dir>/);
});
