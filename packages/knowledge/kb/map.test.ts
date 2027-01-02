// The map holds together, its answers point at something real, and a question lands on the right problem or on none.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { formatNear, formatNext, formatProblem, loadAsked, loadMap, nextUp, place, type Asked, type Problem, type Sure } from './map.ts';
import { objs, readJson, str, type Json } from './parse.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const MAP = loadMap(ROOT), IDS = new Set(MAP.map((p) => p.id));
const SET = readJson(join(import.meta.dirname, 'fixtures/map-questions.json')) as Json;

const problem = (id: string, more: Partial<Problem> = {}): Problem => ({
  id, question: `What about ${id}?`, also: '', asked: [], ideal: 'It is perfect.', needs: [], today: [], gap: '', failed: [], disagree: null, next: '', ...more,
});
const byName = (a: readonly [string, string], b: readonly [string, string]): number => a[0].localeCompare(b[0]);
const answered: Partial<Problem> = { today: [{ says: 'Do it well.', sure: 'said', from: 'https://example.org' }] };
function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-map-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

describe('the map of problems', () => {
  it('has one file for each God Question on the purpose page, asking the same question', () => {
    const page = readFileSync(join(ROOT, 'GOALS/BEDROCK.md'), 'utf8');
    const rows = [...page.matchAll(/^\| \*\*(\w+)\*\* \| (.+\?) \|$/gm)];
    const areas = rows.map(([, name = '', question = '']): [string, string] => [name.toLowerCase(), question]);
    const dir = join(ROOT, 'GOALS/map');
    const files = readdirSync(dir).map((f) => readJson(join(dir, f)) as Json).map((a): [string, string] => [str(a['area']), str(a['question'])]);
    assert.equal(areas.length, 11);
    assert.deepEqual(new Map(files.toSorted(byName)), new Map(areas.toSorted(byName)));
    for (const [area] of areas) assert.ok(MAP.some((p) => p.id.startsWith(`${area}/`)), `${area} has problems`);
  });

  it('names each problem once, says what perfect would be, and waits only for problems that exist, never in a circle', () => {
    assert.equal(IDS.size, MAP.length);
    const done = new Set<string>();
    const walk = (p: Problem, path: readonly string[]): void => {
      assert.ok(!path.includes(p.id), `a circle: ${[...path, p.id].join(' > ')}`);
      if (done.has(p.id)) return;
      for (const id of p.needs) {
        const need = MAP.find((x) => x.id === id);
        assert.ok(need, `${p.id} waits for ${id}`);
        walk(need, [...path, p.id]);
      }
      done.add(p.id);
    };
    for (const p of MAP) {
      walk(p, []);
      assert.ok(p.question.endsWith('?') && p.also !== '' && p.asked.length >= 3 && p.ideal.endsWith('.'), p.id);
    }
  });

  it('gives each record a number of its own: two agents who add one each get the same next number, and Git joins them without a word', () => {
    const dir = join(ROOT, 'corpus/strata');
    for (const file of readdirSync(dir)) {
      const ids = [...readFileSync(join(dir, file), 'utf8').matchAll(/^ *"id": "([^"]+)"/gm)].map(([, id]) => id);
      assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], `${file}: give the newer one the next free number, in the links to it too`);
    }
  });

  it('only marks a program file held when something outside its tests and its package index imports or runs it', () => {
    const program = /\.(?:[cm]?[jt]s|tsx|sh|py|sql)$/;
    const isTest = (f: string): boolean =>
      /\.(?:test|spec)\.[cm]?[jt]s$/.test(f) || f.endsWith('_test.py') || f.includes('/fixtures/') || f.includes('/test/');
    const skip = new Set(['node_modules', '.git', '.out', 'scratch', 'dist']);
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(ent.name)) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walk(full, out);
        else out.push(relative(ROOT, full).replaceAll('\\', '/'));
      }
      return out;
    };
    const isCode = (f: string): boolean => /\.(?:[cm]?[jt]s|tsx|sh|py)$/.test(f) || /^\.github\/workflows\/.*\.ya?ml$/.test(f);
    const callers = walk(ROOT).filter((f) => !isTest(f) && isCode(f));
    const texts = new Map(callers.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));
    const norm = (fromFile: string, spec: string): string => relative(ROOT, resolve(ROOT, dirname(fromFile), spec)).replaceAll('\\', '/');
    const barrelsOf = (target: string): Array<{ file: string; names: string[] }> => {
      const out: Array<{ file: string; names: string[] }> = [];
      for (let dir = dirname(target); dir && dir !== '.'; dir = dirname(dir)) {
        const file = `${dir}/index.ts`;
        const text = texts.get(file);
        if (text === undefined) { if (dirname(dir) === dir) break; continue; }
        const names: string[] = [];
        for (const m of text.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/g)) {
          if (m[0].startsWith('export type') || norm(file, m[2] ?? '') !== target) continue;
          for (const part of (m[1] ?? '').split(',')) {
            const clean = part.trim();
            if (!clean || clean.startsWith('type ')) continue;
            const [orig = '', alias] = clean.split(/\s+as\s+/);
            names.push((alias ?? orig).trim());
          }
        }
        for (const m of text.matchAll(/export\s+\*\s+from\s+['"](\.[^'"]+)['"]/g)) {
          if (norm(file, m[1] ?? '') === target) names.push('*');
        }
        if (names.length > 0) out.push({ file, names });
        if (dirname(dir) === dir) break;
      }
      return out;
    };
    const hasCaller = (target: string): boolean => {
      const barrels = barrelsOf(target);
      const exclude = new Set([target, `${dirname(target)}/index.ts`, ...barrels.map((b) => b.file)]);
      const base = target.split('/').pop() ?? '';
      const dirTail = dirname(target).split('/').pop() ?? '';
      for (const [f, text] of texts) {
        if (exclude.has(f)) continue;
        if (text.includes(target)) return true;
        for (const m of text.matchAll(/(?:from|import|require)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
          if (norm(f, m[1] ?? '') === target) return true;
        }
        for (const m of text.matchAll(/new\s+URL\s*\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url/g)) {
          if (norm(f, m[1] ?? '') === target) return true;
        }
        if (/\.(?:sh|py)$/.test(target) && base && text.includes(base)
          && (text.includes(`${dirTail}/${base}`) || dirname(f) === dirname(target))) return true;
      }
      for (const b of barrels) {
        const names = new Set(b.names);
        for (const [f, text] of texts) {
          if (exclude.has(f)) continue;
          const importMatches = [
            ...text.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/g),
            ...text.matchAll(/\{([^}]+)\}\s*=\s*await\s+import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g),
          ];
          for (const m of importMatches) {
            if (m[0].startsWith('import type') || norm(f, m[2] ?? '') !== b.file) continue;
            for (const part of (m[1] ?? '').split(',')) {
              const clean = part.trim();
              if (!clean || clean.startsWith('type ')) continue;
              const orig = (clean.split(/\s+as\s+/)[0] ?? '').trim();
              if (names.has('*') || names.has(orig)) return true;
            }
          }
        }
      }
      return false;
    };
    const uncalled: string[] = [];
    for (const p of MAP) {
      for (const { sure, from } of p.today) {
        const target = from.split('#')[0] ?? '';
        if (sure !== 'held' || from.startsWith('https://') || !program.test(target) || /\.test\.[cm]?[jt]s$/.test(target)) continue;
        if (!hasCaller(target)) uncalled.push(`${p.id}: ${target}`);
      }
    }
    assert.deepEqual(uncalled, [], 'held program files must be imported or run outside their tests and package index.ts');
  });

  it('says how sure each answer is, points it at a real source, and leaves a gap and a next step', () => {
    const solved = MAP.filter((p) => p.today.length > 0);
    assert.ok(solved.length >= 121);
    const split = solved.flatMap((p) => p.disagree ?? []);
    assert.ok(split.length >= 3 && split.every((d) => d.one !== '' && d.other !== '' && d.settle !== ''), 'both sides, and what would settle it');
    for (const p of solved) {
      assert.ok(p.gap !== '' && p.next !== '', `${p.id} is never finished`);
      for (const { says, sure, from } of p.today) {
        assert.ok(says.endsWith('.'), `${p.id}: ${says}`);
        if (from.startsWith('https://')) assert.notEqual(sure, 'held', `${p.id}: only a check in this repo holds an answer`);
        else {
          const [file = '', anchor = ''] = from.split('#');
          assert.ok(existsSync(join(ROOT, file)), `${p.id}: ${from}`);
          if (anchor) assert.ok(readFileSync(join(ROOT, file), 'utf8').includes(`"${anchor}"`), `${p.id}: ${from}`);
        }
      }
    }
  });

  it('is not sure on two everyday words, nor when another part of the map is nearly as close', () => {
    const asked = ['stop two people booking the same slot', 'the disk is still full after I deleted a big file'];
    for (const q of asked) assert.equal(place(MAP, [q]).problem, null, q);
  });

  it('puts a question on the right problem when the asker adds expert words, and never on a wrong one', () => {
    const rows = objs(SET['questions']);
    const home = rows.map((r) => place(MAP, [str(r['q']), str(r['also'])]).problem?.id ?? '');
    assert.ok(home.filter((id, i) => id === str(rows[i]?.['problem'])).length >= 64);
    assert.deepEqual(rows.filter((r, i) => home[i] !== '' && home[i] !== str(r['problem'])).map((r) => str(r['q'])), []);
    const elsewhere = Array.isArray(SET['elsewhere']) ? SET['elsewhere'].map(str) : [];
    assert.deepEqual([elsewhere.length, elsewhere.filter((q) => place(MAP, [q]).problem)], [5, []]);
  });

  it('knows everyday words too, and shows the three nearest problems when it is not sure', () => {
    const rows = objs(SET['questions']), homes = rows.map((r) => ({ want: str(r['problem']), ...place(MAP, [str(r['q'])]) }));
    const right = homes.filter((h) => h.problem?.id === h.want), wrong = homes.filter((h) => h.problem && h.problem.id !== h.want);
    assert.ok(right.length >= 20 && wrong.length === 0, `${right.length} right, ${wrong.length} wrong`);
    assert.ok(right.length + homes.filter((h) => h.near.some((p) => p.id === h.want)).length >= 30, 'the right one is there to pick');
    assert.ok(homes.every((h) => h.near.length <= 3 && (h.problem === null || h.near.length === 0)));
  });

  it('is sure only with half the words, two of them, and a clear lead', () => {
    const map = [problem('a', { question: 'walrus tusk?' }), problem('b', { question: 'walrus otter seal?' }), problem('c', { asked: ['a newt in a pond'] })];
    const home = (...said: string[]) => { const r = place(map, said); return [r.problem?.id ?? '', r.near.map((p) => p.id)]; };
    assert.deepEqual(home('walrus tusk'), ['a', []]);
    assert.deepEqual(home('walrus tusk heron stork egret'), ['', ['a', 'b']], 'less than half');
    assert.deepEqual(home('walrus'), ['', ['a', 'b']], 'no lead');
    assert.deepEqual(home('newt heron'), ['', ['c']], 'one word of two');
    assert.deepEqual(home('newt'), ['c', []], 'the only word there is');
    assert.deepEqual(home('heron', 'newt pond'), ['c', []], 'another way of asking');
    assert.deepEqual(home('walrus tusk', 'b'), ['b', []], 'its own name');
    assert.deepEqual(home('heron'), ['', []]);
    assert.equal(formatNear([]), '');
    assert.equal(formatNear(map.slice(0, 1)),
      '\nThe nearest problems on our map. If one fits, ask again with --also "<its name>":\n- a: walrus tusk?\n');
  });

  it('reads a missing map as empty and unsure answers as one view', (t) => {
    assert.deepEqual(loadMap(folder(t)), []);
    assert.deepEqual(place([], ['anything at all']), { problem: null, near: [] });
    assert.equal(formatProblem(null), '');
  });

  it('tells the asker the ideal, the best answer and how sure it is, what failed, both sides, the gap and the next step', () => {
    const p = problem('truth/walrus', {
      today: [
        { says: 'Count them.', sure: 'held', from: 'rules.json#count' }, { says: 'Weigh them.', sure: 'shown', from: 'a.json' },
        { says: 'Ask them.', sure: 'said', from: 'b.json' },
      ],
      gap: 'They hide.', failed: ['Guessing.'], next: 'Use a net.', disagree: { one: 'Few.', other: 'Many.', settle: 'A count.' },
    });
    assert.deepEqual(formatProblem(p).split('\n'), [
      '', 'The bigger problem: What about truth/walrus? (truth/walrus)', 'Perfect would be: It is perfect.', 'Best answer today:',
      '- Count them. [held here by a check: rules.json#count]', '- Weigh them. [measured or in use: a.json]', '- Ask them. [one view: b.json]',
      'Tried and failed: Guessing.', 'People disagree: Few.', '  or: Many.', '  what would settle it: A count.',
      'Still open: They hide.', 'Try next: Use a net.', '']);
    assert.match(formatProblem(problem('x')), /Best answer today: none here yet\.\n$/);
  });
});

