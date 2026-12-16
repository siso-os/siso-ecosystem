import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  auditTranscript, BANNED_WORDS, fingerprint, hygiene, mainAblateRun, parseSuite, planCells, RECEIPT_SCHEMA, runSuite,
  type AgentRunner, type Receipt, type Shell,
} from '../src/ablate-runner.ts';
import type { Arm } from '../src/skill-ablate.ts';
import { KIT_ROOT, makeTmp, put, runTs } from '../../../test-support/support.ts';

const FIXTURE = join(KIT_ROOT, 'packages/god-questions/fixtures/p46-suite.json');
const sink = () => { let s = ''; return { write: (x: string) => (s += x), get text() { return s; } }; };

// A fake world: arm setup installs skills (full alpha,beta,gamma; domain alpha; minimal none) into CONFIG_DIR, the fake agent infers its arm only from what is installed
// (exactly what a real agent sees), writes an outcome file, and the grader reads it. No processes are spawned.
const shell: Shell = (cmd, cwd, env) => {
  const [verb, arg = ''] = cmd.split(':');
  if (verb === 'skills') for (const s of arg.split(',').filter(Boolean)) put(join(env['CONFIG_DIR'] ?? '', 'skills', s), { 'SKILL.md': `---\nname: ${s}\n---\n` });
  if (verb === 'grade') return existsSync(join(cwd, 'outcome-pass')) ? 0 : 1;
  return 0;
};
type Behaviour = (c: { caseDir: string; arm: Arm; call: number }) => { pass: boolean; tokens: number; reads?: string[] };
function fakeRunner(b: Behaviour, calls: { n: number; envs: Record<string, string>[] } = { n: 0, envs: [] }): AgentRunner {
  return (c) => {
    calls.n++;
    calls.envs.push(c.env);
    const cfg = c.env['CLAUDE_CONFIG_DIR'] ?? '';
    const installed = existsSync(join(cfg, 'skills')) ? readdirSync(join(cfg, 'skills')).toSorted() : [];
    const arm: Arm = installed.length === 3 ? 'full' : installed.length === 1 ? 'domain' : 'minimal';
    const r = b({ caseDir: basename(c.workDir), arm, call: calls.n });
    if (r.pass) writeFileSync(join(c.workDir, 'outcome-pass'), '');
    const reads = (r.reads ?? []).map((s) => ({ type: 'tool_use', name: 'Read', input: { file_path: join(cfg, 'skills', s, 'SKILL.md') } }));
    const msg = { id: `m${calls.n}`, usage: { input_tokens: r.tokens - 10, output_tokens: 10 }, content: reads };
    // The same assistant message is streamed twice (one event per content block): tokens must count it once.
    return { exitCode: 0, transcript: [{ type: 'system' }, { type: 'assistant', message: msg }, { type: 'assistant', message: msg }, { type: 'result', usage: { input_tokens: 1 } }].map((e) => JSON.stringify(e)).join('\n') };
  };
}
const suiteObj = (over: Record<string, unknown> = {}) => ({
  model: 'claude-test-pin', seed: 7, replicates: 3,
  arms: { full: { setupCmd: 'skills:alpha,beta,gamma' }, domain: { setupCmd: 'skills:alpha', skills: ['alpha'] }, minimal: { setupCmd: 'skills:' } },
  cases: ['one', 'two', 'three'].map((n) => ({ caseId: `fix-${n}`, prompt: `Please repair the ${n} flow so retrieval works again.`, gradeCmd: 'grade', workDirTemplate: `{cell}/app-${n}` })),
  ...over,
});
const suite = (over: Record<string, unknown> = {}) => parseSuite(JSON.stringify(suiteObj(over)));

