// skills-fleet tests: the real fleet passes its gate, and every planted bug makes the gate fail for the right reason.
//   node --test evals/verify-skills.test.ts   (the radar bench itself is proven in packages/radar/test)
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson, readJsonFile } from '../packages/contract/json.ts';
import { sha256 } from '../packages/contract/contract.api.ts';
import { parseTrial } from '../packages/radar/trial.api.ts';
import { AGENTS_MD_MAX_BYTES, DESCRIPTIONS_MAX_BYTES, fleetPaths, verify, verifySkillsAndCorpus } from './verify-skills.ts';
import { commandContext, skillCommandFindings } from './skill-commands.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY = join(ROOT, 'evals', 'verify-skills.ts');
const TODAY = '2026-12-09';
const SKILL = 'skills/siso-poteto-mode/SKILL.md';
const FLEET = readdirSync(join(ROOT, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
const SPECIFIC_GATES: Readonly<Record<string, string>> = {
  'siso-benchmark': 'bin/siso-bench.ts',
  'siso-speed-audit': 'packages/bench/speed-audit.ts',
  'siso-first-principles': 'packages/agent-kit/reason.test.ts',
  'ui-hub': 'packages/agent-kit/agent-kit.test.ts',
  'agent-compute-ecosystem': 'packages/agent-kit/compute-pack.test.ts',
  'siso-formal-audit': 'packages/formal/bin/siso-formal.ts',
  'siso-dispatch-brief': 'evals/brief-lint.test.ts',
};

interface Run { readonly code: number | null; readonly out: string }
type Obj = Record<string, unknown>;

function run(args: string[]): Run {
  const r = spawnSync(process.execPath, [VERIFY, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Every repo path a real skill's commands name, as skill-commands resolves them: a skill that cites a new tool needs no edit here. */
function namedPaths(): string[] {
  const named = new Set<string>(), ctx = { ...commandContext(ROOT), exists: (rel: string): boolean => { named.add(rel); return true; } };
  for (const s of readdirSync(join(ROOT, 'skills'))) {
    const f = join(ROOT, 'skills', s, 'SKILL.md');
    if (!existsSync(f)) continue;
    const src = readFileSync(f, 'utf8');
    for (const rel of fleetPaths(src)) named.add(rel);
    skillCommandFindings(src, { ...ctx, skillDir: join('skills', s) });
  }
  return [...named].filter(rel => !rel.split('/').includes('..') && existsSync(join(ROOT, rel)));
}
const NAMED = namedPaths();
const { candidates } = readJsonFile(join(ROOT, 'packages/radar/candidates.json')) as { candidates: { repo?: unknown; trial?: unknown }[] };
const targets = candidates.flatMap(c => c.trial === undefined ? [] : [parseTrial(c.repo, c.trial).trial.target]);
const radarFiles = ['packages/radar', 'packages/contract', 'package-lock.json', 'corpus/RETIRED-CLAIMS.json', ...targets];

// Exercise the shipped Radar subprocess on the control and Radar faults. Skill and corpus faults exercise their own gate in process.
const verifyRadarCopy = (t: TestContext, plant?: (dir: string) => void) => verifyCopy(t, plant, TODAY, verify);
function verifyCopy(t: TestContext, plant?: (dir: string) => void, today = TODAY, check = verifySkillsAndCorpus): Run {
  const dir = mkdtempSync(join(tmpdir(), 'skills-fleet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['skills', 'corpus/SOURCES.json', 'corpus/PEOPLE-GRAPH.json', 'AGENTS.md', 'CLAUDE.md', 'package.json', 'evals/verify-skills.ts', 'packages/radar/floors.json'];
  for (const d of new Set([...files, ...Object.values(SPECIFIC_GATES), ...NAMED, ...(check === verify ? radarFiles : [])])) {
    cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  }
  plant?.(dir);
  try {
    const r = check(dir, { today });
    const out = r.errors.map(e => `${e.file}: ${e.message}`).join('\n');
    return { code: r.ok ? 0 : 1, out };
  } catch (e) { return { code: 2, out: `verify-skills: ${e instanceof Error ? e.message : String(e)}` }; }
}

const rawEdit = (dir: string, rel: string, fn: (s: string) => string): void => writeFileSync(join(dir, rel), fn(readFileSync(join(dir, rel), 'utf8')));
/** Re-pins skills/<name>/skill.json to the current SKILL.md bytes, as an author does after a deliberate edit. */
function repin(dir: string, skillRel: string): void {
  const manifest = join(dir, dirname(skillRel), 'skill.json');
  const m = readJsonFile(manifest) as Obj;
  writeFileSync(manifest, JSON.stringify({ ...m, skillSha256: sha256(readFileSync(join(dir, skillRel))) }));
}
/** Edits a file; a SKILL.md edit is re-pinned so each test plants exactly one fault. */
const edit = (dir: string, rel: string, fn: (s: string) => string): void => {
  rawEdit(dir, rel, fn);
  if (rel.endsWith('/SKILL.md')) repin(dir, rel);
};
const editJson = (dir: string, rel: string, fn: (j: Obj) => Obj): void => edit(dir, rel, (s) => JSON.stringify(fn(parseJson(s) as Obj), null, 2));

test('the real fleet passes verify-skills on the real clock', () => {
  const r = run([]);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`PASS verify-skills: ${FLEET.length} skills,`), r.out);
});

test('control: an unplanted copy passes', (t) => {
  const r = verifyRadarCopy(t);
  assert.equal(r.code, 0, r.out);
});

test('the full gate reports both expired skills and a changed trial target in the same checkout', t => {
  const r = verifyCopy(t, dir => rawEdit(dir, 'packages/truth/lib/rewrite-parity.ts', s => s + '\n'), '2027-03-10', verify);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /reviewBy/);
  assert.match(r.out, /stale or inconsistent trial trial-rewrite-parity/);
});

test('turn-0: the real AGENTS.md, CLAUDE.md and skill descriptions sit under their byte ceilings, and are measured', () => {
  const r = verify(ROOT, { today: TODAY });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const md = r.turn0.instructionBytes['AGENTS.md'] ?? 0;
  assert.ok(md > 0 && md <= AGENTS_MD_MAX_BYTES, `AGENTS.md ${md} B`);
  assert.ok(r.turn0.descriptionBytes > 0 && r.turn0.descriptionBytes <= DESCRIPTIONS_MAX_BYTES, `descriptions ${r.turn0.descriptionBytes} B`);
});

test('planted: an AGENTS.md one byte over the Turn-0 ceiling fails', (t) => {
  const r = verifyCopy(t, (d) => rawEdit(d, 'AGENTS.md', (s) => s + 'x'.repeat(AGENTS_MD_MAX_BYTES + 1 - Buffer.byteLength(s))));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`^AGENTS\\.md: ${AGENTS_MD_MAX_BYTES + 1} bytes, over the ${AGENTS_MD_MAX_BYTES}-byte Turn-0 budget`, 'm'));
});

test('planted: an oversized CLAUDE.md fails the same ceiling', (t) => {
  const r = verifyCopy(t, (d) => rawEdit(d, 'CLAUDE.md', (s) => s + '- rule\n'.repeat(1000)));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^CLAUDE\.md: \d+ bytes, over the 4096-byte Turn-0 budget/m);
});

test('planted: skill descriptions summing over the Turn-0 budget fail, though each one is within 1024 chars', (t) => {
  const r = verifyCopy(t, (d) => {
    for (const name of readdirSync(join(d, 'skills')).filter((n) => !n.includes('.')).slice(0, 9)) {
      const padded = 'Turn-0 bloat padding for the budget test. '.repeat(23).trim(); // 988 chars: within the per-skill 1024
      edit(d, `skills/${name}/SKILL.md`, (s) => s.replace(/^description: .*$/m, `description: ${padded}`));
    }
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`^skills: skill descriptions total \\d+ bytes, over the ${DESCRIPTIONS_MAX_BYTES}-byte Turn-0 budget`, 'm'));
  assert.doesNotMatch(r.out, /description must be 40-1024 chars/);
});

test('planted: a skill over 120 lines fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s + 'padding line\n'.repeat(121 - s.trimEnd().split('\n').length)));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-poteto-mode\/SKILL\.md: 121 lines, over the 120-line budget/);
});

