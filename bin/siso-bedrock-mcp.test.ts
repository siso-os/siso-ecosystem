import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { field, isRecord, parseJson } from '../packages/contract/contract.api.ts';
import { makeTmp, put, runTs } from '../test-support/support.ts';
import { handleMessage } from './siso-bedrock-mcp.ts';

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', method, params, id: 0 });
const call = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
const actions = ['bedrock_adopt', 'bedrock_fix', 'bedrock_init', 'bedrock_release', 'bedrock_ship', 'bedrock_sync'];
function fixture(t: TestContext) {
  const repo = makeTmp(t, 'project');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  put(repo, { 'code.ts': 'export const v = [3, 1, 2].sort();\n' });
  return repo;
}
function content(response: unknown, failed = false) {
  const result = field(response, 'result');
  assert.equal(field(result, 'isError'), failed, JSON.stringify(response));
  const blocks = field(result, 'content');
  assert.ok(Array.isArray(blocks));
  const text = field(blocks[0], 'text');
  assert.equal(field(blocks[0], 'type'), 'text');
  assert.ok(typeof text === 'string');
  return parseJson(text);
}

test('stdio negotiates versions, preserves ids and recovers after malformed input without replying to notifications', (t) => {
  const repo = fixture(t);
  const lines = [
    '{', '[]', JSON.stringify({ ...rpc('initialize', { protocolVersion: '2024-11-05' }), id: 'start' }),
    '{"jsonrpc":"2.0","method":"notifications/initialized"}', JSON.stringify(rpc('ping')),
    JSON.stringify(rpc('tools/list')), JSON.stringify(call('bedrock_inspect', { repo })),
    JSON.stringify(call('bedrock_fix', { repo, dryRun: true })).replace('"dryRun":true', '"dryRun":true,"dryRun":false'),
    JSON.stringify(rpc('missing')), JSON.stringify(call('bedrock_ship', {})),
  ];
  const child = runTs('bin/siso-bedrock-mcp.ts', [], { input: lines.join('\r\n') + '\n' });
  assert.equal(child.status, 0, child.stderr);
  const rows = child.stdout.trim().split('\n').map(parseJson);
  assert.equal(rows.length, 9);
  assert.deepEqual(rows.map(row => field(field(row, 'error'), 'code')), [-32700, -32600, undefined, undefined, undefined, undefined, -32700, -32601, -32602]);
  assert.deepEqual(rows.slice(2, 4).map(row => field(row, 'id')), ['start', 0]);
  assert.equal(field(field(rows[2], 'result'), 'protocolVersion'), '2024-11-05');
  const list = field(field(rows[4], 'result'), 'tools');
  assert.ok(Array.isArray(list));
  assert.deepEqual(list.filter(tool => !field(field(tool, 'annotations'), 'readOnlyHint')).map(tool => String(field(tool, 'name'))).toSorted(), actions);
  for (const tool of list) {
    assert.deepEqual(field(field(tool, 'inputSchema'), 'required'), ['repo']);
    assert.equal(field(field(tool, 'inputSchema'), 'additionalProperties'), false);
  }
  assert.match(JSON.stringify(content(rows[5])), /"filesScanned":1/);
});

test('protocol enum keeps supported versions, negotiates unknown ones and refuses nonstrings', async () => {
  const init = (protocolVersion: unknown) => handleMessage(rpc('initialize', { protocolVersion }));
  assert.equal(field(field(await init('future'), 'result'), 'protocolVersion'), '2025-11-25');
  assert.equal(field(field(await init(4), 'error'), 'code'), -32602);
  assert.equal(field(field(await handleMessage({ ...rpc('ping'), id: {} }), 'error'), 'code'), -32600);
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'tools/call', params: {} }), null);
});

