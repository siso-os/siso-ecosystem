// siso-cache-lint, proved on real bedrock (exit 0, read-only) and on planted fixtures: a volatile date (a skill's
// !`date`, a prompt template's ${new Date()} on a column-0 line), Math.random, an unsorted Object.entries map and an
// over-budget AGENTS.md or SKILL.md each exit 1 with exactly that code, `file:line` and a `fix:` line. Quoting any of
// them in a code span, a fence, a comment or a string, or using them outside a prompt builder, passes. --cost-report
// prices the boot prefix from its real bytes with the 0.025x/0.05x/0.05x/0.1x read multipliers, and the price table
// cannot drift from STACK-DECISIONS.json.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bootPrefix, estimateTokens } from '../packages/bench/cachelint/index.ts';

const here = join(import.meta.dirname, '..');
const BEDROCK = here; // this repo: the tests run against the tree they sit in
const CLI = join(here, 'bin', 'siso-cache-lint.ts');
const tmp = mkdtempSync(join(tmpdir(), 'speed-kb-cachelint-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

type Files = Readonly<Record<string, string>>;
function fixture(files: Files): string {
  const root = mkdtempSync(join(tmp, 'repo-'));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return root;
}

interface Ran { readonly code: number | null; readonly out: string; readonly err: string; readonly codes: readonly string[] }
function lint(root: string, ...args: readonly string[]): Ran {
  const r = spawnSync(process.execPath, [CLI, '--repo', root, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, codes: [...r.stderr.matchAll(/^\S+:\d+: \[([\w-]+)\]/gm)].map((m) => m[1] ?? '') };
}
/** One planted fault: exit 1, exactly that code, at that file:line, with a fix line. */
function bites(r: Ran, code: string, at: string, message: RegExp): void {
  assert.equal(r.code, 1, r.err);
  assert.deepEqual(r.codes, [code], r.err);
  const lines = r.err.split('\n');
  const i = lines.findIndex((l) => l.startsWith(`${at}: [${code}] `));
  assert.ok(i >= 0, `${at}: [${code}] not in:\n${r.err}`);
  assert.match(lines[i] ?? '', message);
  assert.match(lines[i + 1] ?? '', /^ {2}fix: \S/);
}
const rows = (n: number, head: string): string => `${[head, ...Array.from({ length: n - 1 }, (_, i) => `- line ${i + 1}`)].join('\n')}\n`;

const CLEAN: Files = {
  'CLAUDE.md': '@AGENTS.md\n',
  'AGENTS.md': '# Agents\nRead @docs/boot.md first.\nRun `date` yourself when you need the time; never paste it here.\n',
  'docs/boot.md': '# Boot\nStable facts only. Back to @../AGENTS.md (a cycle the loader stops).\n',
  'skills/release/SKILL.md': '# Release\nStamp the receipt with:\n```bash\necho "$(date -u +%FT%TZ) $RANDOM"\n```\n'
    + 'Templates such as `{{now}}` and `${new Date()}` are quoted here, not rendered.\n',
  'src/prompt.ts': [
    '// Math.random() in a comment is not code.',
    'export function buildSystemPrompt(tools: Readonly<Record<string, string>>, today: string): string {',
    "  const quoted = 'Math.random() and new Date() in a string are text';",
    '  const listed = Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `- ${k}: ${v}`);',
    "  const fixed = new Date('2026-01-01T00:00:00Z').toISOString();",
    '  return `Rules as of ${today} (${fixed}).',
    "${listed.join('\\n')}",
    '${quoted.length}`;',
    '}',
    'export function stamp(): string {',
    '  return new Date().toISOString();',
    '}',
    '',
  ].join('\n'),
  'src/prompt.test.ts': 'export const promptNonce = (): string => `${Math.random()}`;\n',
};

describe('siso-cache-lint on real bedrock', () => {
  it('exits 0, and --cost-report prices its boot prefix (CLAUDE.md + AGENTS.md) from the real bytes', () => {
    const status = (): string => spawnSync('git', ['status', '--porcelain'], { cwd: BEDROCK, encoding: 'utf8' }).stdout;
    const before = status();
    const r = lint(BEDROCK, '--cost-report', '--json');
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out) as {
      findings: unknown[]; cost: { files: { file: string; bytes: number }[]; tokens: number;
        costs: { model: string; readMultiplier: number; missOverHit: number }[] };
    };
    assert.deepEqual(report.findings, []);
    const boot = bootPrefix(BEDROCK);
    assert.deepEqual(report.cost.files, boot.map((file) => ({ file, bytes: statSync(join(BEDROCK, file)).size })));
    assert.equal(report.cost.tokens, estimateTokens(report.cost.files.reduce((n, f) => n + f.bytes, 0)));
    assert.deepEqual(report.cost.costs.map((c) => [c.model, c.readMultiplier, c.missOverHit]), [
      ['claude-fable-5-2', 0.025, 40], ['claude-opus-5-5', 0.05, 20], ['claude-sonnet-5-5', 0.05, 20], ['claude-haiku-5-5', 0.1, 10],
    ]);
    const text = lint(BEDROCK, '--cost-report');
    assert.match(text.out, /^siso-cache-lint: ok, \d+ prompt doc\(s\), \d+ code file\(s\), no finding\nboot prefix: CLAUDE\.md \(\d+ B\) \+ AGENTS\.md/);
    assert.equal(status(), before);
  });
});

describe('siso-cache-lint: each rule bites on its planted fault', { concurrency: true }, () => {
  it('a clean repo exits 0: quoted dates and randoms, a sorted map, a fixed date, a non-prompt clock, a test file, an import cycle', () => {
    const r = lint(fixture(CLEAN));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /ok, 4 prompt doc\(s\), 1 code file\(s\), no finding/);
  });

  it('prices an external repo without STACK-DECISIONS.json and reports no drift', () => {
    const r = lint(fixture({ 'AGENTS.md': 'Stable.\n' }), '--cost-report');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.match(r.out, /^siso-cache-lint: ok, 1 prompt doc\(s\), 0 code file\(s\), no finding\nboot prefix: AGENTS\.md \(8 B\)/);
    assert.match(r.out, /claude-fable-5-2/);
  });

  it('volatile date: a skill injecting !`date` exits 1 at that line', () => {
    bites(lint(fixture({ ...CLEAN, 'skills/daily/SKILL.md': '# Daily\nToday is !`date +%F`.\n' })), 'volatile-time', 'skills/daily/SKILL.md:2',
      /!`date \+%F` injects the clock/);
  });

  it('volatile date: ${new Date()} on a column-0 line of a top-level prompt template exits 1 at that line', () => {
    const src = 'export const SYSTEM_PROMPT = `You are the release agent.\n${new Date().toISOString().slice(0, 10)} is today.\n`;\n';
    bites(lint(fixture({ ...CLEAN, 'src/system.ts': src })), 'volatile-time', 'src/system.ts:2', /new Date\(\) in prompt builder SYSTEM_PROMPT/);
  });

  it('volatile date: an imported boot doc rendering {{ now }} exits 1 (the import is followed)', () => {
    bites(lint(fixture({ ...CLEAN, 'docs/boot.md': '# Boot\nGenerated {{ now }}.\n' })), 'volatile-time', 'docs/boot.md:2', /\{\{date\}\} template/);
  });

  it('Math.random: a prompt builder adding a nonce exits 1 at that line', () => {
    const src = 'export function promptWithNonce(): string {\n  return `nonce ${Math.random().toString(36)}`;\n}\n';
    bites(lint(fixture({ ...CLEAN, 'src/nonce.ts': src })), 'entropy', 'src/nonce.ts:2', /Math\.random\(\) in prompt builder promptWithNonce/);
  });

  it('unsorted map: Object.entries into a tool list exits 1; the same list sorted passes', () => {
    const src = (sort: string): string => 'export function renderToolPrompt(tools: Readonly<Record<string, string>>): string {\n'
      + `  return Object.entries(tools)${sort}.map(([k, v]) => \`- \${k}: \${v}\`).join('\\n');\n}\n`;
    bites(lint(fixture({ ...CLEAN, 'src/tools.ts': src('') })), 'unsorted-keys', 'src/tools.ts:2',
      /Object\.entries\(\) feeds prompt builder renderToolPrompt unsorted/);
    assert.equal(lint(fixture({ ...CLEAN, 'src/tools.ts': src('.toSorted(([a], [b]) => a.localeCompare(b))') })).code, 0);
  });

  it('over budget: AGENTS.md at 101 lines or 9,000 bytes, SKILL.md at 121 lines; 100 and 120 lines pass', () => {
    bites(lint(fixture({ ...CLEAN, 'AGENTS.md': rows(101, '# Agents') })), 'over-budget', 'AGENTS.md:101', /101 lines over the 100-line budget/);
    bites(lint(fixture({ ...CLEAN, 'AGENTS.md': `${'x'.repeat(224)}\n`.repeat(40) })), 'over-budget', 'AGENTS.md:37', /9000 bytes over the 8192-byte budget/);
    bites(lint(fixture({ ...CLEAN, 'skills/big/SKILL.md': rows(121, '# Big') })), 'over-budget', 'skills/big/SKILL.md:121',
      /121 lines over the 120-line budget/);
    assert.equal(lint(fixture({ ...CLEAN, 'AGENTS.md': rows(100, '# Agents'), 'skills/big/SKILL.md': rows(120, '# Big') })).code, 0);
  });

  it('--prompts checks a whole file: an unexported helper drawing Math.random passes by default and bites when named', () => {
    const root = fixture({ ...CLEAN, 'src/render.ts': 'function body(): string {\n  return `seed ${Math.random()}`;\n}\n'
      + 'export const render = (): string => body();\n' });
    assert.equal(lint(root).code, 0);
    bites(lint(root, '--prompts', 'src/render.ts'), 'entropy', 'src/render.ts:2', /Math\.random\(\)/);
  });

  it('price drift: a STACK-DECISIONS.json that disagrees with the price table exits 1 at its key', () => {
    const stack = { promptCachePricing: {
      cacheReadMultiplier: { 'claude-fable-5-2': 0.05, 'claude-opus-5-5': 0.05, 'claude-sonnet-5-5': 0.05, default: 0.1 },
      cacheWriteMultiplier: { '5m': 1.25, '1h': 2 },
    } };
    bites(lint(fixture({ ...CLEAN, 'STACK-DECISIONS.json': `${JSON.stringify(stack, null, 2)}\n` })), 'price-drift', 'STACK-DECISIONS.json:4',
      /claude-fable-5-2 cache read multiplier: STACK says 0\.05, the price table says 0\.025/);
  });
});

describe('siso-cache-lint never reports what it cannot judge as 0', () => {
  it('exit 2: a missing repo, a --prompts file outside it, a bad --tokens, --tokens without --cost-report, an unknown flag', () => {
    const root = fixture(CLEAN);
    const cases: readonly [string, Ran, RegExp][] = [
      ['missing repo', lint(join(tmp, 'nope')), /is not a directory/],
      ['outside prompts', lint(root, '--prompts', '../outside.ts'), /is not a file inside the repo/],
      ['bad tokens', lint(root, '--cost-report', '--tokens', 'abc'), /--tokens abc is not a positive integer/],
      ['tokens alone', lint(root, '--tokens', '5'), /only applies with --cost-report/],
      ['unknown flag', lint(root, '--bogus'), /Unknown option '--bogus'/],
    ];
    for (const [name, r, why] of cases) {
      assert.equal(r.code, 2, `${name}: ${r.err}`);
      assert.match(r.err, why, name);
    }
  });
});

describe('standalone cache lint', () => {
  it('catches inline prompts, local aliases, unexported builders and Python APIs without flagging the last user turn', () => {
    const r = lint(fixture({
      'agent.ts': [
        'const today = new Date().toISOString();',
        'function buildSystemPrompt() { return `Now ${Date()}`; }',
        'client.messages.create({system: `now ${new Date()}`, metadata: randomUUID()});',
        'client.messages.create({system: `day ${today}`, messages: [{role: "user", content: `today ${new Date()}`}]});',
        'const system = `nonce ${crypto.randomUUID()}`;',
        'const prompt: string = `today ${Date.now()}`;',
        'client.messages.create({"system": [{type: "text", text: String(Date.now())}]});',
        'client.messages.create({messages: [{role: "system", content: `id ${randomUUID()}`}, {role: "user", content: `ok ${Date.now()}`}]});',
        'client.messages.create({messages: [{role: "user", content: `id ${randomUUID()}`, cache_control: {type: "ephemeral"}}]});',
        'client.messages.create({system: "fixed", metadata: Date.now()});',
      ].join('\n'),
      'agent.py': [
        'from datetime import date',
        'from uuid import uuid4',
        'client.messages.create(system=f"now {datetime.now()}")',
        'system_prompt = f"""at\n{datetime.utcnow()}"""',
        'prompt = f"clock {time.time()}"',
        'system = f"day {date.today()}"',
        'instructions = f"fmt {time.strftime(\'%Y-%m-%d\')}"',
        'system = f"key {uuid.uuid4()}"',
        'prompt = f"bare {uuid4()}"',
        'prompt = f"sample {random.choice(options)}"',
        'client.messages.create(system="fixed", messages=[{"role": "user", "content": f"now {date.today()}"}])',
        'prompt = "literal random.random()" # datetime.now()',
        'log(time.time())',
      ].join('\n'),
    }));
    assert.equal(r.code, 1, r.err);
    assert.deepEqual(r.codes, [
      'volatile-time', 'volatile-time', 'volatile-time', 'volatile-time', 'volatile-time', 'entropy', 'entropy', 'entropy',
      'volatile-time', 'volatile-time', 'volatile-time', 'entropy', 'volatile-time', 'volatile-time', 'entropy', 'entropy',
    ], r.err);
  });

  it('allows a volatile date in the last uncached user turn (the recommended fix)', () => {
    const r = lint(fixture({
      'ok.ts': 'client.messages.create({ system: "Stable instructions.", messages: [{ role: "user", content: `Today is ${new Date().toISOString()}` }] });\n',
      'ok.py': 'client.messages.create(system="Stable.", messages=[{"role": "user", "content": f"Today {date.today()}"}])\n',
    }));
    assert.equal(r.code, 0, r.err);
  });

  it('makes budgets opt-in and prices both providers at the long-context boundary', () => {
    const repo = fixture({ 'AGENTS.md': rows(101, 'Stable') });
    const pub = join(here, 'packages/bench/cachelint/public.ts');
    const run = (...args: string[]) => spawnSync(process.execPath, [pub, '--repo', repo, ...args], { encoding: 'utf8' });
    for (const tokens of [272000, 272001]) {
      const r = run('--cost-report', '--tokens', String(tokens), '--json');
      assert.equal(r.status, 0, r.stderr);
      const report = JSON.parse(r.stdout) as { cost: { costs: { model: string; missUsd: number }[] } };
      assert.equal(report.cost.costs.find((c) => c.model === 'gpt-6.3-astra')?.missUsd, tokens * (tokens > 272000 ? 16000 : 8000) / 1e9);
      assert.match(r.stdout, /claude-opus-5-6/);
      assert.match(r.stdout, /claude-sonnet-5-6/);
    }
    const strict = run('--strict-budget');
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /over-budget/);
  });
});
