// What to do about each finding of the rules about one file. The rules are in packages/engine/blood/gate_rules.blood.
export const FIXES: Readonly<Record<string, string>> = {
  'async/retry-recursion': 'Use retry() with a RetryBudget, bounded attempts, jitter and a deadline.',
  'async/poll-recursion': 'Wait on one deadline-bounded promise and recheck when events arrive.',
  'async/floating-promise': 'await it, return it, or mark a deliberate fire-and-forget with void and a .catch that records the error.',
  'react/raw-use-effect': 'read data through a contract hook, derive the value during render, or move the effect into the shell; aliases and namespaces count.',
  'money/division': 'split integer minor units with allocate()/divmod and carry the remainder; dividing money creates fractions of a cent.',
  'money/decimal-literal': 'hold money as integer minor units (1999, not 19.99); load negative float-rejection test inputs from fixtures/*.json.',
  'money/float-fee': 'compute fees in integer basis points on minor units (amount * bps / 10000 with a stated rounding rule).',
  'secret/bearer-token': 'read the token from the environment at runtime; never commit an Authorization value.',
  'secret/slack-webhook': 'rotate the webhook and load the URL from a secret store.',
  'secret/joined': 'remove the secret; splitting it into halves joined with + does not hide it.',
  'secret/generic': 'remove the value and load it from the environment; rotate it if it was ever real.',
  'tests/early-return': 'remove the early return: a test that returns before asserting passes without testing.',
  'tests/no-assertion': 'assert the behaviour the test is named for.',
  'tests/swallowed-assertion': 'let the assertion error propagate; a catch around assert turns a failure into a pass.',
  'security/path-traversal': 'resolve the requested name against a fixed root and refuse any result outside it (or look it up in an allow-list).',
};
