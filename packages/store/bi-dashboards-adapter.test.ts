// Unit tests for the bi-dashboards adapter (twin fixture, read-only SQL, money wire, BigInt sums, RBAC, live fetch).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BiDashboardsAdapterError,
  DEFAULT_BI_DASHBOARDS_FIXTURE_PATH,
  buildStructuredQuestionSql,
  createBiDashboardsAdapter,
  createBiDashboardsTwin,
  loadBiDashboardsTwinFixture,
  parseBiMinorMoney,
  sumBiMoneyByCurrency,
  validateReadOnlySql,
  type BiDashboardsErrorCode,
  type BiDashboardsPort,
  type BiQueryColumn,
} from './bi-dashboards-adapter.ts';
import type { ActorContext, AdapterMode } from './support-inbox-adapter.ts';

const READER: ActorContext = { seatId: 'seat-read', capabilities: ['reports.read'] };
const WRITER: ActorContext = { seatId: 'seat-write', capabilities: ['reports.read', 'reports.write'] };
const NONE: ActorContext = { seatId: 'seat-none', capabilities: [] };
const SYNTH_SECRET = ['sk', 'ant', 'api03', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');

const hasErr = (code: BiDashboardsErrorCode, snippet: string) => (err: unknown): boolean =>
  err instanceof BiDashboardsAdapterError
  && err.name === 'BiDashboardsAdapterError'
  && err.code === code
  && err.message.includes(snippet);

const isErr = (code: BiDashboardsErrorCode) => (err: unknown): boolean =>
  err instanceof BiDashboardsAdapterError && err.name === 'BiDashboardsAdapterError' && err.code === code;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('twin fixture loads synthetic BI seed and validates money contract', () => {
  const fixture = loadBiDashboardsTwinFixture(DEFAULT_BI_DASHBOARDS_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'bi-dashboards');
  assert.equal(fixture.version, '0.1.0');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.upstream, 'metabase/metabase');
  assert.deepEqual(fixture.moneyContract, {
    touchesMoney: true,
    unit: 'integer-minor',
    wire: 'int-string+iso4217',
    floatsAllowed: false,
    ledgerSync: 'read-only',
  });
  assert.equal(fixture.tables.length, 2);
  assert.equal(fixture.questions.length, 2);
  assert.equal(fixture.dashboards.length, 1);
  assert.equal(fixture.dashboards[0]?.cards.length, 2);
  assert.equal(fixture.questions[0]?.ledgerSync, 'read-only');
  assert.equal(fixture.questions[0]?.compiledSql, 'SELECT order_id, channel, net_revenue FROM orders');
  assert.equal(fixture.questions[0]?.columns[2]?.kind, 'money');
  const raw = JSON.stringify(fixture);
  assert.equal(raw.includes('@'), false);
  const direct: BiDashboardsPort = createBiDashboardsTwin();
  assert.ok(direct);
});

const VALID_FIXTURE_BASE = {
  schema: 'siso.twin-fixture/1',
  block: 'bi-dashboards',
  version: '0.1.0',
  syntheticOnly: true,
  upstream: 'metabase/metabase',
  moneyContract: {
    touchesMoney: true,
    unit: 'integer-minor',
    wire: 'int-string+iso4217',
    floatsAllowed: false,
    ledgerSync: 'read-only',
  },
  tables: [],
  questions: [],
  dashboards: [],
};
const VALID_FIXTURE_QUESTION = {
  id: 'q-1',
  name: 'Orders',
  description: 'desc',
  display: 'table',
  databaseId: 1,
  query: { kind: 'sql', sql: 'SELECT order_id FROM orders' },
  compiledSql: 'SELECT order_id FROM orders',
  columns: [{ name: 'order_id', kind: 'text' }],
  ledgerSync: 'read-only',
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
};