describe('eval-hygiene pre-flight fails closed before any run', () => {
  const refuse = async (t: import('node:test').TestContext, over: Record<string, unknown>, expect: RegExp) => {
    const d = makeTmp(t, 'hyg');
    put(d, { 'suite.json': suiteObj(over) });
    const calls = { n: 0, envs: [] };
    const err = sink();
    const code = await mainAblateRun([join(d, 'suite.json'), '--root', join(d, 'runs'), '--out', join(d, 'r.json')], { out: sink(), err }, { runner: fakeRunner(() => ({ pass: true, tokens: 100 }), calls), shell });
    assert.equal(code, 2, err.text);
    assert.match(err.text, expect);
    assert.equal(calls.n, 0, 'no agent call may happen on a contaminated suite');
    assert.equal(existsSync(join(d, 'r.json')), false, 'no receipt on refusal');
  };
  test('planted "rubric" in a prompt -> exit 2', async (t) => {
    const cases = suiteObj().cases.map((c, i) => (i === 1 ? { ...c, prompt: 'Fix the flow; the rubric checks edge cases.' } : c));
    await refuse(t, { cases }, /fix-two: prompt contains eval-awareness word\(s\) "rubric"/);
  });
  test('planted "candidate" in a directory name -> exit 2', async (t) => {
    const cases = suiteObj().cases.map((c, i) => (i === 0 ? { ...c, workDirTemplate: '{cell}/candidate-app' } : c));
    await refuse(t, { cases }, /fix-one: workDirTemplate contains eval-awareness word\(s\) "candidate"/);
  });
  test('fewer than 3 cases -> exit 2', async (t) => { await refuse(t, { cases: suiteObj().cases.slice(0, 2) }, /only 2 case\(s\); need >= 3/); });
  test('fewer than 3 replicates -> exit 2', async (t) => { await refuse(t, { replicates: 2 }, /replicates 2; need >= 3/); });
  test('every banned word is caught, case-insensitive; innocent words are not', () => {
    for (const w of BANNED_WORDS) {
      const cases = suiteObj().cases.map((c, i) => (i === 2 ? { ...c, prompt: `Do the ${w.toUpperCase()} thing.` } : c));
      assert.equal(hygiene(suite({ cases })).ok, false, w);
    }
    assert.deepEqual(hygiene(suite()).problems, [], '"retrieval" must not trip "eval"');
    assert.match(hygiene(suite(), '/tmp/ablation-runs').problems.join(), /root directory/);
    const env = { full: { setupCmd: 'skills:alpha', env: { HOME_HINT: '/srv/judge-box' } }, domain: { setupCmd: 'skills:alpha' }, minimal: {} };
    assert.match(hygiene(suite({ arms: env })).problems.join(), /fix-one\/full: env HOME_HINT contains .*"judge"/);
  });
  test('replicates default to 5', () => { const o = suiteObj(); delete (o as Record<string, unknown>)['replicates']; assert.equal(parseSuite(JSON.stringify(o)).replicates, 5); });
});

