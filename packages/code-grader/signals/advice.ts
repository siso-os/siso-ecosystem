// Per-signal remediation metadata for agent output: precision (how often a hit is real), fix safety, a concrete fix,
// a one-sentence root cause and, for config/receipt-shaped signals, the fixed number of edits that clears them.
// Signals not listed here are `high` precision, `review` safety, with their `fix` text as the exact fix.
import type { Advice, FixSafety, Precision, Signal } from '../kit/index.ts';

interface Entry {
  readonly precision?: Precision; readonly fixSafety?: FixSafety; readonly exactFix?: string; readonly why?: string; readonly edits?: number
}

const ONE_EDIT: Entry = { edits: 1, fixSafety: 'review' };
const TEST_NAME_HEURISTIC: Entry = { precision: 'medium', fixSafety: 'manual' };

const TABLE: Readonly<Record<string, Entry>> = {
  'L1.01': {
    ...ONE_EDIT, exactFix: 'Set "strict": true, "noUncheckedIndexedAccess": true, "exactOptionalPropertyTypes": true in tsconfig.json.',
    why: 'tsconfig.json is missing strict flags ({value}), so whole bug classes type-check.',
  },
  'L1.02': { why: '{count} `any` types switch the checker off at those sites.', exactFix: 'Replace `any` with `unknown` plus a type guard.' },
  'L1.03': { why: '{count} `as` casts assert a type the compiler cannot prove.', exactFix: 'Replace `x as T` with a type guard or `satisfies T`.' },
  'L1.04': { why: '{count} `!` assertions hide a possible null.', exactFix: 'Replace `x!` with an explicit check: `if (x === undefined) throw ...`.' },
  'L1.06': { precision: 'low', fixSafety: 'manual' },
  'L1.07': { precision: 'low', fixSafety: 'manual' },
  'L1.10': {
    exactFix: 'Replace `enum E { A }` with `const E = { A: \'A\' } as const; type E = (typeof E)[keyof typeof E];`.',
    why: '{count} enums emit runtime code and break erasable-syntax builds.',
  },
  'L1.11': { precision: 'medium' },
  'L1.13': { precision: 'medium' },
  'L1.14': { precision: 'medium', fixSafety: 'manual' },
  'L2.01': { fixSafety: 'manual', why: '{count} production files exceed 250 LOC and hide several responsibilities.' },
  'L2.02': { fixSafety: 'manual', why: '{count} functions exceed 60 lines.' },
  'L2.06': {
    precision: 'medium', exactFix: 'Use `.toSorted(...)` / `.toReversed()` and assign the result.',
    why: '{count} `.sort()` / `.reverse()` calls mutate a shared array in place.',
  },
  'L2.07': { exactFix: 'Write through `process.stdout.write` in bins or a logger in libraries.', why: '{count} console.log calls ship in library code.' },
  'L2.08': { precision: 'medium', why: '{count} catch blocks swallow the error.' },
  'L2.09': { precision: 'medium' },
  'L2.10': { precision: 'medium', fixSafety: 'manual' },
  'L2.11': { precision: 'medium' },
  'L2.13': { precision: 'medium' },
  'L2.15': { ...ONE_EDIT },
  'L3.02': { precision: 'medium', why: '{count} production modules are imported by nothing and are not an entry.' },
  'L3.03': {
    exactFix: 'Export the symbol from the target slice front door (index.ts / mod.ts / *.api.ts) and import it from there.',
    why: '{count} imports reach past another slice front door into its internals.',
  },
  'L3.04': { precision: 'medium', exactFix: 'Delete the unused export or drop the `export` keyword.', why: '{value}: exported symbols nothing imports.' },
  'L3.05': { precision: 'medium', fixSafety: 'manual' },
  'L3.11': { precision: 'medium' },
  'L3.12': { ...ONE_EDIT },
  'L3.13': { ...ONE_EDIT },
  'L4.03': { precision: 'low', fixSafety: 'manual' },
  'L4.05': {
    precision: 'medium', fixSafety: 'manual',
    exactFix: 'Replace `user.role === \'admin\'` with `can(user, \'<capability>\')` backed by one role-to-capability table.',
    why: '{count} auth checks branch on a role name, so adding a role means editing every branch.',
  },
  'L4.09': { precision: 'low', fixSafety: 'manual' },
  'L4.10': { ...ONE_EDIT },
  'L4.12': { precision: 'medium' },
  'L4.13': { precision: 'low' },
  'L4.15': { precision: 'low', fixSafety: 'manual' },
  'L5.01': { ...ONE_EDIT },
  'L5.03': TEST_NAME_HEURISTIC,
  'L5.04': TEST_NAME_HEURISTIC,
  'L5.05': TEST_NAME_HEURISTIC,
  'L5.06': TEST_NAME_HEURISTIC,
  'L5.07': TEST_NAME_HEURISTIC,
  'L5.08': { precision: 'medium' },
  'L5.09': { precision: 'medium' },
  'L5.10': TEST_NAME_HEURISTIC,
  'L5.11': TEST_NAME_HEURISTIC,
  'L5.12': { precision: 'low' },
  'L5.13': { precision: 'medium' },
  'L5.14': { precision: 'medium' },
  'L6.01': { ...ONE_EDIT },
  'L6.02': {
    fixSafety: 'manual', exactFix: 'Make the test pass and drop `.skip` / `.todo` / `.only` / `{ skip: ... }`, or delete the test.',
    why: '{count} tests are skipped, todo or focused.',
  },
  'L6.03': { precision: 'medium', why: '{count} assertions can never fail.' },
  'L6.04': { precision: 'medium', fixSafety: 'manual' },
  'L6.05': { ...ONE_EDIT },
  'L6.08': { precision: 'low', fixSafety: 'manual' },
  'L6.09': { precision: 'low', fixSafety: 'manual' },
  'L6.10': { ...ONE_EDIT },
  'L6.11': { ...ONE_EDIT },
  'L6.12': { ...ONE_EDIT },
  'L6.13': { ...ONE_EDIT },
  'L6.14': { ...ONE_EDIT },
  'L7.08': { precision: 'medium' },
  'L7.10': { precision: 'medium' },
  'L7.13': { ...ONE_EDIT },
  'L7.14': { ...ONE_EDIT },
};

/** The signal with its advice attached: table entry over defaults, the signal's own `fix` as the fallback exact fix. */
export function withAdvice(s: Signal): Signal {
  const e = TABLE[s.id] ?? {};
  const advice: Advice = {
    precision: e.precision ?? 'high',
    fixSafety: e.fixSafety ?? 'review',
    exactFix: e.exactFix ?? s.fix,
    why: e.why ?? `${s.title}: measured {value}, target {target}.`,
    edits: e.edits ?? null,
  };
  return { ...s, advice };
}