test('loadBiDashboardsTwinFixture rejects malformed schema, contracts, tables, questions, and dashboards', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bi-fixture-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (name: string, data: unknown): string => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  };
  const validBase = VALID_FIXTURE_BASE;
  const validQuestion = VALID_FIXTURE_QUESTION;

  assert.throws(() => loadBiDashboardsTwinFixture(write('arr.json', [])), hasErr('BAD_INPUT', 'JSON object'));
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('schema.json', { ...validBase, schema: 'wrong/1' })),
    hasErr('BAD_INPUT', 'schema or block id'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('block.json', { ...validBase, block: 'other' })),
    hasErr('BAD_INPUT', 'schema or block id'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('synth.json', { ...validBase, syntheticOnly: false })),
    hasErr('BAD_INPUT', 'syntheticOnly=true'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('missing-tables.json', { ...validBase, tables: 'bad' })),
    hasErr('BAD_INPUT', 'tables, questions, and dashboards'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('bad-ver.json', { ...validBase, version: '' })),
    hasErr('BAD_INPUT', 'fixture.version'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('bad-up.json', { ...validBase, upstream: '' })),
    hasErr('BAD_INPUT', 'fixture.upstream'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('missing-q.json', { ...validBase, questions: null })),
    hasErr('BAD_INPUT', 'tables, questions, and dashboards'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('missing-d.json', { ...validBase, dashboards: 1 })),
    hasErr('BAD_INPUT', 'tables, questions, and dashboards'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('mc-obj.json', { ...validBase, moneyContract: null })),
    hasErr('MONEY_CONTRACT_VIOLATION', 'must be an object'),
  );
  for (const [key, val] of [
    ['touchesMoney', false],
    ['unit', 'float'],
    ['wire', 'decimal'],
    ['floatsAllowed', true],
    ['ledgerSync', 'post-journal'],
  ] as const) {
    assert.throws(
      () => loadBiDashboardsTwinFixture(
        write(`mc-${key}.json`, { ...validBase, moneyContract: { ...validBase.moneyContract, [key]: val } }),
      ),
      hasErr('MONEY_CONTRACT_VIOLATION', 'floatsAllowed=false'),
    );
  }
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('tbl-obj.json', { ...validBase, tables: ['bad'] })),
    hasErr('BAD_INPUT', 'tables[0] must be an object'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('tbl-arr.json', { ...validBase, tables: [{ name: 't', columns: 'x', rows: [] }] })),
    hasErr('BAD_INPUT', 'columns and rows arrays'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('tbl-rows.json', { ...validBase, tables: [{ name: 't', columns: [], rows: 'x' }] })),
    hasErr('BAD_INPUT', 'columns and rows arrays'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('col-obj.json', {
      ...validBase,
      tables: [{ name: 't', columns: [null], rows: [] }],
    })),
    hasErr('BAD_INPUT', 'columns[0] must be an object'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('col-kind.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 'c', kind: 'float' }], rows: [] }],
    })),
    hasErr('BAD_INPUT', 'kind is invalid'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('col-cur-nonmoney.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 'c', kind: 'text', currency: 'USD' }], rows: [] }],
    })),
    hasErr('BAD_INPUT', 'only allowed on money columns'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('col-cur-bad.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 'c', kind: 'money', currency: 'us' }], rows: [] }],
    })),
    hasErr('MONEY_CONTRACT_VIOLATION', 'ISO-4217'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('row-obj.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 'c', kind: 'text' }], rows: ['bad'] }],
    })),
    hasErr('UPSTREAM', 'must be an object'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('row-int.json', {
      ...validBase,
      tables: [{
        name: 't',
        columns: [{ name: 'n', kind: 'integer' }],
        rows: [{ n: JSON.parse('1.5') as unknown }],
      }],
    })),
    hasErr('BAD_INPUT', 'safe integer or null'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('row-bool.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 'b', kind: 'boolean' }], rows: [{ b: 'yes' }] }],
    })),
    hasErr('BAD_INPUT', 'boolean or null'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('row-text.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 's', kind: 'text' }], rows: [{ s: 42 }] }],
    })),
    hasErr('BAD_INPUT', 'string or null'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('row-secret.json', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 's', kind: 'text' }], rows: [{ s: SYNTH_SECRET }] }],
    })),
    hasErr('SECRET_REJECTED', 'Anthropic API key'),
  );
  const loadedNullable = loadBiDashboardsTwinFixture(write('row-null.json', {
    ...validBase,
    tables: [{
      name: 't',
      columns: [
        { name: 's', kind: 'text' },
        { name: 'n', kind: 'integer' },
        { name: 'b', kind: 'boolean' },
        { name: 'ts', kind: 'timestamp' },
        { name: 'm', kind: 'money' },
      ],
      rows: [{ s: null, n: null, b: null, ts: null, m: null }, {}],
    }],
  }));
  assert.equal(loadedNullable.tables[0]?.rows[0]?.['m'], null);
  assert.equal(loadedNullable.tables[0]?.rows[1]?.['s'], null);
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('q-obj.json', { ...validBase, questions: [1] })),
    hasErr('UPSTREAM', 'questions[0] must be an object'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('q-sync.json', {
      ...validBase,
      questions: [{ ...validQuestion, ledgerSync: 'post-journal' }],
    })),
    hasErr('MONEY_CONTRACT_VIOLATION', 'ledgerSync must be "read-only"'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('q-cols.json', {
      ...validBase,
      questions: [{ ...validQuestion, columns: 'bad' }],
    })),
    hasErr('UPSTREAM', 'columns must be an array'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('q-desc.json', {
      ...validBase,
      questions: [{ ...validQuestion, description: 123 }],
    })),
    hasErr('BAD_INPUT', 'description must be a string'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('d-obj.json', { ...validBase, dashboards: [null] })),
    hasErr('UPSTREAM', 'dashboards[0] must be an object'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('d-cards.json', {
      ...validBase,
      dashboards: [{ id: 'd-1', name: 'D', cards: 'bad', createdAt: 'x', updatedAt: 'x' }],
    })),
    hasErr('UPSTREAM', 'cards must be an array'),
  );
  assert.throws(
    () => loadBiDashboardsTwinFixture(write('d-card-obj.json', {
      ...validBase,
      dashboards: [{ id: 'd-1', name: 'D', cards: ['bad'], createdAt: 'x', updatedAt: 'x' }],
    })),
    hasErr('UPSTREAM', 'cards[0] must be an object'),
  );
});

