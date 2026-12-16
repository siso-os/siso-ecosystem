// One planted defect per signal, layers 1-3. Each must lower exactly the signal it names below its clean score.
import { add, chain, drop, lines, swap } from './repo.ts';
import type { Plant } from './repo.ts';

const P = 'packages/app/http/planted.ts';
const CORE = 'packages/core/domain/planted.ts';
const fakeKey = (): string => ['AK', 'IA'].join('') + 'Q'.repeat(16);
const fakeMail = (): string => ['ops', ['corp', 'mail', 'io'].join('.')].join('@');

export const PLANTS_A: Readonly<Record<string, Plant>> = {
  'L1.01': swap('tsconfig.json', '"noUncheckedIndexedAccess": true', '"noUncheckedIndexedAccess": false'),
  'L1.02': add(P, 'export function f(x: any): number {\n  return x;\n}\n'),
  'L1.03': add(P, 'export const n = (v: unknown): number => v as number;\nexport const m = (v: unknown): string => v as string;\n'),
  'L1.04': add(P, "export const g = (m: Map<string, number>): number => m.get('a')!;\n"),
  'L1.05': add(P, '// @ts-ignore\nexport const h = (): number => 1;\n'),
  'L1.06': add(P, 'export interface Raw {\n  readonly userId: string;\n  readonly price: number;\n}\n'),
  'L1.07': add(P, 'export interface Opts {\n  readonly timeoutMs?: number;\n}\n'),
  'L1.08': add(P, "export function k(s: string): number {\n  switch (s) {\n    case 'a':\n      return 1;\n  }\n  return 0;\n}\n"),
  'L1.09': add(P, 'interface Cfg {\n  readonly a: number;\n}\nexport const c = { a: 1 } as Cfg;\n'),
  'L1.10': add(P, 'export enum Color {\n  Red,\n}\n'),
  'L1.11': add(P, 'export const p = (s: string): Record<string, string> => JSON.parse(s) as Record<string, string>;\n'),
  'L1.12': add(P, 'export function untyped(x: number) {\n  return x + 1;\n}\nexport function untyped2(x: number) {\n  return x + 2;\n}\n'),
  'L1.13': add(CORE, 'export const now = (): number => Date.now();\n'),
  'L1.14': add(P, 'export const fee = (amount: number): number => amount * 0.029;\n'),
  'L2.01': add(P, lines(260, (i) => `export const v${i}: number = ${i};`)),
  'L2.02': add(P, `export function long(): number {\n  let n = 0;\n${lines(70, (i) => `  n += ${i};`)}\n  return n;\n}\n`),
  'L2.03': add(P,
    'export function deep(a: number): number {\n  if (a > 0) {\n'
      + '    if (a > 1) {\n      if (a > 2) {\n        if (a > 3) {\n'
      + '          if (a > 4) {\n            return 5;\n          }\n        }\n      }\n    }\n  }\n  return 0;\n}\n'),
  'L2.04': add(P, `export function branchy(a: number): number {\n${lines(12, (i) => `  if (a === ${i}) return ${i};`)}\n  return -1;\n}\n`),
  'L2.05': chain(add('packages/app/http/cyc-a.ts', "import { b } from './cyc-b.ts';\nexport const a = (): number => b() + 1;\n"),
    add('packages/app/http/cyc-b.ts', "import { a } from './cyc-a.ts';\nexport const b = (): number => a() - 1;\n")),
  'L2.06': add(P, 'export const s = (xs: number[]): number[] => xs.sort();\n'),
  'L2.07': add(P, "export const log = (): void => {\n  console.log('x');\n};\n"),
  'L2.08': add(P, 'export function quiet(f: () => void): void {\n  try {\n    f();\n  } catch {}\n}\n'),
  'L2.09': add(P, 'export const re = (input: string): RegExp => new RegExp(input);\n'),
  'L2.10': add('packages/web/ui/Loader.tsx',
    "import { useEffect } from 'react';\nexport function Loader(): null {\n"
      + "  useEffect(() => {\n    fetch('/v1/orders', { signal: AbortSignal.timeout(1000) });\n"
      + "  }, []);\n  return null;\n}\n"),
  'L2.11': add(P, 'export const all = async (xs: readonly number[], f: (n: number) => Promise<number>): Promise<number[]> => Promise.all(xs.map(f));\n'),
  'L2.12': swap('packages/web/client/api.ts', ", { signal: AbortSignal.timeout(5000) }", ''),
  'L2.13': add(P, 'export const diff = (a: string, b: string): number => Number(a) - Number(b);\n'),
  'L2.14': add('packages/app/bin/plain.ts',
    "import { fileURLToPath } from 'node:url';\nif (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = 0;\n"),
  'L2.15': drop('sgconfig.yml'),
  'L3.01': chain(add(P, 'export const lost = 1;\n'), add('packages/app/http/planted2.ts', 'export const lost2 = 2;\n')),
  'L3.02': add(P, 'export const orphan = 1;\n'),
  'L3.03': chain(add(P, "import { addMinor } from '../../core/domain/money.ts';\nexport const deep = (): bigint => addMinor(1n, 2n);\n"),
    swap('packages/app/bin/server.ts', "import { memoryDb } from '../store/orders-repo.ts';",
      "import { memoryDb } from '../store/orders-repo.ts';\nimport '../http/planted.ts';")),
  'L3.04': chain(add(P, 'export const used = 1;\nexport const unused = 2;\n'),
    swap('packages/app/bin/server.ts', "import { memoryDb } from '../store/orders-repo.ts';",
      "import { memoryDb } from '../store/orders-repo.ts';\nimport { used } from '../http/planted.ts';")),
  'L3.05': add(P, 'export const port = { open: () => null };\n'),
  'L3.06': chain(add('packages/contract/planted.ts', "import { parseStatus } from '@acme/core';\nexport const s = (): string => parseStatus('live');\n"),
    add('packages/core/domain/planted.ts', "import { isOrderId } from '@acme/contract';\nexport const ok = (x: string): boolean => isOrderId(x);\n")),
  'L3.07': add(CORE, "import { readFileSync } from 'node:fs';\nexport const read = (p: string): string => readFileSync(p, 'utf8');\n"),
  'L3.08': add('packages/core/AGENTS.md', `# core\n\n${'x'.repeat(5000)}\n`),
  'L3.09': add('packages/contract/package.json', '{ "name": "@acme/contract", "dependencies": { "left-pad": "1.3.0" } }\n'),
  'L3.10': add(P, `export const key = '${fakeKey()}';\n`),
  'L3.11': add(P, `export const owner = '${fakeMail()}';\n`),
  'L3.12': add('tools/kit-hook.bash', '#!/usr/bin/env bash\nexec node --edited "$@"\n'),
  'L3.13': (files) => {
    const lock = files['specs/LOCK.sha256'] ?? '';
    return { ...files, 'specs/LOCK.sha256': `${lock.trim().split('\n').toReversed().join('\n')}\n` };
  },
  'L3.14': add('grade.config.json', '{ "sliceBudgetLoc": 20 }\n'),
};