test('all actions preview by default and on request, preserving the worktree', async (t) => {
  const repo = fixture(t);
  const before = readdirSync(repo);
  for (const name of actions) {
    for (const extra of [{}, { dryRun: true }]) {
      const plan = content(await handleMessage(call(name, { repo, ...extra })));
      assert.equal(field(plan, 'dryRun'), true);
      if (name === 'bedrock_fix') assert.equal(field(plan, 'fixable'), 1);
      else assert.equal(field(plan, 'action'), name);
    }
  }
  assert.deepEqual(readdirSync(repo), before);
  assert.equal(readFileSync(join(repo, 'code.ts'), 'utf8'), 'export const v = [3, 1, 2].sort();\n');
});

test('reject absent, non-repository and malformed targets, undeclared options and invalid action values', async (t) => {
  const repo = fixture(t);
  for (const name of [...actions, 'bedrock_status', 'bedrock_verify']) {
    for (const args of [null, [], {}, { repo: '' }, { repo: 5 }, { repo: join(repo, 'missing') }, { repo: makeTmp(t) }, { repo, force: true }]) {
      assert.equal(field(field(await handleMessage(call(name, args)), 'error'), 'code'), -32602);
    }
  }
  for (const request of [call('bedrock_verify', { repo, dryRun: true }), call('bedrock_init', { repo, name: '../bad' }),
    call('bedrock_ship', { repo, dryRun: 'false' }), call('bedrock_release', { repo, kind: '--force' }),
    call('bedrock_adopt', { repo, module: 'unknown' }), call('unknown', { repo }), rpc('tools/call', [])]) {
    assert.equal(field(field(await handleMessage(request), 'error'), 'code'), -32602);
  }
});

test('reads report missing locks, invalid wiring and repository law failures without running project scripts', async (t) => {
  const repo = fixture(t);
  const read = async (name: string, failed = false) => content(await handleMessage(call('bedrock_' + name, { repo })), failed);
  assert.deepEqual(await read('status'), { kitVersion: null, wiring: false });
  assert.match(JSON.stringify(await read('doctor', true)), /kit.lock/);
  assert.equal(field(await read('wiring', true), 'ok'), false);
  assert.match(JSON.stringify(await read('verify', true)), /tz-utc/);
  put(repo, { 'AGENTS.md': '', 'CLAUDE.md': '', '.github/workflows/check.yml': 'env:\n  TZ: UTC\n' });
  const checked = await read('check');
  assert.ok(isRecord(checked));
  assert.deepEqual(checked['findings'], []);
});

test('siso bedrock-mcp subcommand exposes read-only frontdoor-counts and wiring-audit tools over stdio', () => {
  const root = join(import.meta.dirname, '..');
  const lines = [
    JSON.stringify({ ...rpc('initialize', { protocolVersion: '2025-11-25' }), id: 1 }),
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    JSON.stringify({ ...rpc('tools/list'), id: 2 }),
    JSON.stringify({ ...call('bedrock_frontdoor_counts', { repo: root }), id: 3 }),
    JSON.stringify({ ...call('bedrock_wiring_audit', { repo: root }), id: 4 }),
  ];
  const child = runTs('bin/siso.ts', ['bedrock-mcp'], { input: lines.join('\n') + '\n' });
  assert.equal(child.status, 0, child.stderr);
  const rows = child.stdout.trim().split('\n').map(parseJson);
  assert.equal(rows.length, 4);
  const listed = field(field(rows[1], 'result'), 'tools');
  assert.ok(Array.isArray(listed));
  const names = new Set(listed.map((t) => String(field(t, 'name'))));
  for (const required of ['bedrock_doctor', 'bedrock_check', 'bedrock_frontdoor_counts', 'bedrock_wiring_audit']) {
    assert.ok(names.has(required), `missing tool ${required}`);
  }
  const frontdoor = content(rows[2]);
  assert.equal(field(frontdoor, 'ok'), true);
  assert.equal(field(field(frontdoor, 'data'), 'schema'), 'siso.frontdoor-counts/1');
  const wiring = content(rows[3]);
  assert.equal(field(wiring, 'ok'), true);
  assert.deepEqual(field(wiring, 'data'), []);
});