test('loadBiDashboardsTwinFixture reports exact field labels for nested invalid values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bi-fixture-labels-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (name: string, data: unknown): string => {
    const filePath = join(dir, name);
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  };
  const validBase = VALID_FIXTURE_BASE;
  const validQuestion = VALID_FIXTURE_QUESTION;
  const badFieldCases: readonly (readonly [string, unknown, BiDashboardsErrorCode, string])[] = [
    ['lbl-t-name', { ...validBase, tables: [{ name: 'bad-name', columns: [], rows: [] }] }, 'BAD_INPUT', 'tables[0].name'],
    ['lbl-t-secret', {
      ...validBase,
      tables: [{ name: 't', columns: [{ name: 's', kind: 'text' }], rows: [{ s: SYNTH_SECRET }] }],
    }, 'SECRET_REJECTED', 'tables[0].rows[0].s'],
    ['lbl-q-id', { ...validBase, questions: [{ ...validQuestion, id: 'bad id' }] }, 'BAD_INPUT', 'questions[0].id'],
    ['lbl-q-disp', { ...validBase, questions: [{ ...validQuestion, display: 'map' }] }, 'BAD_INPUT', 'questions[0].display'],
    ['lbl-q-db', { ...validBase, questions: [{ ...validQuestion, databaseId: 0 }] }, 'BAD_INPUT', 'questions[0].databaseId'],
    ['lbl-q-ca', { ...validBase, questions: [{ ...validQuestion, createdAt: '' }] }, 'BAD_INPUT', 'questions[0].createdAt'],
    ['lbl-q-ua', { ...validBase, questions: [{ ...validQuestion, updatedAt: '' }] }, 'BAD_INPUT', 'questions[0].updatedAt'],
    ['lbl-q-kind', {
      ...validBase,
      questions: [{ ...validQuestion, query: { kind: 'mbql' } }],
    }, 'BAD_INPUT', 'questions[0].query.kind'],
    ['lbl-q-scols', {
      ...validBase,
      questions: [{ ...validQuestion, query: { kind: 'structured', table: 't', columns: [] } }],
    }, 'BAD_INPUT', 'questions[0].query.columns'],
    ['lbl-q-fval', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], filters: [{ column: 'a', op: '=', value: 3 / 2 }] },
      }],
    }, 'BAD_INPUT', 'questions[0].query.filters[0].value'],
    ['lbl-q-fcol', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], filters: [{ column: 'a-b', op: '=', value: 1 }] },
      }],
    }, 'BAD_INPUT', 'questions[0].query.filters[0].column'],
    ['lbl-q-ocol', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], orderBy: [{ column: 'a-b', direction: 'asc' }] },
      }],
    }, 'BAD_INPUT', 'questions[0].query.orderBy[0].column'],
    ['lbl-d-name', {
      ...validBase,
      dashboards: [{ id: 'd-1', name: '', cards: [], createdAt: 'x', updatedAt: 'x' }],
    }, 'BAD_INPUT', 'dashboards[0].name'],
    ['lbl-d-desc', {
      ...validBase,
      dashboards: [{ id: 'd-1', name: 'D', description: 99, cards: [], createdAt: 'x', updatedAt: 'x' }],
    }, 'BAD_INPUT', 'dashboards[0].description'],
    ['lbl-d-ca', {
      ...validBase,
      dashboards: [{ id: 'd-1', name: 'D', cards: [], createdAt: '', updatedAt: 'x' }],
    }, 'BAD_INPUT', 'dashboards[0].createdAt'],
    ['lbl-dc-id', {
      ...validBase,
      dashboards: [{
        id: 'd-1',
        name: 'D',
        cards: [{ id: 'bad id', questionId: 'q-1', row: 0, col: 0, sizeX: 1, sizeY: 1 }],
        createdAt: 'x',
        updatedAt: 'x',
      }],
    }, 'BAD_INPUT', 'cards[0].id'],
    ['lbl-dc-qid', {
      ...validBase,
      dashboards: [{
        id: 'd-1',
        name: 'D',
        cards: [{ id: 'c-1', questionId: 'bad id', row: 0, col: 0, sizeX: 1, sizeY: 1 }],
        createdAt: 'x',
        updatedAt: 'x',
      }],
    }, 'BAD_INPUT', 'cards[0].questionId'],
    ['lbl-dc-row', {
      ...validBase,
      dashboards: [{
        id: 'd-1',
        name: 'D',
        cards: [{ id: 'c-1', questionId: 'q-1', row: -1, col: 0, sizeX: 1, sizeY: 1 }],
        createdAt: 'x',
        updatedAt: 'x',
      }],
    }, 'BAD_INPUT', 'cards[0].row'],
    ['lbl-dc-col', {
      ...validBase,
      dashboards: [{
        id: 'd-1',
        name: 'D',
        cards: [{ id: 'c-1', questionId: 'q-1', row: 0, col: -1, sizeX: 1, sizeY: 1 }],
        createdAt: 'x',
        updatedAt: 'x',
      }],
    }, 'BAD_INPUT', 'cards[0].col'],
    ['lbl-dc-sy', {
      ...validBase,
      dashboards: [{
        id: 'd-1',
        name: 'D',
        cards: [{ id: 'c-1', questionId: 'q-1', row: 0, col: 0, sizeX: 1, sizeY: 0 }],
        createdAt: 'x',
        updatedAt: 'x',
      }],
    }, 'BAD_INPUT', 'cards[0].sizeY'],
    ['lbl-t-cur-mismatch', {
      ...validBase,
      tables: [{
        name: 't',
        columns: [{ name: 'm', kind: 'money', currency: 'USD' }],
        rows: [{ m: { amountMinor: '100', currency: 'EUR' } }],
      }],
    }, 'MONEY_CONTRACT_VIOLATION', 'expected USD, got EUR'],
    ['lbl-q-ftyp', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], filters: [{ column: 'a', op: '=', value: null }] },
      }],
    }, 'BAD_INPUT', 'string, integer, or boolean'],
    ['lbl-q-odir', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], orderBy: [{ column: 'a', direction: 'sideways' }] },
      }],
    }, 'BAD_INPUT', 'direction must be asc or desc'],
    ['lbl-q-tbl', {
      ...validBase,
      questions: [{ ...validQuestion, query: { kind: 'structured', table: 'bad-t', columns: ['a'] } }],
    }, 'BAD_INPUT', 'questions[0].query.table'],
    ['lbl-q-grp', {
      ...validBase,
      questions: [{
        ...validQuestion,
        query: { kind: 'structured', table: 't', columns: ['a'], groupBy: ['bad-g'] },
      }],
    }, 'BAD_INPUT', 'questions[0].query.groupBy[0]'],
    ['lbl-q-cols', {
      ...validBase,
      questions: [{ ...validQuestion, columns: [{ name: 'bad-c', kind: 'text' }] }],
    }, 'BAD_INPUT', 'questions[0].columns[0].name'],
  ];
  for (const [file, payload, code, snippet] of badFieldCases) {
    assert.throws(() => loadBiDashboardsTwinFixture(write(`${file}.json`, payload)), hasErr(code, snippet));
  }
});

test('validateReadOnlySql allows safe SELECT/WITH and blocks all mutating or unsafe SQL', () => {
  assert.equal(validateReadOnlySql('  SELECT order_id FROM orders  '), 'SELECT order_id FROM orders');
  assert.equal(validateReadOnlySql('SELECT order_id FROM orders;  '), 'SELECT order_id FROM orders;');
  assert.equal(
    validateReadOnlySql("SELECT 'DELETE FROM orders; ''DROP''' AS note FROM orders"),
    "SELECT 'DELETE FROM orders; ''DROP''' AS note FROM orders",
  );
  assert.equal(
    validateReadOnlySql('/* harmless */ -- line note\nWITH cte AS (SELECT id FROM orders) SELECT id FROM cte'),
    '/* harmless */ -- line note\nWITH cte AS (SELECT id FROM orders) SELECT id FROM cte',
  );

  for (const kw of [
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'CREATE', 'COPY', 'INTO',
  ]) {
    assert.throws(
      () => validateReadOnlySql(`WITH x AS (SELECT 1) ${kw.toLowerCase()} orders`),
      hasErr('READ_ONLY_VIOLATION', `mutating SQL keyword "${kw}"`),
    );
  }
  assert.throws(() => validateReadOnlySql('SELECT 1; SELECT 2'), hasErr('READ_ONLY_VIOLATION', 'stacked'));
  assert.throws(() => validateReadOnlySql('SELECT 1; DROP TABLE orders'), hasErr('READ_ONLY_VIOLATION', 'stacked'));
  assert.throws(() => validateReadOnlySql('SELECT 1-DROP FROM orders'), hasErr('READ_ONLY_VIOLATION', 'DROP'));
  assert.throws(() => validateReadOnlySql('EXPLAIN SELECT 1'), hasErr('READ_ONLY_VIOLATION', 'only SELECT or WITH'));
  assert.equal(validateReadOnlySql('SELECT/*c*/order_id FROM orders'), 'SELECT/*c*/order_id FROM orders');
  assert.equal(validateReadOnlySql("SELECT'a'FROM orders"), "SELECT'a'FROM orders");
  assert.throws(() => validateReadOnlySql('/* unclosed comment SELECT 1'), hasErr('READ_ONLY_VIOLATION', 'unclosed'));
  assert.throws(() => validateReadOnlySql('SELECT /*/ 1'), hasErr('READ_ONLY_VIOLATION', 'unclosed'));
  assert.throws(() => validateReadOnlySql("SELECT $$DELETE$$ FROM orders"), hasErr('READ_ONLY_VIOLATION', 'dollar'));
  assert.throws(() => validateReadOnlySql("SELECT $tag$hi$tag$ FROM orders"), hasErr('READ_ONLY_VIOLATION', 'dollar'));
  assert.throws(() => validateReadOnlySql("SELECT 'unterminated"), hasErr('BAD_INPUT', 'unclosed SQL string'));
  assert.throws(() => validateReadOnlySql('   '), hasErr('BAD_INPUT', 'non-empty string'));
  assert.throws(() => validateReadOnlySql(';'), hasErr('BAD_INPUT', 'must contain a SELECT or WITH'));
  assert.throws(
    () => validateReadOnlySql(["SELECT '", SYNTH_SECRET, "'"].join('')),
    hasErr('SECRET_REJECTED', 'sql contains an Anthropic API key'),
  );
});

