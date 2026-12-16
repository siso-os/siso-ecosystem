import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { checkSystemdContract, checkSystemdContractAt, parseUnit } from './systemd-deploy-contract-gate.ts';
import { codes, tempTree, tree } from './test-util.ts';

const opts = { liveMarkers: ['live', 'show'], execRoots: { '/opt/app/current/': '' }, healthPaths: ['/healthz'] };
const goodService = [
  '[Unit]', 'Description=api', '', '[Service]', 'Slice=show.slice', 'OOMPolicy=continue', 'ProtectSystem=strict',
  'StateDirectory=app', 'ReadWritePaths=/var/lib/app', 'Environment=DATA_DIR=/var/lib/app/data',
  'ExecStart=/usr/bin/node \\', '  /opt/app/current/bin/server.ts', '', '[Install]', 'WantedBy=multi-user.target',
].join('\n');
const server = "app.get('/healthz', (_req, res) => res.json({ ok: true, sha: process.env.GIT_SHA }));\n";
const existing = new Set(['bin/server.ts']);

describe('systemd-deploy-contract-gate', () => {
  test('parses sections, continuations and key resets', () => {
    const u = parseUnit('[Service]\nExecStart=/a \\\n  b\nEnvironment=A=1\nEnvironment=\nEnvironment=B=2\n');
    assert.deepEqual(u.get('Service.ExecStart'), ['/a    b']);
    assert.deepEqual(u.get('Service.Environment'), ['B=2']);
  });

  test('passes a unit that keeps the whole contract', () => {
    const files = { 'deploy/api.service': goodService, 'deploy/show.slice': '[Slice]\nMemoryMax=8G\n', 'bin/server.ts': server };
    const r = checkSystemdContract(tree(files), existing, opts);
    assert.deepEqual(codes(r), []);
    assert.equal(r.ok, true);
    assert.equal(r.stats['healthHandlers'], 1);
  });

  test('FAILS on OOMPolicy=stop inside a live slice', () => {
    const unit = goodService.replace('OOMPolicy=continue', 'OOMPolicy=stop');
    const r = checkSystemdContract(tree({ 'deploy/api.service': unit, 'bin/server.ts': server }), existing, opts);
    assert.deepEqual(codes(r), ['oom-stop-on-live']);
  });

  test('FAILS when StateDirectory and ReadWritePaths disagree, and when a strict unit cannot write its state', () => {
    const mismatch = goodService.replace('StateDirectory=app', 'StateDirectory=app-data');
    const r = checkSystemdContract(tree({ 'deploy/api.service': mismatch, 'bin/server.ts': server }), existing, opts);
    assert.deepEqual(codes(r), ['state-dir-mismatch']);
    const unwritable = goodService.replace('StateDirectory=app\n', '').replace('ReadWritePaths=/var/lib/app\n', '');
    const r2 = checkSystemdContract(tree({ 'deploy/api.service': unwritable, 'bin/server.ts': server }), existing, opts);
    assert.deepEqual(codes(r2), ['state-path-unwritable']);
  });

  test('FAILS when ExecStart is missing or points at a release file not in the repo', () => {
    const broken = goodService.replace('bin/server.ts', 'bin/serve.ts');
    const files = { 'deploy/api.service': broken, 'deploy/w.service': '[Service]\nType=simple\n', 'bin/server.ts': server };
    const r = checkSystemdContract(tree(files), existing, opts);
    assert.deepEqual(codes(r), ['exec-start-missing', 'exec-target-missing']);
  });

  test('FAILS when the health handler has no sha/commit field; warns on a relative ExecStart', () => {
    const unit = goodService.replace('ExecStart=/usr/bin/node', 'ExecStart=node');
    const server2 = "app.get('/healthz', (_q, s) => s.json({ ok: true }));\n";
    const r = checkSystemdContract(tree({ 'deploy/api.service': unit, 'bin/server.ts': server2 }), existing, opts);
    assert.deepEqual(codes(r), ['exec-start-relative', 'health-without-sha']);
    assert.equal(r.ok, false);
  });

  test('reads a real tree from disk', () => {
    const t = tempTree({
      'deploy/live-api.service': '[Service]\nOOMPolicy=stop\nExecStart=/usr/bin/true\n',
      'bin/h.ts': "route('/healthz', () => ({ commit }));\n",
    });
    after(() => t.cleanup());
    const r = checkSystemdContractAt(t.dir, opts);
    assert.deepEqual(codes(r), ['oom-stop-on-live']);
  });
});

describe('systemd-deploy-contract-gate health detection', () => {
  test('only registered handlers count; a client probe of /healthz is not a handler', () => {
    const files = tree({
      'deploy/api.service': goodService,
      'bin/server.ts': server,
      'ops/smoke.ts': "const r = await fetch(base + '/healthz');\nconst paths = ['/healthz'];\n",
      'bin/raw.ts': "if (url.pathname === '/healthz') return json({ ok: true });\n",
    });
    const r = checkSystemdContract(files, existing, opts);
    assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`), ['health-without-sha bin/raw.ts:1']);
    assert.equal(r.stats['healthHandlers'], 2);
  });
});

describe('systemd-deploy-contract-gate handler shapes', () => {
  test('follows a handler passed by name, skips aliases and probe lists, reads method+path route tables', () => {
    const files = tree({
      'deploy/api.service': goodService,
      'bin/a.ts': "app.get('/healthz', healthHttp);\nfunction healthHttp() { return { ok: true, sha: SHA }; }\n",
      'bin/b.ts': "if (url.pathname === '/healthz') req.url = '/health';\n",
      'ops/probe.ts': "const probes = [{ id: 'h', path: '/healthz', kind: 'json' }];\n",
      'bin/c.ts': "const table = [{ method: 'GET', path: '/healthz', handle: () => ({ ok: true }) }];\n",
    });
    const r = checkSystemdContract(files, existing, { ...opts, healthPaths: ['/health', '/healthz'] });
    assert.deepEqual(r.findings.map((f) => `${f.code} ${f.subject}`), ['health-without-sha bin/c.ts:1']);
    assert.equal(r.stats['healthHandlers'], 2);
  });
});