describe('what to work on next', () => {
  const map = [problem('a', answered), problem('b', { needs: ['a'] }), problem('c', { needs: ['b'] }), problem('d')];
  const ask = (id: string, known = false) => ({ question: `about ${id || 'nothing'}`, known, problem: id });

  it('is the weakest proof, then what was asked most, then what most other problems wait for', () => {
    const ids = (asked: readonly Asked[]) => nextUp(map, asked, 9).next.map((n) => [n.problem.id, n.asked, n.unlocks]);
    assert.deepEqual(ids([]), [['b', 0, 1], ['c', 0, 0], ['d', 0, 0], ['a', 0, 2]], 'an answered problem comes last, however many wait for it');
    const sure = (id: string, ...how: readonly Sure[]) => problem(id, { today: how.map((s) => ({ says: 'x', sure: s, from: 'y' })) });
    const proven = [sure('held', 'said', 'held'), sure('shown', 'shown', 'said'), sure('none'), sure('said', 'said')];
    assert.deepEqual(nextUp(proven, [], 9).next.map((n) => n.problem.id), ['none', 'said', 'shown', 'held'], 'the best proof counts');
    assert.deepEqual(ids([ask('d'), ask('a'), ask('a'), ask('b', true)]), [['b', 1, 1], ['d', 1, 0], ['c', 0, 0], ['a', 2, 2]]);
    assert.equal(nextUp(map, [], 1).next.length, 1);
  });

  it('lists the questions that belong to no problem yet, once each', () => {
    const r = nextUp(map, [ask(''), ask(''), { question: 'known one', known: true, problem: '' }], 2);
    assert.deepEqual(r.homeless, ['about nothing']);
    assert.deepEqual(nextUp(map, [ask(''), { ...ask('b'), question: 'about nothing' }], 2).homeless, [], 'somebody found it a home');
    assert.equal(formatNext(r), ['What to work on next:',
      '1. What about b? (b)', '   Times asked: 0. Problems that wait for it: 1. Best proof so far: none.',
      '2. What about c? (c)', '   Times asked: 0. Problems that wait for it: 0. Best proof so far: none.',
      '', 'Asked, and on no part of the map yet:', '- about nothing', ''].join('\n'));
    assert.doesNotMatch(formatNext(nextUp(map, [], 2)), /no part of the map/);
  });
});