test('planted: exactly 120 lines still passes (boundary)', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s + 'padding line\n'.repeat(120 - s.trimEnd().split('\n').length)));
  assert.equal(r.code, 0, r.out);
});

test('planted: an expired reviewBy fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('reviewBy: "2027-03-09"', 'reviewBy: "2026-12-08"')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /reviewBy 2026-12-08 has expired/);
});

test('planted: the real fleet goes red the day after its reviewBy', (t) => {
  const r = verifyCopy(t, undefined, '2027-03-10');
  assert.equal(r.code, 1, r.out);
  assert.equal((r.out.match(/has expired/g) ?? []).length, FLEET.length + 2, r.out); // skills + SOURCES + PEOPLE-GRAPH
});

test('planted: a reviewBy more than 90 days out fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('reviewBy: "2027-03-09"', 'reviewBy: "2027-03-10"')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /more than 90 days out/);
});

test('planted: an impossible reviewBy date fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('reviewBy: "2027-03-09"', 'reviewBy: "2027-02-30"')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not a valid YYYY-MM-DD date/);
});

test('planted SYS-6: a missing script, an unknown npm script and a radar --runs under minRuns each fail by line', (t) => {
  const PROMOTER = 'skills/siso-benchmark-promoter/SKILL.md';
  const r = verifyCopy(t, (d) => {
    edit(d, SKILL, (s) => s.replace('```sh\n', '```sh\nnode verify.mjs "$CATALOG"\nnpm run no-such-script\n'));
    edit(d, PROMOTER, (s) => s.replace('--runs 5 > scratch/bench.json', '--runs 3 > scratch/bench.json'));
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-poteto-mode\/SKILL\.md: line \d+: `node verify\.mjs` names verify\.mjs, which exists neither/);
  assert.match(r.out, /siso-poteto-mode\/SKILL\.md: line \d+: `npm run no-such-script` names a script package\.json does not define/);
  assert.match(r.out, /siso-benchmark-promoter\/SKILL\.md: line \d+: the radar bench refuses `--runs 3`: it needs an integer >= 5/);
});

test('planted: broken PEOPLE-GRAPH.json fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, 'corpus/PEOPLE-GRAPH.json', (s) => s.replace(/}\s*$/, '')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /corpus\/PEOPLE-GRAPH\.json: invalid JSON/);
});