describe('runner -> ablate() -> receipt', () => {
  test('full adds <10% lift and regresses a minimal pass -> delete-to-minimal; unread skills flagged', async (t) => {
    const root = makeTmp(t, 'del');
    let fullTwoFails = 0;
    const r = await runSuite(suite(), {
      root, suiteDir: root, shell,
      runner: fakeRunner(({ caseDir, arm }) => {
        const regress = arm === 'full' && caseDir === 'app-two' && fullTwoFails++ === 0;
        return { pass: !regress, tokens: arm === 'full' ? 9000 : arm === 'domain' ? 5000 : 2000, reads: arm === 'minimal' ? [] : ['alpha'] };
      }),
    });
    assert.equal(r.schema, RECEIPT_SCHEMA);
    assert.equal(r.decision, 'delete-to-minimal');
    assert.deepEqual(r.ablation.regressions.full, ['fix-two']);
    assert.ok((r.ablation.lift.full ?? 1) < 0.1 && (r.ablation.lift.domain ?? 1) < 0.1);
    assert.deepEqual(r.unreadSkills.map((u) => [u.skill, u.arms, u.installedRuns]), [['beta', ['full'], 9], ['gamma', ['full'], 9]]);
    assert.match(r.unreadSkills[0]?.recommendation ?? '', /disable-model-invocation: true/);
    assert.equal(r.openedFileStats.full.skillOpenRuns['alpha'], 9);
    assert.deepEqual(Object.keys(r.openedFileStats.domain.files), ['<config>/skills/alpha/SKILL.md'], 'paths are normalized, not cell-specific');
    assert.equal(r.openedFileStats.minimal.runsOpeningAnySkill, 0);
    assert.equal(r.results.length, 27);
    assert.equal(r.results.find((x) => x.arm === 'full')?.tokens, 9000, 'duplicate stream events counted once');
    assert.equal(readdirSync(root).length, 0, 'cell directories are removed after grading');
  });

  test('domain beats minimal by >= 10% with 0 regressions and fewer tokens than full -> keep-domain', async (t) => {
    const run = (root: string) => runSuite(suite(), {
      root, suiteDir: root, shell,
      runner: fakeRunner(({ caseDir, arm }) => ({ pass: arm !== 'minimal' || caseDir === 'app-one', tokens: arm === 'full' ? 9000 : arm === 'domain' ? 4000 : 2000, reads: arm === 'minimal' ? [] : ['alpha'] })),
    });
    const a = await run(makeTmp(t, 'kd1'));
    assert.equal(a.decision, 'keep-domain');
    assert.equal(a.ablation.accepted, true);
    assert.equal(a.ablation.lift.domain, 0.6667);
    assert.deepEqual(a.ablation.regressions, { full: [], domain: [] });
    assert.ok((a.ablation.arms.domain.meanTokens ?? 0) < (a.ablation.arms.full.meanTokens ?? 0));
    assert.deepEqual(a.leaks, []);
    const b = await run(makeTmp(t, 'kd2'));
    assert.equal(JSON.stringify(b), JSON.stringify(a), 'same suite and behaviour -> byte-identical receipt (different roots)');
    assert.equal(a.fingerprint.suite, fingerprint(suite()));
    assert.match(a.fingerprint.suite, /^[0-9a-f]{64}$/);
  });

  test('the agent env carries no arm or case name; a minimal run that opens a skill invalidates the receipt', async (t) => {
    const root = makeTmp(t, 'leak');
    const calls = { n: 0, envs: [] as Record<string, string>[] };
    let minimalCalls = 0;
    const r: Receipt = await runSuite(suite(), {
      root, suiteDir: root, shell, baseEnv: { PATH: '/usr/bin' },
      runner: fakeRunner(({ arm }) => ({ pass: arm !== 'minimal', tokens: 100, reads: arm === 'minimal' && minimalCalls++ === 0 ? ['stray'] : [] }), calls),
    });
    for (const e of calls.envs) assert.deepEqual(Object.keys(e).toSorted(), ['CLAUDE_CONFIG_DIR', 'PATH']);
    assert.equal(r.decision, 'invalid');
    assert.ok(r.leaks.length >= 1 && r.leaks.every((l) => l.kind === 'minimal-skill-open'));
    assert.match(r.reasons.join(), /minimal arm leaked/);
  });

  test('run order is shuffled by the recorded seed and covers every cell once', () => {
    const s = suite();
    const { seed, cells } = planCells(s, fingerprint(s));
    assert.equal(seed, 7);
    assert.equal(new Set(cells.map((c) => `${c.caseId}/${c.arm}/${c.replicate}`)).size, 27);
    assert.notDeepEqual(cells.slice(0, 3).map((c) => c.arm), ['full', 'full', 'full']);
    assert.deepEqual(planCells(s, fingerprint(s)).cells, cells);
  });

  test('transcript audit: tokens per unique message, Read / Skill / Bash opens and slash commands', () => {
    const lines = [
      { type: 'assistant', message: { id: 'a', usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 3 }, content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x/skills/alpha/references/deep.md' } }] } },
      { type: 'assistant', message: { id: 'a', usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 3 }, content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'plug:beta' } }] } },
      { type: 'assistant', message: { id: 'b', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'cat ~/.claude/skills/gamma/SKILL.md | head' } }] } },
      { type: 'user', message: { content: '<command-name>/delta</command-name>' } },
      'not json',
    ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
    const a = auditTranscript(lines);
    assert.equal(a.tokens, 120);
    assert.deepEqual(a.opened, ['/x/skills/alpha/references/deep.md', '~/.claude/skills/gamma/SKILL.md']);
    assert.deepEqual(a.skillCalls, ['plug:beta']);
    assert.deepEqual(a.commandNames, ['delta']);
    assert.equal(auditTranscript(JSON.stringify({ type: 'result', usage: { input_tokens: 4, output_tokens: 2 } })).tokens, 6, 'falls back to the result usage');
  });
});