test('money validation rejects floats, bad currencies, mismatches, and computes exact BigInt sums', () => {
  assert.deepEqual(parseBiMinorMoney({ amountMinor: '12500', currency: 'USD' }, 'USD'), {
    amountMinor: '12500',
    currency: 'USD',
  });
  assert.deepEqual(parseBiMinorMoney({ amountMinor: '-1500', currency: 'EUR' }), {
    amountMinor: '-1500',
    currency: 'EUR',
  });
  assert.throws(() => parseBiMinorMoney(JSON.parse('12.34') as unknown), hasErr('MONEY_CONTRACT_VIOLATION', 'object'));
  assert.throws(
    () => parseBiMinorMoney({ amountMinor: JSON.parse('12.34') as unknown, currency: 'USD' }),
    hasErr('MONEY_CONTRACT_VIOLATION', 'integer string'),
  );
  assert.throws(
    () => parseBiMinorMoney({ amountMinor: '12.34', currency: 'USD' }),
    hasErr('MONEY_CONTRACT_VIOLATION', 'integer string'),
  );
  assert.throws(
    () => parseBiMinorMoney({ amountMinor: '100', currency: 'usd' }),
    hasErr('MONEY_CONTRACT_VIOLATION', 'ISO-4217'),
  );
  assert.throws(
    () => parseBiMinorMoney({ amountMinor: '100', currency: 'EUR' }, 'USD'),
    hasErr('MONEY_CONTRACT_VIOLATION', 'expected USD, got EUR'),
  );

  const moneyCol: BiQueryColumn = { name: 'net_revenue', kind: 'money' };
  const huge = '9007199254740993';
  const totals = sumBiMoneyByCurrency([
    { net_revenue: { amountMinor: huge, currency: 'USD' } },
    { net_revenue: { amountMinor: '7', currency: 'USD' } },
    { net_revenue: { amountMinor: '-1500', currency: 'EUR' } },
    { net_revenue: { amountMinor: '4200', currency: 'EUR' } },
    { net_revenue: null },
    {},
  ], moneyCol);
  assert.deepEqual(totals, [
    { amountMinor: '2700', currency: 'EUR', wire: 'int-string+iso4217', ledgerSync: 'read-only' },
    { amountMinor: '9007199254741000', currency: 'USD', wire: 'int-string+iso4217', ledgerSync: 'read-only' },
  ]);
  assert.throws(
    () => sumBiMoneyByCurrency([], { name: 'channel', kind: 'text' }),
    hasErr('BAD_INPUT', 'not a money column'),
  );
});

