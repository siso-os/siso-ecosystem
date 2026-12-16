// Proves the v2.2 oxlint configs are real: every configured rule exists in oxlint (pinned snapshot, plus the live
// binary when one is on this machine), both configs keep every Bedrock v2 rule, and the base config reports every
// planted bug in fixtures/bad.ts while fixtures/good.ts stays clean.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { findOxlint, liveRuleList } from './oxlint-bin.ts';

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

function readJson(rel: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(here(rel), 'utf8'));
  return parsed;
}

function recordOf(value: unknown, what: string): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), `${what} must be an object`);
  return Object.fromEntries(Object.entries(value));
}

function ruleKeys(rel: string): string[] {
  return Object.keys(recordOf(recordOf(readJson(rel), rel)['rules'], `${rel} rules`));
}

function stringList(value: unknown): string[] {
  assert.ok(Array.isArray(value));
  return value.filter((v): v is string => typeof v === 'string');
}

/** Config keys omit the eslint prefix and spell plugins with dashes; `oxlint --rules` prints plugin/rule. */
export function canonicalRuleId(key: string): string {
  const slash = key.indexOf('/');
  if (slash < 0) return `eslint/${key}`;
  return `${key.slice(0, slash).replaceAll('-', '_')}/${key.slice(slash + 1)}`;
}

const known = new Set(stringList(recordOf(readJson('known-rules.json'), 'known-rules')['rules']));

const BEDROCK_V2_BASE = [
  'no-console', 'no-empty', 'no-eval', 'guard-for-in', 'no-promise-executor-return', 'promise/catch-or-return', 'eqeqeq',
  'no-var', 'prefer-const', 'no-param-reassign', 'no-implicit-coercion', 'typescript/no-explicit-any',
  'typescript/no-non-null-assertion', 'typescript/ban-ts-comment', 'typescript/consistent-type-imports', 'import/no-cycle',
  'import/no-self-import', 'unicorn/no-array-for-each', 'unicorn/prefer-node-protocol', 'unicorn/no-null',
  'react/rules-of-hooks', 'react/exhaustive-deps', 'react/purity', 'react/immutability', 'react/refs',
  'react/set-state-in-render', 'react/set-state-in-effect', 'react/static-components', 'react/no-deriving-state-in-effects',
  'react/jsx-no-constructed-context-values', 'max-depth', 'max-lines-per-function', 'complexity',
  'unicorn/consistent-function-scoping',
];
const BEDROCK_V2_TYPEAWARE = [
  'typescript/no-floating-promises', 'typescript/no-misused-promises', 'typescript/await-thenable',
  'typescript/no-unnecessary-type-assertion', 'typescript/no-base-to-string', 'typescript/restrict-template-expressions',
  'typescript/require-array-sort-compare', 'typescript/unbound-method', 'typescript/no-misused-spread',
  'typescript/no-unnecessary-template-expression', 'typescript/no-unnecessary-type-conversion',
  'typescript/no-implied-eval', 'typescript/only-throw-error', 'typescript/prefer-promise-reject-errors',
  'typescript/no-array-delete', 'typescript/no-for-in-array', 'typescript/no-unsafe-unary-minus',
];
const V22_BASE_ADDED = [
  'no-shadow', 'no-nested-ternary', 'max-params', 'no-await-in-loop', 'radix', 'no-bitwise', 'no-throw-literal',
  'no-self-compare', 'unicorn/no-array-sort', 'unicorn/no-array-reverse',
];
const V22_TYPEAWARE_ADDED = [
  'typescript/switch-exhaustiveness-check', 'typescript/no-unsafe-return', 'typescript/no-unsafe-assignment',
  'typescript/no-unnecessary-condition', 'typescript/consistent-return', 'typescript/no-unsafe-call',
  'typescript/no-unsafe-member-access', 'typescript/no-unsafe-argument',
];

/** Rule codes oxlint reports for one file, e.g. eslint(no-shadow) -> eslint/no-shadow. */
function reportedRules(bin: string, config: string, file: string): { readonly status: number | null; readonly ids: string[] } {
  const r = spawnSync(bin, ['-c', here(config), '-f', 'json', here(file)], { encoding: 'utf8' });
  const body = recordOf(JSON.parse(r.stdout), 'oxlint json');
  const diags = Array.isArray(body['diagnostics']) ? body['diagnostics'] : [];
  const ids: string[] = [];
  for (const d of diags) {
    const code = recordOf(d, 'diagnostic')['code'];
    const m = typeof code === 'string' ? /^([\w-]+)\(([\w-]+)\)$/.exec(code) : null;
    if (m !== null && m[1] !== undefined && m[2] !== undefined) ids.push(`${m[1].replaceAll('-', '_')}/${m[2]}`);
  }
  return { status: r.status, ids: ids.toSorted() };
}

