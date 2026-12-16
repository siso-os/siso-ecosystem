// pg-template-pool without a server: the executor is a recorder, so every argv, every statement, the identifier wall,
// the clone naming and the teardown order (including teardown after a failed start) are pinned exactly.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';
import { cloneSql, clusterArgs, psqlArgs, TemplatePool, templateIdent, templateSql } from './index.ts';
import type { PgExec, PgTool } from './index.ts';

interface Call { readonly tool: PgTool; readonly args: readonly string[]; readonly input: string | undefined }
function recorder(fail?: (c: Call) => boolean): { exec: PgExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: PgExec = (tool, args, input) => {
    const c = { tool, args, input };
    calls.push(c);
    if (fail?.(c)) throw new Error(`planted ${tool} failure`);
    return input?.startsWith('SELECT') ? '0\n' : '';
  };
  return { exec, calls };
}
const scripts = (calls: readonly Call[]): string[] =>
  calls.filter((c) => c.tool === 'psql').map((c) => `${c.args[c.args.indexOf('-d') + 1] ?? ''}: ${c.input ?? ''}`);

describe('pg-template-pool: the pure plan', () => {
  test('template identifiers are checked before they reach SQL', () => {
    assert.equal(templateIdent('template_main'), 'template_main');
    for (const bad of ['main', 'template_', 'template_Main', 'template_a;DROP', 'template_1a', `template_${'a'.repeat(42)}`]) {
      assert.throws(() => templateIdent(bad), /not a template identifier/, bad);
    }
    assert.throws(() => cloneSql('t_1; DROP DATABASE x', 'template_main'), /not a clone identifier/);
  });

  test('the cluster is private: a socket in its own dir, no TCP listener, no durability work', () => {
    const a = clusterArgs('/tmp/pg-tpl-x', 6543);
    assert.deepEqual(a.initdb, ['-D', '/tmp/pg-tpl-x/data', '-U', 'postgres', '-A', 'trust', '--no-sync', '--locale=C', '-E', 'UTF8']);
    const opts = a.start[a.start.indexOf('-o') + 1] ?? '';
    for (const want of ['-k /tmp/pg-tpl-x', '-p 6543', "listen_addresses=''", 'fsync=off', 'synchronous_commit=off', 'full_page_writes=off']) {
      assert.ok(opts.includes(want), want);
    }
    assert.deepEqual(a.stop, ['-D', '/tmp/pg-tpl-x/data', '-w', '-m', 'immediate', 'stop']);
    assert.deepEqual(psqlArgs('/tmp/pg-tpl-x', 'postgres', 6543),
      ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-h', '/tmp/pg-tpl-x', '-p', '6543', '-U', 'postgres', '-d', 'postgres', '-f', '-']);
  });

  test('a template is created, migrated, then sealed; a clone is a FILE_COPY of it', () => {
    assert.deepEqual(templateSql('template_main'),
      { create: 'CREATE DATABASE template_main', seal: 'ALTER DATABASE template_main WITH IS_TEMPLATE true ALLOW_CONNECTIONS false' });
    assert.equal(cloneSql('t_7', 'template_main'), 'CREATE DATABASE t_7 TEMPLATE template_main STRATEGY FILE_COPY');
    assert.equal(cloneSql('t_7', 'template_main', 'WAL_LOG'), 'CREATE DATABASE t_7 TEMPLATE template_main STRATEGY WAL_LOG');
  });
});

describe('pg-template-pool: the lifecycle through a recording executor', () => {
  test('start builds every template in order, clones get unique names, close stops then removes the dir', () => {
    const r = recorder();
    const pool = TemplatePool.start({ template_main: 'CREATE TABLE marker(n int)', template_other: 'CREATE TABLE other(n int)' }, { exec: r.exec });
    try {
      assert.ok(existsSync(pool.root));
      assert.deepEqual(r.calls.slice(0, 2).map((c) => [c.tool, c.args.at(-1)]), [['initdb', 'UTF8'], ['pg_ctl', 'start']]);
      assert.deepEqual(scripts(r.calls), [
        'postgres: CREATE DATABASE template_main', 'template_main: CREATE TABLE marker(n int)',
        'postgres: ALTER DATABASE template_main WITH IS_TEMPLATE true ALLOW_CONNECTIONS false',
        'postgres: CREATE DATABASE template_other', 'template_other: CREATE TABLE other(n int)',
        'postgres: ALTER DATABASE template_other WITH IS_TEMPLATE true ALLOW_CONNECTIONS false',
      ]);
      assert.deepEqual([pool.clone('template_main'), pool.clone('template_main'), pool.clone('template_other')], ['t_1', 't_2', 't_3']);
      assert.equal(scripts(r.calls).at(-1), 'postgres: CREATE DATABASE t_3 TEMPLATE template_other STRATEGY FILE_COPY');
      assert.equal(pool.sql('t_1', 'SELECT count(*) FROM marker'), '0\n');
      assert.throws(() => pool.clone('template_missing'), /unknown template/);
    } finally {
      pool.close();
    }
    assert.deepEqual(r.calls.at(-1)?.args.slice(-2), ['immediate', 'stop']);
    assert.equal(existsSync(pool.root), false);
    const n = r.calls.length;
    pool.close();
    assert.equal(r.calls.length, n, 'close is idempotent');
    assert.throws(() => pool.sql('t_1', 'SELECT 1'), /closed/);
  });

  test('a failed migration tears the started cluster down before the error surfaces', () => {
    const r = recorder((c) => c.input === 'BROKEN SQL');
    assert.throws(() => TemplatePool.start({ template_main: 'BROKEN SQL' }, { exec: r.exec }), /planted psql failure/);
    const last = r.calls.at(-1);
    assert.deepEqual([last?.tool, last?.args.at(-1)], ['pg_ctl', 'stop']);
    const root = r.calls[0]?.args[1]?.replace(/\/data$/, '') ?? '';
    assert.ok(root !== '' && !existsSync(root), 'the cluster dir is removed');
  });

  test('a failed initdb never tries to stop a cluster that never started', () => {
    const r = recorder((c) => c.tool === 'initdb');
    assert.throws(() => TemplatePool.start({ template_main: '' }, { exec: r.exec }), /planted initdb failure/);
    assert.deepEqual(r.calls.map((c) => c.tool), ['initdb']);
  });

  test('no schema and a bad template name are refused before anything runs', () => {
    const r = recorder();
    assert.throws(() => TemplatePool.start({}, { exec: r.exec }), /at least one template/);
    assert.throws(() => TemplatePool.start({ main: 'x' }, { exec: r.exec }), /not a template identifier/);
    assert.equal(r.calls.length, 0);
  });
});
