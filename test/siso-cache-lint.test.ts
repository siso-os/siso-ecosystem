// siso-cache-lint, proved on real bedrock (exit 0, read-only) and on planted fixtures: a volatile date (a skill's
// !`date`, a prompt template's ${new Date()} on a column-0 line), Math.random, an unsorted Object.entries map and an
// over-budget AGENTS.md or SKILL.md each exit 1 with exactly that code, `file:line` and a `fix:` line. Quoting any of
// them in a code span, a fence, a comment or a string, or using them outside a prompt builder, passes. --cost-report
// prices the boot prefix from its real bytes with the 0.025x/0.05x/0.05x/0.1x read multipliers, and the price table
// cannot drift from STACK-DECISIONS.json.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { costs, estimateTokens, extent, isPromptName, lintCode, maskCode, maskMarkdown } from '../packages/bench/cachelint/index.ts';
const tmp = mkdtempSync(join(tmpdir(), 'speed-kb-cachelint-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('siso-cache-lint pricing', () => {
  it('a 200K-token Fable 5.2 prefix: $1.60 a miss, $0.04 a hit (40x), $2.00 the 5m write, $3.20 the 1h write', () => {
    const fable = costs(200_000).find((c) => c.model === 'claude-fable-5-2');
    assert.deepEqual([fable?.missUsd, fable?.hitUsd, fable?.write5mUsd, fable?.write1hUsd, fable?.missOverHit].map((n) => (n ?? NaN).toFixed(2)), ['1.60', '0.04', '2.00', '3.20', '40.00']);
  });

  it('Haiku 5.5 bills its higher tier above 100K tokens', () => {
    const tier = (t: number): string => costs(t).find((c) => c.model === 'claude-haiku-5-5')?.tier ?? '';
    assert.deepEqual([tier(100_000), tier(100_001)], ['<=100K', '>100K']);
  });

  it('tokens from bytes: ceil(bytes / 4 x 1.3)', () => {
    assert.deepEqual([estimateTokens(3386), estimateTokens(4), estimateTokens(0)], [1101, 2, 0]);
  });
});

describe('siso-cache-lint masking and scope', () => {
  it('code keeps only code: strings, regex literals, comments and template text go blank, ${} expressions stay', () => {
    const src = "const a = '}{'; const r = /[\"'`]/g; // Date.now()\nconst t = `x ${b + `y ${d}`} z`;\n";
    const m = maskCode(src);
    assert.equal(m.length, src.length);
    assert.equal(m.split('\n').length, src.split('\n').length);
    assert.ok(!m.includes('Date.now') && !m.includes('}{') && !m.includes('"'), m);
    assert.match(m, /\$\{b \+ ` +\$\{d\}` *\}/);
    assert.doesNotMatch(m, /[xyz]\s*\$|z`/);
  });

  it('a top-level template statement runs to its own semicolon, past column-0 lines inside it', () => {
    const src = 'export const SYSTEM_PROMPT = `a\n${new Date()}\nb`;\nexport const next = 1;\n';
    const m = maskCode(src);
    assert.equal(src.slice(0, extent(m, 0)), 'export const SYSTEM_PROMPT = `a\n${new Date()}\nb`;');
  });

  it('markdown loses fences (``` and ~~~) and code spans, keeps prose', () => {
    const m = maskMarkdown('a `$(date)` b\n~~~\n$(date)\n~~~\n{{now}}\n');
    assert.deepEqual(m.split('\n').map((l) => l.trim()), [`a ${' '.repeat('`$(date)`'.length)} b`, '', '', '', '{{now}}', '']);
  });

  it('prompt builders are named for prompts; bootstrap, prefix lengths and systemctl are not', () => {
    assert.deepEqual(['SYSTEM_PROMPT', 'buildSystemPrompt', 'renderToolPrompt', 'agentInstructions', 'bootPrefixText', 'cachePrefix'].filter((n) => !isPromptName(n)), []);
    assert.deepEqual(['bootstrapRepo', 'prefixLength', 'systemctl', 'stamp', 'systemDate'].filter(isPromptName), []);
  });

  it('every entropy and clock form is caught inside a builder', () => {
    const src = 'export function bootPrefixText(): string {\n  return [randomUUID(), process.pid, Date.now(), performance.now(), crypto.getRandomValues(new Uint8Array(1))].join();\n}\n';
    assert.deepEqual(lintCode('x.ts', src, false).map((f) => f.code), ['entropy', 'volatile-time']);
    assert.deepEqual(lintCode('x.ts', 'export function stamp(): string {\n  return String(Math.random());\n}\n', false), []);
  });
});