test('planted: broken SOURCES.json fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, 'corpus/SOURCES.json', (s) => s.replace('"schema"', 'schema')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /corpus\/SOURCES\.json: invalid JSON/);
});

test('planted: broken radar candidates.json fails', (t) => {
  const r = verifyRadarCopy(t, (d) => writeFileSync(join(d, 'packages/radar/candidates.json'), '[{"id": '));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /packages\/radar: /);
});

test('planted: a radar candidate with a status outside the vocabulary fails', (t) => {
  const r = verifyRadarCopy(t, (d) => editJson(d, 'packages/radar/candidates.json', (j) => {
    const first = (j['candidates'] as Obj[])[0];
    if (first) first['status'] = 'MAYBE';
    return j;
  }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /packages\/radar: .*status "MAYBE"/);
});

test('planted: a stale radar/scouted.json fails (the radar is three files)', (t) => {
  const r = verifyRadarCopy(t, (d) => writeFileSync(join(d, 'packages/radar/scouted.json'), '[]'));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /scouted\.json must not exist/);
});

test('planted: missing frontmatter fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace(/^---\n[\s\S]*?\n---\n/, '')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no YAML frontmatter/);
});

test('planted: an extra frontmatter key and a name/folder mismatch fail', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('name: siso-poteto-mode', 'name: poteto-mode\nversion: 2')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /frontmatter key version not allowed/);
  assert.match(r.out, /does not match folder/);
});

test('disable-model-invocation: true and false pass; any other value fails', (t) => {
  for (const v of ['true', 'false']) {
    const ok = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('disable-model-invocation: true', `disable-model-invocation: ${v}`)));
    assert.equal(ok.code, 0, ok.out);
  }
  const bad = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('disable-model-invocation: true', 'disable-model-invocation: yes')));
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /disable-model-invocation "yes" must be true or false/);
});

test('planted: hype wording and "!" in prose fail; the same inside code does not', (t) => {
  const hype = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('One task.', 'One revolutionary task!')));
  assert.equal(hype.code, 1, hype.out);
  assert.match(hype.out, /banned hype\/filler wording "revolutionar"/);
  assert.match(hype.out, /exclamation mark in prose/);
  const inCode = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace('One task.', 'One task, see `[ ! -f x ]` and `magic`.')));
  assert.equal(inCode.code, 0, inCode.out);
});

test('planted: a skill with no runnable command fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => s.replace(/```sh\n[\s\S]*?```/g, '')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no runnable command/);
});

test('planted: a $FLEET path that does not exist fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, 'skills/siso-benchmark-promoter/SKILL.md', (s) => s.replaceAll('$FLEET/packages/radar/bin/siso-radar-bench.ts', '$FLEET/packages/radar/bin/missing-bench.ts')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /names \$FLEET\/packages\/radar\/bin\/missing-bench\.ts, which does not exist/);
});