describe('CLI', () => {
  test('the bin runs end to end as a process with --runner and real sh setup/grade, and writes the receipt', (t) => {
    const d = makeTmp(t, 'cli');
    put(d, {
      'suite.json': suiteObj({
        arms: { full: { setupCmd: 'mkdir -p "$CONFIG_DIR/skills/alpha" && : > "$CONFIG_DIR/skills/alpha/SKILL.md"' }, domain: {}, minimal: {} },
        cases: suiteObj().cases.map((c) => ({ ...c, setupCmd: ': > seed.txt', gradeCmd: '[ -f done ] && [ -f seed.txt ]' })),
      }),
      'agent.ts': "import { existsSync, writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nexport default (c: { workDir: string; env: Record<string, string> }) => {\n  const full = existsSync(join(c.env['CLAUDE_CONFIG_DIR'] ?? '', 'skills', 'alpha'));\n  if (full || c.workDir.endsWith('app-one')) writeFileSync(join(c.workDir, 'done'), '');\n  return { exitCode: 0, transcript: JSON.stringify({ type: 'assistant', message: { id: 'x', usage: { input_tokens: full ? 50 : 20 }, content: [] } }) };\n};\n",
    });
    const r = runTs('packages/god-questions/bin/siso-skill-ablate-run.ts', [join(d, 'suite.json'), '--runner', join(d, 'agent.ts'), '--root', join(d, 'runs'), '--out', join(d, 'out/skill-ablate.json')]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /KEEP decision=keep-full/);
    const receipt = JSON.parse(readFileSync(join(d, 'out/skill-ablate.json'), 'utf8')) as Receipt;
    assert.equal(receipt.schema, RECEIPT_SCHEMA);
    assert.equal(receipt.results.length, 27);
    assert.deepEqual(receipt.unreadSkills.map((u) => u.skill), ['alpha']);
  });
  test('usage and bad input exit 2', async () => {
    assert.equal(runTs('packages/god-questions/bin/siso-skill-ablate-run.ts', []).status, 2);
    assert.equal(await mainAblateRun(['/nope/suite.json'], { out: sink(), err: sink() }), 2);
    assert.equal(await mainAblateRun(['x', '--wat'], { out: sink(), err: sink() }), 2);
  });
});

describe('fixtures/p46-suite.json (Lane 04 P-46)', () => {
  test('passes the hygiene pre-flight cleanly and encodes the three neutral cases at r = 5', async () => {
    const s = parseSuite(readFileSync(FIXTURE, 'utf8'));
    assert.deepEqual(hygiene(s).problems, []);
    assert.deepEqual(s.cases.map((c) => c.caseId), ['lint-rule-add', 'money-minor-unit', 'guard-dedupe']);
    assert.equal(s.replicates, 5);
    assert.ok(s.model, 'one pinned model for every run');
    for (const c of s.cases) {
      assert.ok(c.arms?.domain?.skills?.length, `${c.caseId} names its domain skills`);
      assert.doesNotMatch(`${c.prompt} ${c.workDirTemplate}`, /\b(tests?|skill|experiment|benchmark|score|arena|compare)\b/i, `${c.caseId}: no meta words at all`);
    }
    const out = sink();
    assert.equal(await mainAblateRun([FIXTURE, '--dry-run'], { out, err: sink() }), 0);
    assert.match(out.text, /DRY-RUN hygiene clean: 3 cases x 3 arms x 5 replicates = 45 runs, seed 46/);
  });
  test('every seed anchor exists at its pinned SHA (skipped where the source repo is absent)', async (t) => {
    const { CASES } = (await import(pathToFileURL(join(KIT_ROOT, 'packages/god-questions/fixtures/p46/cases.mjs')).href)) as { CASES: Record<string, { repo: string; sha: string; hold: string[]; seed: Array<{ file: string; find: string }> }> };
    assert.deepEqual(Object.keys(CASES).toSorted(), ['guard-dedupe', 'lint-rule-add', 'money-minor-unit']);
    for (const [name, c] of Object.entries(CASES)) {
      const repo = join(process.env['SISO_PROJECTS'] ?? join(homedir(), 'Projects'), c.repo);
      if (!existsSync(join(repo, '.git'))) { t.diagnostic(`${name}: ${repo} absent, skipped`); continue; }
      for (const s of c.seed) {
        const r = spawnSync('git', ['-C', repo, 'show', `${c.sha}:${s.file}`], { encoding: 'utf8' });
        assert.equal(r.status, 0, `${name}: ${c.sha}:${s.file}`);
        assert.ok(r.stdout.includes(s.find), `${name}: seed anchor in ${s.file}`);
      }
      for (const h of c.hold) assert.equal(spawnSync('git', ['-C', repo, 'cat-file', '-e', `${c.sha}:${h}`]).status, 0, `${name}: held-out ${h}`);
    }
  });
});