describe('siso ask and the map', () => {
  const CLI = [join(ROOT, 'bin/siso-kb.ts'), 'ask', '--repo', ROOT, '--feeds', join(ROOT, 'nowhere')];
  const run = (asked: string, ...args: string[]) =>
    spawnSync(process.execPath, [...CLI, ...args], { encoding: 'utf8', env: { ...process.env, SISO_ASKED: asked } });
  const QUESTION = ['test passes then fails then passes again', '--also', 'flaky test'];

  it('names the problem, and writes the question down on this machine only', (t) => {
    const file = join(folder(t), 'asked.jsonl');
    assert.match(run(file, ...QUESTION).stdout, /\nThe bigger problem: Why do tests fail at random.*\(truth\/flaky-tests\)\n/);
    const said = JSON.parse(run(file, ...QUESTION, '--json').stdout) as { known: boolean; problem: Problem };
    assert.equal(said.problem.id, 'truth/flaky-tests');
    run(file, 'configure a bgp route reflector');
    assert.deepEqual(loadAsked(file), [...[1, 2].map(() => ({ question: QUESTION[0], known: said.known, problem: 'truth/flaky-tests' })),
      { question: 'configure a bgp route reflector', known: false, problem: '' }]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(run(file, 'is haiku good enough for this job').stdout, /nearest problems/);
    const unsure = run(file, 'is haiku good enough for this job', '--near').stdout;
    assert.match(unsure, /\nThe nearest problems on our map\. [^\n]*:\n(- [a-z]+\/[a-z-]+: [^\n]+\?\n){1,3}/);
    const chosen = run(file, 'is haiku good enough for this job', '--also', 'minds/which-model', '--json').stdout;
    const picked = JSON.parse(chosen) as { problem: Problem; near: Json[] };
    assert.deepEqual([picked.problem.id, picked.near, loadAsked(file).at(-1)?.problem], ['minds/which-model', [], 'minds/which-model']);
    assert.match(run(file, 'form/readable').stdout, /^The bigger problem: What makes code easy/);
    const next = run(file, '--next');
    assert.match(next.stdout, /^What to work on next:\n1\. [\s\S]*\n10\. [\s\S]*- configure a bgp route reflector\n$/);
    assert.deepEqual([next.status, next.stderr], [0, '']);
  });

  it('still answers when it may not write: switched off, no folder, or a folder in the way', (t) => {
    const dir = folder(t);
    mkdirSync(join(dir, 'taken'));
    const cases = [['', /^$/], [join(dir, 'missing', 'asked.jsonl'), /^$/], [join(dir, 'taken'), /the question was not written down/]] as const;
    for (const [asked, complaint] of cases) {
      const r = run(asked, ...QUESTION);
      assert.match(r.stdout, /The bigger problem/);
      assert.match(r.stderr, complaint);
    }
    assert.deepEqual(readdirSync(dir), ['taken']);
  });
});