describe('oxlint v2.2 configs', () => {
  test('canonical ids map config keys to oxlint plugin/rule ids', () => {
    assert.equal(canonicalRuleId('no-shadow'), 'eslint/no-shadow');
    assert.equal(canonicalRuleId('jsx-a11y/alt-text'), 'jsx_a11y/alt-text');
    assert.equal(canonicalRuleId('typescript/no-unsafe-return'), 'typescript/no-unsafe-return');
  });

  for (const config of ['oxlint.v22.json', 'oxlint.typeaware.v22.json']) {
    test(`${config}: every configured rule exists in the pinned oxlint rule list`, () => {
      const unknown = ruleKeys(config).filter((k) => !known.has(canonicalRuleId(k)));
      assert.deepEqual(unknown, []);
    });
  }

  test('base config keeps all 34 Bedrock v2 rules and adds the v2.2 rules', () => {
    const keys = new Set(ruleKeys('oxlint.v22.json'));
    assert.equal(BEDROCK_V2_BASE.length, 34);
    assert.deepEqual(BEDROCK_V2_BASE.filter((k) => !keys.has(k)), []);
    assert.deepEqual(V22_BASE_ADDED.filter((k) => !keys.has(k)), []);
    assert.ok(keys.size >= 34 + V22_BASE_ADDED.length);
  });

  test('type-aware config keeps all 17 Bedrock v2 rules and adds the v2.2 rules', () => {
    const keys = new Set(ruleKeys('oxlint.typeaware.v22.json'));
    assert.equal(BEDROCK_V2_TYPEAWARE.length, 17);
    assert.deepEqual(BEDROCK_V2_TYPEAWARE.filter((k) => !keys.has(k)), []);
    assert.deepEqual(V22_TYPEAWARE_ADDED.filter((k) => !keys.has(k)), []);
  });

  test('no-bitwise is on with an explicit opt-out override for hash/codec code', () => {
    const cfg = recordOf(readJson('oxlint.v22.json'), 'cfg');
    assert.equal(recordOf(cfg['rules'], 'rules')['no-bitwise'], 'error');
    const overrides = Array.isArray(cfg['overrides']) ? cfg['overrides'] : [];
    const optOut = overrides.some((o) => recordOf(recordOf(o, 'override')['rules'], 'override rules')['no-bitwise'] === 'off');
    assert.ok(optOut);
  });

  test('live oxlint knows every configured rule and catches every planted bug', () => {
    assert.ok(known.size > 800);
    runLive(findOxlint());
  });

  test('the oxlint locator fails closed when no binary runs', () => {
    assert.throws(() => findOxlint({ OXLINT_BIN: '/nonexistent/oxlint' }, '/nonexistent/repo-oxlint', []), /oxlint not found/);
  });

  test('a rule list that comes back empty throws with what oxlint said, never an empty set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oxlint-rules-'));
    const fake = join(dir, 'oxlint');
    writeFileSync(fake, '#!/bin/sh\necho "thread spawn failed" >&2\nexit 3\n', { mode: 0o755 });
    try {
      assert.throws(() => liveRuleList(fake), /listed no rules \(exit 3, signal null\): stdout \(empty\); stderr thread spawn failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function runLive(bin: string): void {
  const live = new Set(liveRuleList(bin));
  for (const config of ['oxlint.v22.json', 'oxlint.typeaware.v22.json']) {
    assert.deepEqual(ruleKeys(config).map(canonicalRuleId).filter((id) => !live.has(id)), [], `${config}: ${live.size} live rules from ${bin}`);
  }
  const bad = reportedRules(bin, 'oxlint.v22.json', 'fixtures/bad.ts');
  assert.notEqual(bad.status, 0);
  const expected = V22_BASE_ADDED.map(canonicalRuleId).toSorted();
  assert.deepEqual(expected.filter((id) => !bad.ids.includes(id)), []);
  const good = reportedRules(bin, 'oxlint.v22.json', 'fixtures/good.ts');
  assert.deepEqual(good.ids, []);
  assert.equal(good.status, 0);
}
