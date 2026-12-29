#!/usr/bin/env node
// polyglot-passport: sign what the suites of a commit proved, and ask which runtimes a later change may keep.
//   issue  --input run.json --key private.pem                       prints the passport
//   verify --passport passport.json --expected now.json --pub public.pem   prints { ok, reuse, rerun, ... }
// The two inputs are IssuePolyglotInput and PolyglotExpectation of packages/fleet/polyglot-passport.ts; `nowMs` is the clock's unless given.
// Exit 0 = signed, or at least one runtime is reusable; 1 = refused: run everything; 2 = usage or unreadable input.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson } from '../../contract/contract.api.ts';
import {
  issuePolyglotPassport, POLYGLOT_RUNTIMES, verifyPolyglotPassport, type EcosystemRun, type ExpectedRuntime, type IssuePolyglotInput,
  type PolyglotExpectation, type SuiteInput, type SuiteTest, type ToolchainIdentity,
} from '../index.ts';

const USAGE = 'usage: polyglot-passport.ts issue --input FILE --key PEM | verify --passport FILE --expected FILE --pub PEM\n';

type Fields = Readonly<Record<string, unknown>>;
const listOf = <T>(v: unknown, is: (x: unknown) => x is T): v is T[] => Array.isArray(v) && v.every(is);
const isText = (v: unknown): v is string => typeof v === 'string';
const texts = (v: Fields, ...keys: string[]): boolean => keys.every((k) => isText(v[k]));
const isInput = (v: unknown): v is SuiteInput => isRecord(v) && texts(v, 'path', 'sha256');
const isTest = (v: unknown): v is SuiteTest => isRecord(v) && isText(v['name']) && ['passed', 'failed', 'skipped'].some((s) => s === v['status']);
const isToolchain = (v: unknown): v is ToolchainIdentity => isRecord(v) && POLYGLOT_RUNTIMES.some((r) => r === v['runtime'])
  && texts(v, 'runtimeVersion', 'os', 'arch', 'lockfileSha256', 'runnerSha256');
const isRun = (v: unknown): v is EcosystemRun => isRecord(v) && isToolchain(v['toolchain']) && listOf(v['inputs'], isInput) && listOf(v['tests'], isTest)
  && listOf(v['selfEditPaths'], isText);
const isExpected = (v: unknown): v is ExpectedRuntime => isRecord(v) && isToolchain(v['toolchain']) && listOf(v['inputs'], isInput)
  && listOf(v['owns'], isText);
const names = (v: Fields): boolean => texts(v, 'repo', 'commitSha', 'treeSha') && typeof v['nowMs'] === 'number';
const isIssue = (v: unknown): v is IssuePolyglotInput => isRecord(v) && names(v) && typeof v['ttlMs'] === 'number' && listOf(v['ecosystems'], isRun);
const isExpectation = (v: unknown): v is PolyglotExpectation => isRecord(v) && names(v) && listOf(v['changedFiles'], isText)
  && listOf(v['controlPaths'], isText) && (v['inert'] === undefined || listOf(v['inert'], isText)) && listOf(v['runtimes'], isExpected);

function readInput<T>(path: string, is: (v: unknown) => v is T): T {
  const doc = parseStrictJson(readFileSync(path, 'utf8'));
  if (!doc.ok || !isRecord(doc.value)) throw new Error(`${path} is not a strict JSON object`);
  const value: unknown = { nowMs: Date.now(), ...doc.value };
  if (!is(value)) throw new Error(`${path} lacks a field, or one has the wrong type`);
  return value;
}

function run(argv: readonly string[]): 0 | 1 | 2 {
  try {
    const text = { type: 'string' } as const;
    const { values: v, positionals: [verb, ...rest] } = parseArgs({ args: [...argv], allowPositionals: true, options: {
      input: text, key: text, passport: text, expected: text, pub: text } });
    if (verb === 'issue' && v.input && v.key && rest.length === 0) {
      const input = readInput(v.input, isIssue);
      process.stdout.write(`${JSON.stringify(issuePolyglotPassport(input, readFileSync(v.key, 'utf8')))}\n`);
      return 0;
    }
    if (verb === 'verify' && v.passport && v.expected && v.pub && rest.length === 0) {
      const expected = readInput(v.expected, isExpectation);
      const verdict = verifyPolyglotPassport(readFileSync(v.passport, 'utf8'), expected, readFileSync(v.pub, 'utf8'));
      process.stdout.write(`${JSON.stringify(verdict)}\n`);
      return verdict.ok ? 0 : 1;
    }
    process.stderr.write(USAGE);
  } catch (error) {
    process.stderr.write(`polyglot-passport: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
  return 2;
}

process.exitCode = run(process.argv.slice(2));
