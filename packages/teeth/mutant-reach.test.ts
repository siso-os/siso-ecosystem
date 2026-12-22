// A changed line is measured by the tests that answer for its file, also when they come in by the slice's door or run it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { moduleInfo } from '../host/index.ts'
import { directReach } from './mutant-reach.ts'

const TREE: Readonly<Record<string, string>> = {
  'packages/pay/money.ts': 'export const cents = (n: number): number => n * 100',
  'packages/pay/tax.ts': 'export const tax = (n: number): number => n / 5',
  'packages/pay/index.ts': "export * from './money.ts'\nexport { tax } from './tax.ts'",
  'packages/pay/bin/pay.ts': "import { cents } from '../index.ts'\ncents(1)",
  'packages/shop/index.ts': "import { cents } from '../pay/index.ts'\nexport const price = cents(3)",
  'tools/tax.ts': 'export const tax = 1',
  'tools/index.ts': "export * from './tax.ts'",
}
const reached = (file: string, src: string): string[] => {
  const tree: Readonly<Record<string, string>> = { ...TREE, [file]: src }, files = Object.keys(tree), set = new Set(files)
  return [...directReach(file, src, files, new Map(files.map((f) => [f, moduleInfo(f, tree[f] ?? '', set)])))].toSorted()
}

test('a test answers for what it imports, what it takes through its own door, and what it runs', () => {
  const own = 'packages/pay/pay.test.ts'
  assert.deepEqual(reached(own, "import { cents } from './money.ts'"), ['packages/pay/money.ts'])
  assert.deepEqual(reached(own, "import { cents } from './index.ts'"), ['packages/pay/index.ts', 'packages/pay/money.ts'], 'only what it takes')
  assert.deepEqual(reached(own, "import { cents } from './money'"), ['packages/pay/money.ts'], 'an import that leaves the extension out')
  assert.deepEqual(reached(own, "import { tax } from './index.ts'"), ['packages/pay/index.ts', 'packages/pay/tax.ts'])
  assert.deepEqual(reached(own, "import * as pay from './index.ts'\nrun(pay)"), ['packages/pay/index.ts', 'packages/pay/money.ts', 'packages/pay/tax.ts'])
  assert.deepEqual(reached('packages/pay/test/pay.test.ts', "const BIN = new URL('../bin/pay.ts', import.meta.url)"), ['packages/pay/bin/pay.ts'])
  assert.deepEqual(reached('test/pay.test.ts', "run('node packages/pay/bin/pay.ts')"), ['packages/pay/bin/pay.ts'])
  assert.deepEqual(reached('tools/tax.test.ts', "import { tax } from './index.ts'"), ['tools/index.ts', 'tools/tax.ts'])
})

test("a test does not answer for another slice's files, nor for a helper of what it imports", () => {
  assert.deepEqual(reached('packages/shop/shop.test.ts', "import { cents } from '../pay/index.ts'"), ['packages/pay/index.ts'])
  assert.deepEqual(reached('packages/shop/shop.test.ts', "import { price } from './index.ts'"), ['packages/shop/index.ts'])
  assert.deepEqual(reached('packages/pay/pay.test.ts', "import './bin/pay.ts'"), ['packages/pay/bin/pay.ts'])
})
