// One planted defect per signal, layers 6-7, plus the five hard-ceiling plants.
import { add, chain, signReceipts, swap } from './repo.ts';
import type { Plant } from './repo.ts';

const P = 'packages/app/http/planted.ts';
const CI = '.github/workflows/ci.yml';
const fakeKey = (): string => ['AK', 'IA'].join('') + 'Z'.repeat(16);
const mockTest = (i: number): Plant => add(`packages/app/test/mocked-${i}.test.ts`,
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n`
    + `import { redact } from '../http/telemetry.ts';\ntest('mocked ${i}', () => {\n`
    + `  assert.deepEqual(redact({ a: '${i}' }), { a: '${i}' });\n});\n`);

export const PLANTS_C: Readonly<Record<string, Plant>> = {
  'L6.01': chain(swap('receipts/mutation-receipt.json', '"mutationScore":95', '"mutationScore":50'), (f) => signReceipts(f)),
  'L6.02': add('packages/app/test/later.test.ts', "import { test } from 'node:test';\ntest.todo('write me');\n"),
  'L6.03': add('packages/app/test/taut.test.ts',
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('always', () => {\n  const x = 1;\n  assert.equal(x, x);\n});\n"),
  'L6.04': chain(...Array.from({ length: 20 }, (_, i) => mockTest(i))),
  'L6.05': swap('package.json', 'node --test --test-concurrency=4', 'node --test --test-force-exit'),
  'L6.06': add(P, Array.from({ length: 600 }, (_, i) => `export const k${i} = (): number => ${i};`).join('\n')),
  'L6.07': swap('IMMORTAL-IDEAS.md', '# Immortal ideas and scar ledger', '# Immortal ideas and scar ledger\n\n## 2026-12-02 SCAR-9: untested scar'),
  'L6.08': swap('packages/app/test/parity.test.ts', '  assert.equal(a.status, 200);\n  assert.equal(b.status, 200);\n', ''),
  'L6.09': swap('packages/app/test/parity.test.ts', '  assert.notEqual(a.pid, b.pid);\n', ''),
  'L6.10': swap('receipts/test-repeat-receipt.json', '"runs":3', '"runs":1'),
  'L6.11': swap(CI, 'ci-${{ github.event.pull_request.number || github.sha }}', 'ci-${{ github.ref }}'),
  'L6.12': swap(CI, '      - run: node tools/affected.ts --base origin/main\n', ''),
  'L6.13': swap(CI, '      - run: node tools/migration-collision.ts\n', ''),
  'L6.14': swap('receipts/pitr-drill-receipt.json', '"rpoSeconds":30', '"rpoSeconds":300'),
  'L7.01': add('specs/conformance/peek.conformance.test.ts', "import { startServer } from '../../apps/server.ts';\nexport const s = startServer;\n"),
  'L7.02': swap('specs/scars/SCAR-1.md', 'prefixed with a quote', 'prefixed with nothing'),
  'L7.03': swap('receipts/conformance-receipt.json', '"passed":12', '"passed":9'),
  'L7.04': swap('specs/flows/FLOW-MAP.json', '{ "id": "export", "after": ["order"], "status": "pass" }',
    '{ "id": "export", "after": ["order"], "status": "fail" }'),
  'L7.05': swap('receipts/pixel-oracle-report.json', '"at":"2026-12-05T00:00:00Z"', '"at":"2026-01-05T00:00:00Z"'),
  'L7.06': swap('packages/web/ui/OrdersView.tsx', '<ul>', '<ol>'),
  'L7.07': swap('receipts/security-crucible-receipt.json', '"passed":5', '"passed":4'),
  'L7.08': chain(swap('packages/app/http/telemetry.ts', 'redact', 'tidy')),
  'L7.09': add('packages/app/fixtures/request.log', `GET /v1/orders key=${fakeKey()}\n`),
  'L7.10': swap('packages/app/http/export-csv.ts', 'guardFormula', 'guardCell'),
  'L7.11': swap('packages/app/http/server.ts', "'X-Content-Type-Options': 'nosniff',\n", ''),
  'L7.12': swap('ops/backup/archive.conf', "encrypt_command = 'age -r age1recipientkey'\n", ''),
  'L7.13': chain(swap('IMMORTAL-IDEAS.md', '2026-11-20', '2025-01-20'), swap('IMMORTAL-IDEAS.md', '2026-12-01', '2025-02-01')),
  'L7.14': swap('receipts/hostile-audit-receipt.json', '"vendors":["vendor-a","vendor-b"]', '"vendors":["vendor-a"]'),
};

/** The five ceilings, each planted on its own. */
export const CAP_PLANTS: Readonly<Record<string, Plant>> = {
  'prod-stub': add('packages/app/bin/stub.ts', "export const closedSites: readonly string[] = [];\nexport const MODE = 'NOT_WIRED';\n"),
  'skipped-test': add('packages/app/test/skipped.test.ts', "import { test } from 'node:test';\ntest.skip('later', () => {});\n"),
  'injection-or-secret': add(P,
    "import { execSync } from 'node:child_process';\nexport const run = (name: string): string => execSync(`ls ${name}`).toString();\n"
      + "export const q = (id: string): string => `SELECT * FROM orders WHERE order_id = ${id}`;\n"),
  'specs-boundary': add('specs/conformance/peek.conformance.test.ts', `import { x } from '${['..', '..', 'pillars', 'app',
    'x.ts'].join('/')}';\nexport const y = x;\n`),
  'lock-integrity': swap('specs/flows/FLOW-MAP.json', '"id": "browse"', '"id": "browse2"'),
};