test('planted: a deleted skill fails', (t) => {
  const r = verifyCopy(t, (d) => rmSync(join(d, 'skills/siso-ach-redteam'), { recursive: true }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /skills\/siso-ach-redteam: expected skill missing/);
});

test('planted: losing a failed experiment fails (all 23 must stay)', (t) => {
  const r = verifyCopy(t, (d) => editJson(d, 'corpus/SOURCES.json', (j) => ({ ...j, failedExperiments: (j['failedExperiments'] as unknown[]).slice(1) })));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /failedExperiments must list all 23, found 22/);
});

test('planted: an 11th bottleneck or a bad enum fails', (t) => {
  const r = verifyCopy(t, (d) => editJson(d, 'corpus/SOURCES.json', (j) => {
    (j['bottlenecks'] as unknown[]).push({ id: 'B11', name: 'x', floor: 'y' });
    const first = (j['sources'] as Obj[])[0];
    if (first) first['evidence'] = 'vibes';
    return j;
  }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /bottlenecks must be exactly B01\.\.B10/);
  assert.match(r.out, /S01 evidence "vibes" invalid/);
});

test('planted: a person citing an unknown source, or a missing required person, fails', (t) => {
  const r = verifyCopy(t, (d) => editJson(d, 'corpus/PEOPLE-GRAPH.json', (j) => {
    const people = (j['people'] as Obj[]).filter((p) => p['id'] !== 'hillel-wayne');
    const first = people[0];
    if (first) first['sources'] = ['S99'];
    return { ...j, people };
  }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /required person hillel-wayne missing/);
  assert.match(r.out, /lauren-tan names a source not in SOURCES\.json/);
});

test('planted: a verified handle without a date fails', (t) => {
  const r = verifyCopy(t, (d) => editJson(d, 'corpus/PEOPLE-GRAPH.json', (j) => {
    const first = (j['people'] as Obj[])[0];
    if (first) { first['handleVerified'] = true; first['verifiedOn'] = null; }
    return j;
  }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /verified without a verifiedOn date/);
});

test('planted: a retired misquote coming back in a skill fails', (t) => {
  const r = verifyCopy(t, (d) => edit(d, SKILL, (s) => `${s}\nLauren spends 70% of her tokens on verification, so build the verifier CLI first.\n`));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /repeats retired claim R01/);
});

test('planted: the unlabelled staircase read as a lint-rule count, and a misattributed quote, fail', (t) => {
  const r = verifyCopy(t, (d) => {
    edit(d, SKILL, (s) => `${s}\nShe grew from 7 to 167 lint rules.\n`);
    editJson(d, 'corpus/PEOPLE-GRAPH.json', (j) => {
      const first = (j['people'] as Obj[])[0];
      if (first) (first['coreIdeas'] as unknown[]).push("If an agent can't verify its own work, nothing else matters");
      return j;
    });
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-poteto-mode\/SKILL\.md: repeats retired claim R03/);
  assert.match(r.out, /PEOPLE-GRAPH\.json lauren-tan: repeats retired claim R02/);
});

test('the corrected facts are present: build order, the 70% figure attributed to a third party, 99% comments, 0.5% reverts', () => {
  const src = readJsonFile(join(ROOT, 'corpus/SOURCES.json')) as { sources: { id: string; title: string; claim: string }[]; retiredClaims: unknown[] };
  const s33 = src.sources.find((s) => s.id === 'S33');
  const s34 = src.sources.find((s) => s.id === 'S34');
  assert.ok(s33 && s34, 'S33 and S34 exist');
  assert.match(s33.claim, /\(1\) lint rule with fix guidance inside the error, \(2\) clean up old patterns, \(3\) verification, \(4\) automation/);
  assert.match(s33.claim, /ban 99% of comments/);
  assert.match(s33.claim, /65,824 on Jul 31 to 1,227/);
  assert.match(s33.claim, /half a percent/);
  assert.match(s34.claim, /70%/);
  const skill = readFileSync(join(ROOT, 'skills/siso-poteto-audit/SKILL.md'), 'utf8');
  assert.match(skill, /1\. \*\*Lint rule\*\*[\s\S]*2\. \*\*Clean up the old patterns\*\*[\s\S]*3\. \*\*Verification\*\*[\s\S]*4\. \*\*Automation\*\*/);
  assert.equal(src.retiredClaims.length, 6);
});

test('every skill ships a skill.json pinned to its exact SKILL.md bytes and an existing machine gate', () => {
  for (const skill of Object.keys(SPECIFIC_GATES)) assert.ok(FLEET.includes(skill), skill);
  for (const name of FLEET) {
    const m = readJsonFile(join(ROOT, 'skills', name, 'skill.json')) as Obj;
    const bedrockOnly = ['siso-bedrock-owner', 'siso-benchmark-promoter', 'siso-gold-miner', 'siso-research-scout'].includes(name);
    assert.deepEqual(Object.keys(m), ['schema', 'machineGate', 'skillSha256', ...(bedrockOnly ? ['audience'] : []), ...('when' in m ? ['when'] : [])], name);
    if (bedrockOnly) assert.equal(m['audience'], 'bedrock', name);
    assert.equal(m['schema'], 'siso.skill-eval/1', name);
    const expectedGate = SPECIFIC_GATES[name] ?? 'evals/verify-skills.ts';
    assert.equal(m['machineGate'], expectedGate, name);
    assert.equal(m['skillSha256'], sha256(readFileSync(join(ROOT, 'skills', name, 'SKILL.md'))), name);
  }
});

test('planted: losing the first-principles reason gate breaks the skill fleet', (t) => {
  const r = verifyCopy(t, (d) => rmSync(join(d, 'packages/agent-kit/reason.test.ts')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-first-principles\/skill\.json: machineGate \$FLEET\/packages\/agent-kit\/reason\.test\.ts does not exist/);
});

test('planted: a SKILL.md edited without re-pinning skill.json fails as stale or tampered', (t) => {
  const r = verifyCopy(t, (d) => rawEdit(d, SKILL, (s) => s.replace('One task.', 'One task, edited.')));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-poteto-mode\/skill\.json: skillSha256 [0-9a-f]{64} does not match SKILL\.md \([0-9a-f]{64}\): stale or tampered/);
});

test('planted: a missing skill.json, a dangling machineGate, a bad schema and an extra key each fail', (t) => {
  const r = verifyCopy(t, (d) => {
    rmSync(join(d, 'skills/siso-ach-redteam/skill.json'));
    editJson(d, 'skills/siso-deletion-pass/skill.json', (j) => ({ ...j, machineGate: 'evals/missing-gate.ts' }));
    editJson(d, 'skills/siso-reuse-intake/skill.json', (j) => ({ ...j, schema: 'siso.skill-eval/0', blindedEval: { k: 1 } }));
    editJson(d, 'skills/siso-audit-to-bedrock/skill.json', (j) => ({ ...j, machineGate: '../outside.ts' }));
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-ach-redteam\/skill\.json: missing/);
  assert.match(r.out, /siso-deletion-pass\/skill\.json: machineGate \$FLEET\/evals\/missing-gate\.ts does not exist/);
  assert.match(r.out, /siso-reuse-intake\/skill\.json: key blindedEval not allowed/);
  assert.match(r.out, /siso-reuse-intake\/skill\.json: schema must be "siso\.skill-eval\/1"/);
  assert.match(r.out, /siso-audit-to-bedrock\/skill\.json: machineGate must be a repo-relative script path/);
});

test('planted: a when that is too long, not one plain line, or on a Bedrock-only skill fails', (t) => {
  const set = (d: string, name: string, when: unknown) => editJson(d, `skills/${name}/skill.json`, (j) => ({ ...j, when }));
  const r = verifyCopy(t, (d) => {
    set(d, 'siso-ach-redteam', `${'x'.repeat(90)}.`);
    set(d, 'siso-reuse-intake', 'two\nlines.');
    set(d, 'siso-bedrock-owner', 'running this repo.');
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /siso-ach-redteam\/skill\.json: when must be one line of at most 90 bytes/);
  assert.match(r.out, /siso-reuse-intake\/skill\.json: when must be one line/);
  assert.match(r.out, /siso-bedrock-owner\/skill\.json: when offers the skill to other repos/);
});

test('the audit-to-bedrock skill encodes the three-part lint bar and artifact-only findings', () => {
  const skill = readFileSync(join(ROOT, 'skills/siso-audit-to-bedrock/SKILL.md'), 'utf8');
  assert.match(skill, /1\. Types or architecture cannot eliminate it[\s\S]*2\. It caught a real historical bug[\s\S]*3\. Near-zero false positives/);
  assert.match(skill, /Layers 0-1 and 4-7 come before 2-3/);
  assert.match(skill, /A finding with no row is not done/);
});