test('buildStructuredQuestionSql builds parameterized read-only SQL and validates clauses', () => {
  const compiled = buildStructuredQuestionSql({
    kind: 'structured',
    table: 'orders',
    columns: ['channel', 'net_revenue'],
    filters: [
      { column: 'channel', op: '=', value: 'direct' },
      { column: 'order_count', op: '>=', value: 2 },
    ],
    groupBy: ['channel'],
    orderBy: [{ column: 'channel', direction: 'asc' }],
    limit: 25,
  });
  assert.deepEqual(compiled, {
    sql: 'SELECT channel, net_revenue FROM orders WHERE channel = $1 AND order_count >= $2 GROUP BY channel ORDER BY channel ASC LIMIT 25',
    params: ['direct', 2],
  });
  assert.deepEqual(
    buildStructuredQuestionSql({ kind: 'structured', table: 'orders', columns: ['order_id'] }),
    { sql: 'SELECT order_id FROM orders', params: [] },
  );
  assert.throws(
    () => buildStructuredQuestionSql({ kind: 'structured', table: 'bad-table', columns: ['id'] }),
    hasErr('BAD_INPUT', 'query.table must be a valid SQL identifier'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({ kind: 'structured', table: 'orders', columns: ['bad-col'] }),
    hasErr('BAD_INPUT', 'query.columns[0] must be a valid SQL identifier'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({ kind: 'structured', table: 'orders', columns: [] }),
    hasErr('BAD_INPUT', 'at least one column'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({
      kind: 'structured',
      table: 'orders',
      columns: ['channel'],
      filters: [{ column: 'order_count', op: '=', value: 3 / 2 }],
    }),
    hasErr('BAD_INPUT', 'safe integer'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({
      kind: 'structured',
      table: 'orders',
      columns: ['channel'],
      filters: [{ column: 'channel', op: '=', value: SYNTH_SECRET }],
    }),
    hasErr('SECRET_REJECTED', 'query.filters[0].value contains an Anthropic API key'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({
      kind: 'structured',
      table: 'orders',
      columns: ['channel'],
      filters: [{ column: 'channel', op: 'LIKE' as '=', value: 'a' }],
    }),
    hasErr('BAD_INPUT', 'unsupported filter operator'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({
      kind: 'structured',
      table: 'orders',
      columns: ['channel'],
      orderBy: [{ column: 'bad-ord', direction: 'asc' }],
    }),
    hasErr('BAD_INPUT', 'query.orderBy[0].column must be a valid SQL identifier'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({
      kind: 'structured',
      table: 'orders',
      columns: ['channel'],
      orderBy: [{ column: 'channel', direction: 'up' as 'asc' }],
    }),
    hasErr('BAD_INPUT', 'invalid sort direction'),
  );
  assert.throws(
    () => buildStructuredQuestionSql({ kind: 'structured', table: 'orders', columns: ['channel'], limit: 0 }),
    hasErr('BAD_INPUT', 'integer >= 1'),
  );
});

test('twin mode enforces RBAC, runs SQL/structured questions, sums money, and manages dashboards', async () => {
  let tick = 0;
  const mode: AdapterMode = 'twin';
  const adapter = createBiDashboardsAdapter({
    mode,
    now: () => `2026-12-25T10:00:${String(tick++).padStart(2, '0')}Z`,
  });

  await assert.rejects(() => adapter.listQuestions(NONE), hasErr('DENIED', 'reports.read'));
  await assert.rejects(() => adapter.runQuestion(NONE, 'q-revenue-orders'), hasErr('DENIED', 'reports.read'));
  await assert.rejects(() => adapter.listDashboards(NONE), hasErr('DENIED', 'reports.read'));
  await assert.rejects(
    () => adapter.createQuestion(READER, { name: 'X', query: { kind: 'sql', sql: 'SELECT order_id FROM orders' } }),
    hasErr('DENIED', 'reports.write'),
  );
  await assert.rejects(
    () => adapter.updateQuestion(READER, { id: 'q-revenue-orders', name: 'X' }),
    hasErr('DENIED', 'reports.write'),
  );
  await assert.rejects(() => adapter.createDashboard(READER, { name: 'X' }), hasErr('DENIED', 'reports.write'));
  await assert.rejects(
    () => adapter.updateDashboard(READER, { id: 'dash-exec-revenue', name: 'X' }),
    hasErr('DENIED', 'reports.write'),
  );
  await assert.rejects(
    () => adapter.addCardToDashboard(READER, { dashboardId: 'dash-exec-revenue', questionId: 'q-revenue-orders' }),
    hasErr('DENIED', 'reports.write'),
  );

  const questions = await adapter.listQuestions(READER);
  assert.deepEqual(questions.map((q) => q.id), ['q-active-mrr', 'q-revenue-orders']);

  const sqlRes = await adapter.runQuestion(READER, 'q-revenue-orders');
  assert.equal(sqlRes.questionId, 'q-revenue-orders');
  assert.equal(sqlRes.compiledSql, 'SELECT order_id, channel, net_revenue FROM orders');
  assert.equal(sqlRes.rowCount, 4);
  assert.equal(sqlRes.ledgerSync, 'read-only');
  assert.equal(sqlRes.executedAt, '2026-12-25T10:00:00Z');
  assert.deepEqual(sqlRes.moneyTotals, {
    net_revenue: [
      { amountMinor: '4200', currency: 'EUR', wire: 'int-string+iso4217', ledgerSync: 'read-only' },
      { amountMinor: '18500', currency: 'USD', wire: 'int-string+iso4217', ledgerSync: 'read-only' },
    ],
  });

  const mrrRes = await adapter.runQuestion(READER, 'q-active-mrr');
  assert.equal(mrrRes.rowCount, 2);
  assert.deepEqual(mrrRes.rows.map((r) => r['sub_id']), ['sub-syn-02', 'sub-syn-01']);
  assert.deepEqual(mrrRes.moneyTotals, {
    mrr: [{ amountMinor: '29800', currency: 'USD', wire: 'int-string+iso4217', ledgerSync: 'read-only' }],
  });

  await assert.rejects(() => adapter.runQuestion(READER, 'bad id'), hasErr('BAD_INPUT', 'questionId must match'));
  await assert.rejects(() => adapter.runQuestion(READER, 'q-missing'), hasErr('NOT_FOUND', 'does not exist'));

  const created = await adapter.createQuestion(WRITER, {
    name: 'Direct orders',
    description: 'Tight bounds',
    display: 'line',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id', 'order_count', 'paid', 'net_revenue'],
      filters: [
        { column: 'channel', op: '!=', value: 'wholesale' },
        { column: 'order_count', op: '>', value: 1 },
        { column: 'order_count', op: '>=', value: 2 },
        { column: 'order_count', op: '<', value: 3 },
        { column: 'order_count', op: '<=', value: 2 },
      ],
      orderBy: [
        { column: 'net_revenue', direction: 'asc' },
        { column: 'order_count', direction: 'desc' },
      ],
      limit: 2,
    },
    columns: [{ name: 'order_id', kind: 'text' }],
  });
  assert.equal(created.id, 'q-3');
  assert.equal(created.description, 'Tight bounds');
  assert.equal(created.display, 'line');
  assert.equal(created.databaseId, 1);
  assert.equal(created.ledgerSync, 'read-only');
  assert.equal(created.createdAt, '2026-12-25T10:00:02Z');
  assert.equal(created.updatedAt, created.createdAt);
  const createdRes = await adapter.runQuestion(READER, created.id);
  assert.equal(createdRes.rowCount, 1);
  assert.deepEqual(createdRes.rows.map((r) => r['order_id']), ['ord-syn-101']);

  await assert.rejects(
    () => adapter.createQuestion(WRITER, {
      name: 'SecretDesc',
      description: SYNTH_SECRET,
      query: { kind: 'sql', sql: 'SELECT order_id FROM orders' },
    }),
    hasErr('SECRET_REJECTED', 'description contains'),
  );
  await assert.rejects(
    () => adapter.updateQuestion(WRITER, { id: 'bad id' }),
    hasErr('BAD_INPUT', 'id must match'),
  );
  await assert.rejects(
    () => adapter.updateQuestion(WRITER, { id: created.id, columns: [{ name: 'bad-c', kind: 'text' }] }),
    hasErr('BAD_INPUT', 'columns[0].name'),
  );
  const ltStrictQ = await adapter.createQuestion(WRITER, {
    name: 'Strict lt',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id', 'net_revenue'],
      filters: [{ column: 'order_count', op: '<', value: 2 }],
      orderBy: [{ column: 'net_revenue', direction: 'asc' }],
    },
  });
  const ltStrictRes = await adapter.runQuestion(READER, ltStrictQ.id);
  assert.deepEqual(ltStrictRes.rows.map((r) => r['order_id']), ['ord-syn-103', 'ord-syn-102']);
  const moneySortQ = await adapter.createQuestion(WRITER, {
    name: 'Money sort',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id', 'net_revenue'],
      orderBy: [{ column: 'net_revenue', direction: 'asc' }],
      limit: 2,
    },
  });
  const moneySortRes = await adapter.runQuestion(READER, moneySortQ.id);
  assert.deepEqual(moneySortRes.rows.map((r) => r['order_id']), ['ord-syn-104', 'ord-syn-103']);

  await assert.rejects(
    () => adapter.createQuestion(WRITER, {
      name: 'BadCol',
      query: { kind: 'sql', sql: 'SELECT order_id FROM orders' },
      columns: [{ name: 'bad-col', kind: 'text' }],
    }),
    hasErr('BAD_INPUT', 'columns[0].name'),
  );

  const tieQ = await adapter.createQuestion(WRITER, {
    name: 'Order tie',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id', 'order_count', 'net_revenue'],
      orderBy: [{ column: 'order_count', direction: 'asc' }],
    },
  });
  const tieRes = await adapter.runQuestion(READER, tieQ.id);
  assert.deepEqual(tieRes.rows.map((r) => r['order_id']), ['ord-syn-102', 'ord-syn-103', 'ord-syn-101', 'ord-syn-104']);

  const limitedSqlQ = await adapter.createQuestion(WRITER, {
    name: 'Top 2 orders',
    query: { kind: 'sql', sql: 'SELECT order_id, net_revenue FROM orders LIMIT 2' },
  });
  const limitedSqlRes = await adapter.runQuestion(READER, limitedSqlQ.id);
  assert.equal(limitedSqlRes.rowCount, 2);
  assert.equal(limitedSqlRes.columns.length, 6);

  const updatedQ = await adapter.updateQuestion(WRITER, {
    id: limitedSqlQ.id,
    name: 'Top 1 order',
    description: 'Updated',
    display: 'scalar',
    query: { kind: 'sql', sql: 'SELECT order_id FROM orders LIMIT 1' },
    columns: [{ name: 'order_id', kind: 'text' }],
  });
  assert.equal(updatedQ.name, 'Top 1 order');
  assert.equal(updatedQ.description, 'Updated');
  assert.equal(updatedQ.display, 'scalar');
  assert.equal(updatedQ.compiledSql, 'SELECT order_id FROM orders LIMIT 1');
  assert.equal(updatedQ.updatedAt, '2026-12-25T10:00:12Z');
  assert.equal((await adapter.runQuestion(READER, updatedQ.id)).rowCount, 1);
  assert.equal((await adapter.updateQuestion(WRITER, { id: updatedQ.id })).name, 'Top 1 order');

  await assert.rejects(() => adapter.updateQuestion(WRITER, { id: 'q-none', name: 'X' }), isErr('NOT_FOUND'));

  const badTableQ = await adapter.createQuestion(WRITER, {
    name: 'Bad table',
    query: { kind: 'structured', table: 'nope', columns: ['id'] },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badTableQ.id), hasErr('NOT_FOUND', 'replica table "nope"'));

  const badColQ = await adapter.createQuestion(WRITER, {
    name: 'Bad col',
    query: { kind: 'structured', table: 'orders', columns: ['nope'] },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badColQ.id), hasErr('BAD_INPUT', 'column "nope"'));

  const badFilterColQ = await adapter.createQuestion(WRITER, {
    name: 'Bad filter',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id'],
      filters: [{ column: 'nope', op: '=', value: 'x' }],
    },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badFilterColQ.id), hasErr('BAD_INPUT', 'filter column'));

  const badOrderColQ = await adapter.createQuestion(WRITER, {
    name: 'Bad order',
    query: {
      kind: 'structured',
      table: 'orders',
      columns: ['order_id'],
      orderBy: [{ column: 'nope', direction: 'asc' }],
    },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badOrderColQ.id), hasErr('BAD_INPUT', 'orderBy column'));

  const badSqlNoFrom = await adapter.createQuestion(WRITER, {
    name: 'No from',
    query: { kind: 'sql', sql: 'SELECT 1' },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badSqlNoFrom.id), hasErr('BAD_INPUT', 'FROM <table>'));

  const badSqlTable = await adapter.createQuestion(WRITER, {
    name: 'Missing sql tbl',
    query: { kind: 'sql', sql: 'SELECT id FROM ghost' },
  });
  await assert.rejects(() => adapter.runQuestion(READER, badSqlTable.id), hasErr('NOT_FOUND', 'ghost'));

  const dashes = await adapter.listDashboards(READER);
  assert.equal(dashes.length, 1);
  await assert.rejects(() => adapter.createDashboard(WRITER, { name: '' }), hasErr('BAD_INPUT', 'name must be'));
  await assert.rejects(
    () => adapter.createDashboard(WRITER, { name: 'Ok', description: SYNTH_SECRET }),
    hasErr('SECRET_REJECTED', 'description contains'),
  );
  const dash = await adapter.createDashboard(WRITER, { name: 'Ops Board', description: 'Daily' });
  assert.equal(dash.id, 'dash-2');
  assert.equal(dash.name, 'Ops Board');
  assert.equal(dash.description, 'Daily');
  assert.equal(dash.updatedAt, dash.createdAt);
  assert.deepEqual(dash.cards, []);
  const sortedDashes = await adapter.listDashboards(READER);
  assert.deepEqual(sortedDashes.map((d) => d.id), ['dash-2', 'dash-exec-revenue']);
  await assert.rejects(() => adapter.updateDashboard(WRITER, { id: 'bad id' }), hasErr('BAD_INPUT', 'id must match'));
  const dashUpd = await adapter.updateDashboard(WRITER, { id: dash.id, name: 'Ops Board v2', description: 'Weekly' });
  assert.equal(dashUpd.name, 'Ops Board v2');
  assert.equal(dashUpd.description, 'Weekly');
  assert.notEqual(dashUpd.updatedAt, dash.createdAt);
  assert.equal((await adapter.updateDashboard(WRITER, { id: dash.id })).name, 'Ops Board v2');
  await assert.rejects(() => adapter.updateDashboard(WRITER, { id: 'dash-nope', name: 'X' }), isErr('NOT_FOUND'));

  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: 'bad id', questionId: 'q-revenue-orders' }),
    hasErr('BAD_INPUT', 'dashboardId must match'),
  );
  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: dash.id, questionId: 'bad id' }),
    hasErr('BAD_INPUT', 'questionId must match'),
  );
  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: dash.id, questionId: 'q-revenue-orders', row: -1 }),
    hasErr('BAD_INPUT', 'row must be'),
  );
  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: dash.id, questionId: 'q-revenue-orders', sizeX: 0 }),
    hasErr('BAD_INPUT', 'sizeX must be'),
  );
  const withCard = await adapter.addCardToDashboard(WRITER, {
    dashboardId: dash.id,
    questionId: 'q-revenue-orders',
    row: 1,
    col: 2,
    sizeX: 8,
    sizeY: 5,
  });
  assert.deepEqual(withCard.cards, [
    { id: 'card-3', questionId: 'q-revenue-orders', row: 1, col: 2, sizeX: 8, sizeY: 5 },
  ]);
  const withDefaultCard = await adapter.addCardToDashboard(WRITER, {
    dashboardId: dash.id,
    questionId: 'q-active-mrr',
  });
  assert.equal(withDefaultCard.cards[1]?.row, 0);
  assert.equal(withDefaultCard.cards[1]?.col, 0);
  assert.equal(withDefaultCard.cards[1]?.sizeX, 6);
  assert.equal(withDefaultCard.cards[1]?.sizeY, 4);
  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: 'dash-nope', questionId: 'q-revenue-orders' }),
    isErr('NOT_FOUND'),
  );
  await assert.rejects(
    () => adapter.addCardToDashboard(WRITER, { dashboardId: dash.id, questionId: 'q-nope' }),
    isErr('NOT_FOUND'),
  );
});

test('live adapter validates base URL, timeout, token env, endpoints, secrets, and upstream responses', async (t) => {
  const envKey = 'BI_DASHBOARDS_TEST_TOKEN_ENV';
  const prev = process.env[envKey];
  process.env[envKey] = 'mb-dummy-placeholder-key-01';
  t.after(() => {
    if (prev === undefined) delete process.env[envKey];
    else process.env[envKey] = prev;
  });

  const noopFetch: typeof fetch = async () => makeJsonResponse([]);
  const httpPlain = ['ht', 'tp://metabase.example.com'].join('');
  assert.throws(() => createBiDashboardsAdapter({ mode: 'live' }), hasErr('MISCONFIGURED', 'liveBaseUrl'));
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }),
    hasErr('MISCONFIGURED', 'valid absolute URL'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: httpPlain }),
    hasErr('MISCONFIGURED', 'https:'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: 'https://user:pass@metabase.example.com' }),
    hasErr('SECRET_REJECTED', 'credentials'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: 'https://metabase.example.com?a=1' }),
    hasErr('MISCONFIGURED', 'query or fragment'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: 'https://metabase.example.com#top' }),
    hasErr('MISCONFIGURED', 'query or fragment'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({ mode: 'live', liveBaseUrl: 'https://metabase.example.com', requestTimeoutMs: 0 }),
    hasErr('MISCONFIGURED', 'positive integer'),
  );
  assert.throws(
    () => createBiDashboardsAdapter({
      mode: 'live',
      liveBaseUrl: 'https://metabase.example.com',
      apiTokenEnv: 'raw-secret-value',
    }),
    hasErr('MISCONFIGURED', 'env var name'),
  );

  const loopbackBase = ['ht', 'tp://127.0.0.1:3000'].join('');
  const loopbackAdapter = createBiDashboardsAdapter({
    mode: 'live',
    liveBaseUrl: loopbackBase,
    fetchImpl: noopFetch,
  });
  assert.deepEqual(await loopbackAdapter.listQuestions(READER), []);

  const calls: Array<{ url: string; method: string; apiKey: string | null; redirect: string | undefined; body?: string }> = [];
  const sampleQ = {
    id: 'q-10',
    name: 'Live Revenue',
    description: 'Replica query',
    display: 'table',
    databaseId: 2,
    query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
    compiledSql: 'SELECT net_revenue FROM orders',
    columns: [{ name: 'net_revenue', kind: 'money', currency: 'USD' }],
    ledgerSync: 'read-only',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
  };
  const sampleResult = {
    questionId: 'q-10',
    compiledSql: 'SELECT net_revenue FROM orders',
    columns: [{ name: 'net_revenue', kind: 'money', currency: 'USD' }],
    rows: [{ net_revenue: { amountMinor: '5000', currency: 'USD' } }],
    rowCount: 1,
    moneyTotals: {},
    ledgerSync: 'read-only',
    executedAt: '2026-12-25T00:01:00Z',
  };
  const sampleDash = {
    id: 'dash-10',
    name: 'Finance',
    description: 'Read-only finance board',
    cards: [{ id: 'card-10', questionId: 'q-10', row: 0, col: 0, sizeX: 6, sizeY: 4 }],
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:01:00Z',
  };

  let nextReply: () => Response = () => makeJsonResponse([sampleQ]);
  const live = createBiDashboardsAdapter({
    mode: 'live',
    liveBaseUrl: 'https://bi.example.com/',
    apiTokenEnv: envKey,
    requestTimeoutMs: 2_000,
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const hdrs = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        apiKey: hdrs.get('x-api-key'),
        redirect: init?.redirect,
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      });
      return nextReply();
    },
  });

  const qs = await live.listQuestions(READER);
  assert.equal(qs[0]?.id, 'q-10');
  assert.equal(calls[0]?.url, 'https://bi.example.com/api/card');
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.body, undefined);
  assert.equal(calls[0]?.apiKey, 'mb-dummy-placeholder-key-01');
  assert.equal(calls[0]?.redirect, 'manual');

  nextReply = () => makeJsonResponse(sampleQ);
  const cq = await live.createQuestion(WRITER, {
    name: 'Live Revenue',
    description: 'Replica query',
    databaseId: 2,
    query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
    columns: [{ name: 'net_revenue', kind: 'money', currency: 'USD' }],
  });
  assert.equal(cq.id, 'q-10');
  assert.equal(calls[1]?.url, 'https://bi.example.com/api/card');
  assert.equal(calls[1]?.method, 'POST');
  assert.deepEqual((JSON.parse(calls[1]?.body ?? '{}') as Record<string, unknown>)['columns'], [
    { name: 'net_revenue', kind: 'money', currency: 'USD' },
  ]);
  await assert.rejects(
    () => live.createQuestion(WRITER, {
      name: 'BadCol',
      query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
      columns: [{ name: 'bad-col', kind: 'text' }],
    }),
    hasErr('BAD_INPUT', 'columns[0].name'),
  );
  await assert.rejects(
    () => live.createQuestion(WRITER, { name: 'Bad', query: { kind: 'sql', sql: 'WITH x AS (SELECT 1) DROP orders' } }),
    hasErr('READ_ONLY_VIOLATION', 'DROP'),
  );
  assert.equal(calls.length, 2);

  nextReply = () => makeJsonResponse(sampleQ);
  const uq = await live.updateQuestion(WRITER, {
    id: 'q-10',
    name: 'Live Revenue v2',
    description: 'Updated',
    display: 'bar',
    query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
    columns: [{ name: 'net_revenue', kind: 'money', currency: 'USD' }],
  });
  assert.equal(uq.id, 'q-10');
  assert.equal(calls[2]?.url, 'https://bi.example.com/api/card/q-10');
  assert.equal(calls[2]?.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), {
    name: 'Live Revenue v2',
    description: 'Updated',
    display: 'bar',
    query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
    compiledSql: 'SELECT net_revenue FROM orders',
    columns: [{ name: 'net_revenue', kind: 'money', currency: 'USD' }],
  });
  await assert.rejects(() => live.updateQuestion(WRITER, { id: 'bad id' }), hasErr('BAD_INPUT', 'id must match'));

  nextReply = () => makeJsonResponse(sampleQ);
  await live.updateQuestion(WRITER, { id: 'q-10' });
  assert.deepEqual(JSON.parse(calls[3]?.body ?? '{}'), {});

  nextReply = () => makeJsonResponse(sampleResult);
  await assert.rejects(() => live.runQuestion(READER, 'bad id'), hasErr('BAD_INPUT', 'questionId must match'));
  const qr = await live.runQuestion(READER, 'q-10');
  assert.equal(calls[4]?.url, 'https://bi.example.com/api/card/q-10/query');
  assert.equal(calls[4]?.method, 'POST');
  assert.equal(qr.compiledSql, 'SELECT net_revenue FROM orders');
  assert.equal(qr.rowCount, 1);
  assert.equal(qr.ledgerSync, 'read-only');
  assert.deepEqual(qr.rows, [{ net_revenue: { amountMinor: '5000', currency: 'USD' } }]);
  assert.deepEqual(qr.moneyTotals, {
    net_revenue: [{ amountMinor: '5000', currency: 'USD', wire: 'int-string+iso4217', ledgerSync: 'read-only' }],
  });
  nextReply = () => makeJsonResponse({ message: 'boom' }, 500);
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), hasErr('UPSTREAM', 'failed running question'));

  nextReply = () => makeJsonResponse({ ...sampleResult, rows: [{ net_revenue: JSON.parse('9.99') as unknown }] });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), isErr('MONEY_CONTRACT_VIOLATION'));

  nextReply = () => makeJsonResponse({ ...sampleResult, ledgerSync: 'post-journal' });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), isErr('MONEY_CONTRACT_VIOLATION'));

  nextReply = () => makeJsonResponse({ ...sampleResult, columns: 'bad' });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), isErr('UPSTREAM'));

  nextReply = () => makeJsonResponse({ ...sampleResult, questionId: 'bad id' });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), hasErr('BAD_INPUT', 'result.questionId'));

  nextReply = () => makeJsonResponse({ ...sampleResult, columns: [{ name: 'bad-c', kind: 'text' }] });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), hasErr('BAD_INPUT', 'result.columns[0].name'));
  nextReply = () => makeJsonResponse({ ...sampleResult, executedAt: '' });
  await assert.rejects(() => live.runQuestion(READER, 'q-10'), hasErr('BAD_INPUT', 'result.executedAt'));

  nextReply = () => makeJsonResponse([sampleDash]);
  const ds = await live.listDashboards(READER);
  assert.equal(ds[0]?.id, 'dash-10');
  assert.equal(calls.find((c) => c.url.endsWith('/api/dashboard') && c.method === 'GET')?.method, 'GET');

  nextReply = () => makeJsonResponse([{ ...sampleDash, name: '' }]);
  await assert.rejects(() => live.listDashboards(READER), hasErr('BAD_INPUT', 'dashboards[0].name'));

  nextReply = () => makeJsonResponse(sampleDash);
  await assert.rejects(() => live.createDashboard(WRITER, { name: '' }), hasErr('BAD_INPUT', 'name must be'));
  await assert.rejects(
    () => live.createDashboard(WRITER, { name: 'Ok', description: SYNTH_SECRET }),
    hasErr('SECRET_REJECTED', 'description contains'),
  );
  await live.createDashboard(WRITER, { name: 'Finance', description: 'Read-only' });
  const createDashCall = calls.find((c) => c.url.endsWith('/api/dashboard') && c.method === 'POST');
  assert.equal(createDashCall?.url, 'https://bi.example.com/api/dashboard');

  nextReply = () => makeJsonResponse(sampleDash);
  await live.updateDashboard(WRITER, { id: 'dash-10', name: 'Finance v2', description: 'Trimmed' });
  const updDashCall = calls.find((c) => c.url.endsWith('/api/dashboard/dash-10') && c.method === 'PUT');
  assert.deepEqual(JSON.parse(updDashCall?.body ?? '{}'), { name: 'Finance v2', description: 'Trimmed' });
  await live.updateDashboard(WRITER, { id: 'dash-10' });
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), {});
  await assert.rejects(() => live.updateDashboard(WRITER, { id: 'bad id' }), hasErr('BAD_INPUT', 'id must match'));
  nextReply = () => makeJsonResponse({ message: 'boom' }, 500);
  await assert.rejects(
    () => live.updateDashboard(WRITER, { id: 'dash-10', name: 'X' }),
    hasErr('UPSTREAM', 'failed updating dashboard'),
  );
  nextReply = () => makeJsonResponse({ ...sampleDash, name: '' });
  await assert.rejects(
    () => live.updateDashboard(WRITER, { id: 'dash-10', name: 'X' }),
    hasErr('BAD_INPUT', 'dashboard.name'),
  );

  nextReply = () => makeJsonResponse(sampleDash);
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'bad id' }),
    hasErr('BAD_INPUT', 'questionId must match'),
  );
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10', row: -1 }),
    hasErr('BAD_INPUT', 'row must be'),
  );
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10', col: -1 }),
    hasErr('BAD_INPUT', 'col must be'),
  );
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10', sizeY: 0 }),
    hasErr('BAD_INPUT', 'sizeY must be'),
  );
  await live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10' });
  assert.equal(calls.at(-1)?.url, 'https://bi.example.com/api/dashboard/dash-10/cards');
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal((JSON.parse(calls.at(-1)?.body ?? '{}') as Record<string, unknown>)['questionId'], 'q-10');
  nextReply = () => makeJsonResponse({ message: 'boom' }, 500);
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10' }),
    hasErr('UPSTREAM', 'failed adding card to dashboard'),
  );
  nextReply = () => makeJsonResponse({ ...sampleDash, name: '' });
  await assert.rejects(
    () => live.addCardToDashboard(WRITER, { dashboardId: 'dash-10', questionId: 'q-10' }),
    hasErr('BAD_INPUT', 'dashboard.name'),
  );
  nextReply = () => makeJsonResponse(sampleQ);
  await live.createQuestion(WRITER, {
    name: 'No Cols',
    query: { kind: 'sql', sql: 'SELECT net_revenue FROM orders' },
  });
  assert.deepEqual((JSON.parse(calls.at(-1)?.body ?? '{}') as Record<string, unknown>)['columns'], []);
  nextReply = () => makeJsonResponse({ ...sampleQ, name: '' });
  await assert.rejects(
    () => live.createQuestion(WRITER, { name: 'Ok', query: { kind: 'sql', sql: 'SELECT id FROM orders' } }),
    hasErr('BAD_INPUT', 'question.name'),
  );
  nextReply = () => makeJsonResponse({ ...sampleDash, name: '' });
  await assert.rejects(() => live.createDashboard(WRITER, { name: 'Ok' }), hasErr('BAD_INPUT', 'dashboard.name'));

  nextReply = () => makeJsonResponse({ not: 'array' });
  await assert.rejects(() => live.listQuestions(READER), hasErr('UPSTREAM', 'must be an array'));
  await assert.rejects(() => live.listDashboards(READER), hasErr('UPSTREAM', 'must be an array'));

  nextReply = () => makeJsonResponse({ message: 'denied' }, 401);
  await assert.rejects(() => live.listQuestions(READER), hasErr('DENIED', 'denied'));
  nextReply = () => makeJsonResponse({ message: 'forbidden' }, 403);
  await assert.rejects(() => live.listQuestions(READER), hasErr('DENIED', 'forbidden'));
  nextReply = () => makeJsonResponse({ message: 'missing' }, 404);
  await assert.rejects(() => live.listQuestions(READER), hasErr('NOT_FOUND', 'missing'));
  nextReply = () => makeJsonResponse({ message: 'invalid' }, 400);
  await assert.rejects(() => live.listQuestions(READER), hasErr('BAD_INPUT', 'invalid'));
  nextReply = () => makeJsonResponse({ message: 'bad entity' }, 422);
  await assert.rejects(() => live.listQuestions(READER), hasErr('BAD_INPUT', 'bad entity'));
  nextReply = () => makeJsonResponse({ message: SYNTH_SECRET }, 500);
  await assert.rejects(
    () => live.listQuestions(READER),
    (err: unknown) => err instanceof BiDashboardsAdapterError
      && err.code === 'UPSTREAM'
      && !err.message.includes(SYNTH_SECRET),
  );
  nextReply = () => new Response('not-json', { status: 502 });
  await assert.rejects(() => live.listQuestions(READER), hasErr('UPSTREAM', 'HTTP 502'));
});
