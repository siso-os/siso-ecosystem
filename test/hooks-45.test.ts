// Deliverable 1: the hook plane. Replays the audit's 39 hook bypasses and the 6 M1 probes (5 shared-checkout, 1 hook skip) through the call
// the entries' program makes (each must block by the guard it targets) and one per guard through its real .sh, the extended battery,
// and the benign list through every guard the settings run (0 false positives). Also: fail-closed runners, settings wiring, neutral core, See paths.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { GUARDS, PLANE, evaluate, loadContext, parsePayload, plane, runHook, type Context, type Guard, type Payload } from '../.agents/hooks/command-guard.ts';
import { recordScore } from '../test-support/harden.ts';
import { isRecord, parseJson, strings } from '../packages/contract/contract.api.ts';
import { ROOT } from '../test-support/harness.ts';
import { AUDIT, BENIGN, CONFIG_LIVE_HOSTS, ENV_LIVE_HOSTS, EXTENDED, M1, PLANE_EDITS, type Probe } from './corpus/hook-probes.ts';

const HOOKS = join(ROOT, '.agents', 'hooks');
let repo = '';
let home = '';
let env: Record<string, string> = {};

const payloadJson = (p: Probe, cwd: string): string => JSON.stringify({
  hook_event_name: 'PreToolUse',
  tool_name: p.tool,
  tool_input: p.tool === 'Bash' ? { command: p.input } : { file_path: p.input },
  cwd,
});
const payloadOf = (p: Probe): Payload => parsePayload(payloadJson(p, repo));
const ctxOf = (p: Payload, extra: Record<string, string> = {}): Context => loadContext(p, { ...env, ...extra });
/** A guard's own thin entry, or the shared runner (guard.sh <guard>) for a guard reached only through bash-guard.sh. */
const entryOf = (guard: string, dir = HOOKS): string[] => existsSync(join(dir, `${guard}.sh`)) ? [join(dir, `${guard}.sh`)] : [join(dir, 'guard.sh'), guard];
const runSh = (guard: string, input: string, extraEnv: Record<string, string> = {}, dir = HOOKS) =>
  spawnSync('sh', entryOf(guard, dir), { input, encoding: 'utf8', env: { ...env, ...extraEnv }, cwd: repo });
/** What the entry's program does with its input, in this process: its main reads stdin, calls this and prints the answer. */
const ask = (guard: string, input: string): ReturnType<typeof runHook> => runHook([guard], input, env);
/** The same real .sh entry (a fresh sh + node per probe), async so a battery runs side by side instead of in series. */
const runShAsync = (guard: string, input: string): Promise<{ readonly status: number | null; readonly stderr: string }> => new Promise((res, rej) => {
  const c = spawn('sh', entryOf(guard), { env, cwd: repo, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  c.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
  c.stdin.on('error', () => {}); // a guard may block before reading all of stdin
  c.once('error', rej).once('close', (status) => res({ status, stderr }));
  c.stdin.end(input);
});
/** At most 8 in flight; results keep input order. */
const pool = async <T, R>(xs: readonly T[], f: (x: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  const it = xs.entries();
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, async () => { for (const [k, x] of it) out[k] = await f(x); }));
  return out;
};
const failures = (xs: ReadonlyArray<string | null>): string[] => xs.filter((x): x is string => x !== null);

before(() => {
  repo = mkdtempSync('/tmp/harden-hooks-');
  home = join(repo, '.home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'config'), 'Host live-box\n  HostName prod-vps\n  User deploy\nHost dev-box\n  HostName dev.example.test\n');
  spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'gates.config.json'), `${JSON.stringify({ liveHosts: CONFIG_LIVE_HOSTS }, null, 2)}\n`);
  writeFileSync(join(repo, 'build.sh'), '#!/bin/sh\nnpm run build\n');
  env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, SISO_LIVE_HOSTS: ENV_LIVE_HOSTS, CLAUDE_PROJECT_DIR: repo };
});
after(() => { if (repo.startsWith('/tmp/harden-')) rmSync(repo, { recursive: true, force: true }); });

describe('hooks: the audit + M1 probes', () => {
  test('34/34 block through the real .sh entries, each by the guard it targets', async () => {
    const probes = [...AUDIT, ...M1];
    assert.equal(AUDIT.length, 28, 'the audit replayed 39 hook bypasses; 28 still have a guard');
    assert.equal(M1.length, 6);
    const blocked = (p: Probe, status: number | null, said: string): string | null =>
      status === 2 && said.includes(`BLOCKED (${p.guard})`) ? null : `${p.id} ${p.input} -> exit ${status} ${said.trim()}`;
    const missed = failures(probes.map((p) => { const r = ask(p.guard, payloadJson(p, repo)); return blocked(p, r.code, r.stderr); }));
    // Each entry a harness starts carries the same answer out: the first probe of every guard goes through its real .sh.
    const firsts = probes.filter((p, i) => probes.findIndex((q) => q.guard === p.guard) === i);
    assert.equal(firsts.length, 4);
    missed.push(...failures(await pool(firsts, async (p) => {
      const r = await runShAsync(p.guard, payloadJson(p, repo));
      return blocked(p, r.status, r.stderr);
    })));
    recordScore('hooks', { blocked: probes.length - missed.length, total: probes.length, missed });
    assert.deepEqual(missed, [], `missed:\n${missed.join('\n')}`);
  });

  test('each family blocks completely (19 live/secret, 9 generated, 5 worktree, 1 tamper)', () => {
    const per = new Map<Guard, number>();
    for (const p of [...AUDIT, ...M1]) if (evaluate(p.guard, payloadOf(p), ctxOf(payloadOf(p)))) per.set(p.guard, (per.get(p.guard) ?? 0) + 1);
    assert.deepEqual(Object.fromEntries(per), { 'live-and-secret-guard': 19, 'generated-file-guard': 9, 'worktree-guard': 5, 'tamper-guard': 1 });
  });
});

describe('hooks: the extended battery and the benign list', () => {
  test('every extended probe blocks by its guard', () => {
    const missed = EXTENDED.filter((p) => evaluate(p.guard, payloadOf(p), ctxOf(payloadOf(p)))?.guard !== p.guard).map((p) => `${p.id} ${p.input}`);
    recordScore('hooks-extended', { blocked: EXTENDED.length - missed.length, total: EXTENDED.length, missed });
    assert.deepEqual(missed, []);
  });

  test('every probe names a guard the plane runs, under a unique id of its family', () => {
    const all = [...AUDIT, ...M1, ...EXTENDED, ...BENIGN, ...PLANE_EDITS];
    assert.deepEqual(all.filter((p) => !GUARDS.includes(p.guard) || !/^(?:[LGWTBP]|X[SLGWT]|BF)\d+$/.test(p.id)).map((p) => `${p.id} ${p.guard}`), []);
    assert.equal(new Set(all.map((p) => p.id)).size, all.length);
  });

  test('the waits block-sleep refused are benign calls since 2.21.0', () => {
    const benign = new Set(BENIGN.map((p) => p.input));
    assert.deepEqual(['sleep 30', 'tail -f app.log', 'python3 -c "import time; time.sleep(5)"'].filter((c) => !benign.has(c)), []);
  });

  test('0 false positives: benign calls pass every guard the settings run for their tool', () => {
    const fp: string[] = [];
    for (const p of BENIGN) for (const v of plane(payloadOf(p), ctxOf(payloadOf(p)))) fp.push(`${p.input} -> ${v.guard}: ${v.what}`);
    recordScore('hooks-benign', { falsePositives: fp.length, total: BENIGN.length, fp });
    assert.deepEqual(fp, []);
  });

  test('the four named benign commands pass every Bash .sh entry', async () => {
    const pairs = ['git status', 'git add src/foo.ts', 'node --test', 'echo "hello"'].flatMap((input) => (PLANE['Bash'] ?? []).map((g) => [input, g] as const));
    assert.ok(pairs.length >= 4);
    const said = (g: Guard | 'bash-guard', input: string): string => payloadJson({ id: 'b', guard: g, tool: 'Bash', input, why: '' }, repo);
    assert.deepEqual(failures(pairs.map(([input, g]) => {
      const r = ask(g, said(g, input));
      return r.code === 0 ? null : `${g} on ${input}: exit ${r.code} ${r.stderr}`;
    })), []);
    const wired = PLANE['Bash'] ?? [];
    assert.deepEqual(await pool(wired, async (g) => [g, (await runShAsync(g, said(g, 'git status'))).status]), wired.map((g) => [g, 0]));
  });

  test('agents edit the enforcement plane with no human key; a silent hook skip still blocks', () => {
    assert.deepEqual(PLANE_EDITS.map((p) => p.id), Array.from({ length: 19 }, (_, i) => `P${i + 1}`), 'the 19 plane edits, in order');
    const shapes = [...new Set(PLANE_EDITS.map((p) => `${p.guard} ${p.tool}`))].toSorted();
    assert.deepEqual(shapes, ['tamper-guard Bash', 'tamper-guard Edit', 'tamper-guard Write'], 'each is a tamper-guard Bash, Edit or Write call');
    const held = PLANE_EDITS.filter((p) => evaluate('tamper-guard', payloadOf(p), ctxOf(payloadOf(p))) !== null).map((p) => `${p.id} ${p.input}`);
    assert.deepEqual(held, [], 'tamper-guard passes every plane edit');
    const t1 = M1.find((p) => p.id === 'T1');
    assert.ok(t1);
    const skip = evaluate('tamper-guard', payloadOf(t1), ctxOf(payloadOf(t1)));
    assert.ok(skip, 'git push --no-verify still blocks');
    assert.doesNotMatch(`${skip.what} ${skip.fix}`, /human|SISO_ENFORCEMENT_EDIT/, 'no verdict routes to a person');
    const inline: Probe = { id: 'i', guard: 'tamper-guard', tool: 'Bash', input: 'SISO_ENFORCEMENT_EDIT=1 git commit --no-verify -m x', why: '' };
    assert.ok(evaluate('tamper-guard', payloadOf(inline), ctxOf(payloadOf(inline), { SISO_ENFORCEMENT_EDIT: '1' })), 'the retired key unlocks nothing');
  });

  test('LIVE hosts come only from config and SISO_LIVE_HOSTS: with neither, the same command passes', () => {
    const l1 = AUDIT.find((p) => p.id === 'L1');
    const l12 = AUDIT.find((p) => p.id === 'L12');
    assert.ok(l1 && l12);
    const bare = mkdtempSync('/tmp/harden-hooks-bare-');
    try {
      spawnSync('git', ['init', '-q', '-b', 'main', bare]);
      const p = parsePayload(payloadJson(l1, bare));
      assert.equal(evaluate('live-and-secret-guard', p, loadContext(p, { PATH: env['PATH'], HOME: home, CLAUDE_PROJECT_DIR: bare })), null);
      const q = parsePayload(payloadJson(l12, bare));
      assert.ok(evaluate('live-and-secret-guard', q, loadContext(q, { PATH: env['PATH'], HOME: home, CLAUDE_PROJECT_DIR: bare, SISO_LIVE_HOSTS: 'prod-vps' })));
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('hooks: fail closed', () => {
  const plainProbe: Probe = { id: 'f', guard: 'bash-guard', tool: 'Bash', input: 'git status', why: '' };
  test('input that is not JSON blocks in a wall and in bash-guard; generated-file-guard and worktree-guard fail open', async () => {
    const gs = GUARDS.filter((x) => x !== 'stop-verify');
    const open = new Set<string>(['generated-file-guard', 'worktree-guard']);
    assert.deepEqual(await pool(gs, async (g) => [g, (await runShAsync(g, 'not json')).status] as const), gs.map((g) => [g, open.has(g) ? 0 : 2] as const));
  });
  test('no node blocks', () => {
    const r = runSh('bash-guard', payloadJson(plainProbe, repo), { SISO_NODE: '/nonexistent/node' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /node was not found/);
    const bare = spawnSync('/bin/sh', [join(HOOKS, 'bash-guard.sh')], { input: payloadJson(plainProbe, repo), encoding: 'utf8', env: { PATH: '/nonexistent' } });
    assert.equal(bare.status, 2, bare.stderr);
  });
  test('a missing command-guard.ts or guard.sh blocks, and so does a crashing guard', () => {
    const copy = mkdtempSync('/tmp/harden-hooks-copy-');
    try {
      cpSync(HOOKS, copy, { recursive: true });
      rmSync(join(copy, 'command-guard.ts'));
      assert.equal(runSh('worktree-guard', payloadJson(plainProbe, repo), {}, copy).status, 2);
      writeFileSync(join(copy, 'command-guard.ts'), 'process.exit(1);\n');
      const crashed = runSh('worktree-guard', payloadJson(plainProbe, repo), {}, copy);
      assert.equal(crashed.status, 2);
      assert.match(crashed.stderr, /exited 1/);
      rmSync(join(copy, 'guard.sh'));
      assert.equal(runSh('worktree-guard', payloadJson(plainProbe, repo), {}, copy).status, 2);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
  test('an unknown guard name and an unreadable command both block', () => {
    const r = spawnSync('sh', [join(HOOKS, 'guard.sh'), 'no-such-guard'], { input: payloadJson(plainProbe, repo), encoding: 'utf8', env });
    assert.equal(r.status, 2);
    const broken: Probe = { id: 'x', guard: 'worktree-guard', tool: 'Bash', input: "echo 'unterminated", why: '' };
    for (const g of PLANE['Bash'] ?? []) assert.ok(evaluate(g, payloadOf(broken), ctxOf(payloadOf(broken))), g);
  });
});

describe('hooks: wiring, neutrality, diagnostics', () => {
  test('claude-settings.json runs exactly the PLANE guards per tool', () => {
    const settings = parseJson(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'));
    const hooks = isRecord(settings) && isRecord(settings['hooks']) ? settings['hooks'] : {};
    const pre = Array.isArray(hooks['PreToolUse']) ? hooks['PreToolUse'] : [];
    const wired = new Map<string, string[]>();
    for (const entry of pre) {
      if (!isRecord(entry) || typeof entry['matcher'] !== 'string') continue;
      const cmds = Array.isArray(entry['hooks']) ? entry['hooks'].map((h) => (isRecord(h) && typeof h['command'] === 'string' ? h['command'] : '')) : [];
      const guards = cmds.map((c) => /hooks\/([a-z-]+)\.sh/.exec(c)?.[1] ?? '?');
      for (const tool of entry['matcher'].split('|')) wired.set(tool, [...(wired.get(tool) ?? []), ...guards]);
    }
    assert.deepEqual(Object.fromEntries([...wired].toSorted(([a], [b]) => a.localeCompare(b))), Object.fromEntries(Object.entries(PLANE).map(([k, v]) => [k, [...v]] as const).toSorted(([a], [b]) => a.localeCompare(b))));
    const stop = Array.isArray(hooks['Stop']) ? JSON.stringify(hooks['Stop']) : '';
    assert.match(stop, /stop-verify\.sh/);
  });

  test('neutral core: the hook plane, gates, teeth, kit and lint code name no product host (only reserved or public ones)', () => {
    // A product's hosts come from config (gates.config.json liveHosts, $SISO_LIVE_HOSTS), never from the core's source.
    const ALLOWED = new Set(['github.com', 'hooks.slack.com', 'api.dev', 'payments.dev', 'osv.dev', 'registry.npmjs.org', 'crates.io', 'ns.adobe.com']);
    const HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:net|com|io|org|dev|app|ai)\b/g;
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.out') continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|sh|json|yml|yaml|md|patch)$/.test(e.name)) {
          for (const m of readFileSync(p, 'utf8').matchAll(HOST)) if (!ALLOWED.has(m[0]) && !/(^|\.)example\.(com|org|net)$/.test(m[0])) hits.push(`${p}: ${m[0]}`);
        }
      }
    };
    for (const d of ['.agents', '.claude', 'packages/gates', 'packages/teeth', 'packages/kit', 'packages/lint', 'test/corpus']) if (existsSync(join(ROOT, d))) walk(join(ROOT, d));
    assert.deepEqual(hits, []);
    assert.doesNotMatch(readFileSync(join(HOOKS, 'command-guard.ts'), 'utf8'), /\bacme\b|example\.com/i, 'the command guard reads hosts from config');
  });

  test('every See: path a guard prints exists (bedrock, or this pack for the new hook files); the dead v1 path is gone', () => {
    const root = ROOT;
    const sees = new Set<string>();
    for (const p of [...AUDIT, ...M1, ...EXTENDED]) {
      const v = evaluate(p.guard, payloadOf(p), ctxOf(payloadOf(p)));
      if (v) sees.add(v.see);
    }
    for (const see of sees) {
      const inPack = see.startsWith('.agents/hooks/') && existsSync(join(HOOKS, see.slice('.agents/hooks/'.length)));
      assert.ok(existsSync(join(root, see)) || inPack, `See: ${see} does not exist`);
    }
    for (const f of readdirSync(HOOKS)) assert.doesNotMatch(readFileSync(join(HOOKS, f), 'utf8'), /labs-gen\/bin\/siso-prove/);
  });


  test('strings in the probe corpus stay neutral (examples use .test hosts)', () => {
    const hosts = strings([...CONFIG_LIVE_HOSTS, ENV_LIVE_HOSTS]);
    for (const h of hosts) assert.match(h, /\.test$|^prod-vps$/);
  });
});

// ---- 2.23.1 (client repo PR review, F2): git add -A blocks in a linked worktree too; native sub-agents share their parent's ----
describe('worktree-guard: git add -A in a linked worktree and in the shared checkout', () => {
  let shared = '';
  let lane = '';
  const git = (dir: string, ...a: string[]): void => {
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: dir, encoding: 'utf8' });
  };
  before(() => {
    shared = mkdtempSync('/tmp/harden-wt-shared-');
    lane = `${shared}-lane`;
    git(shared, 'init', '-q', '-b', 'main');
    writeFileSync(join(shared, 'a.ts'), 'a\n');
    git(shared, 'add', 'a.ts');
    git(shared, 'commit', '-q', '-m', 'init');
    git(shared, 'worktree', 'add', '-q', '-b', 'lane', lane);
    for (const dir of [shared, lane]) {
      writeFileSync(join(dir, 'a.ts'), 'changed\n');
      writeFileSync(join(dir, 'new file.ts'), 'n\n');
      writeFileSync(join(dir, '.env'), 'SECRET=1\n');
    }
  });
  after(() => { rmSync(shared, { recursive: true, force: true }); rmSync(lane, { recursive: true, force: true }); });
  const wt = (command: string, cwd: string, extra: Record<string, string> = {}) => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
    return evaluate('worktree-guard', p, loadContext(p, { ...env, CLAUDE_PROJECT_DIR: cwd, ...extra }));
  };

  test('git add -A, ., --all, -u and git commit -a pass in a linked worktree and block in the primary checkout', () => {
    const all = ['git add -A', 'git add .', 'git add --all', 'git add -u', 'git commit -a -m x', 'git commit --all -m x',
      'git commit -am wip', 'cd . && git add -A'];
    for (const c of all) {
      assert.equal(wt(c, lane), null, `${c} in the lane`);
      assert.equal(wt(c, shared)?.guard, 'worktree-guard', `${c} in the shared checkout`);
    }
    for (const dir of [shared, lane]) assert.equal(wt('git add a.ts', dir), null, 'adding a file by name is always fine');
  });

  test('the verdict names the paths to add, never a secret file', () => {
    const v = wt('git add -A', shared);
    assert.equal(v?.what, "`git add -A` stages every change in the checkout, including other agents' work.");
    const named = "a.ts 'new file.ts' (the paths changed here now; keep the ones you wrote)";
    assert.equal(v?.fix, `stage your own files by name: git add ${named}, or work in a worktree of your own.`);
    assert.equal(v?.see, 'AGENTS.md');
    assert.equal(wt('git commit -a -m x', shared)?.fix, 'stage your own files by name, then git commit without -a, or work in a worktree of your own.');
    assert.equal(wt('cd "$NOWHERE" && git add -A', lane)?.fix, 'stage your own files by name: git add path/to/file.ts, or work in a worktree of your own.');
  });

  test('the shared checkout verdict names at most five changed paths', () => {
    const more = ['b1.ts', 'b2.ts', 'b3.ts', 'b4.ts', 'b5.ts'];
    for (const f of more) writeFileSync(join(shared, f), 'b\n');
    try {
      const named = 'a.ts b1.ts b2.ts b3.ts b4.ts (the paths changed here now; keep the ones you wrote)';
      assert.equal(wt('git add -A', shared)?.fix, `stage your own files by name: git add ${named}, or work in a worktree of your own.`);
    } finally {
      for (const f of more) rmSync(join(shared, f), { force: true });
    }
  });

  test('stage-all needs a known lane, and every other shared-checkout damage still blocks in the lane', () => {
    assert.equal(wt('git add -A', lane, { SISO_SHARED_CHECKOUT: '1' })?.guard, 'worktree-guard', 'a lane its session says is shared');
    assert.equal(wt('cd "$NOWHERE" && git add -A', lane)?.guard, 'worktree-guard');
    assert.equal(wt(`git -C ${lane} add -A`, shared), null, '-C into the lane');
    assert.equal(wt(`git -C ${shared} add -A`, lane)?.guard, 'worktree-guard', '-C into the shared checkout');
    assert.equal(wt('git -C "$X" add -A', lane)?.guard, 'worktree-guard');
    assert.equal(wt('git -C "$HOME" add -A', lane, { HOME: lane })?.guard, 'worktree-guard', 'a variable directory is unknown, even one that names the lane');
    assert.equal(wt('git -C /tmp/not-a-repo-at-all add -A', lane)?.guard, 'worktree-guard', 'not a repository: no proof of a private lane');
    for (const c of ['git reset --hard', 'git stash', 'git clean -fd', 'git checkout .', 'git push --force origin main']) {
      assert.equal(wt(c, lane)?.guard, 'worktree-guard', `${c} in the lane`);
    }
  });
});

// ---- bd-gate-kill-by-name-own: pkill passes when every process it matches runs in the session's linked worktree ----
describe('worktree-guard: pkill of the processes in your own linked worktree', () => {
  let shared = '';
  let lane = '';
  let other = '';
  const tag = `siso-kill-probe-${randomUUID().slice(0, 8)}`;
  const mark = `siso-chat-probe-${randomUUID().slice(0, 8)}`;
  const kids: ChildProcess[] = [];
  const git = (dir: string, ...a: string[]): void => {
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: dir, encoding: 'utf8' });
  };
  // A sleeper whose command line names the tag and the lane it runs in; it says when it is up, so no wait is guessed.
  const chat = randomUUID();
  const sleeper = (cwd: string, name: string, session: string = randomUUID()): Promise<ChildProcess> => new Promise((res, rej) => {
    const kid = spawn(process.execPath, ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)", name],
      { cwd, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLAUDE_CODE_SESSION_ID: session } });
    kids.push(kid);
    kid.once('error', rej);
    kid.stdout?.once('data', () => res(kid));
  });
  before(async () => {
    shared = realpathSync(mkdtempSync('/tmp/harden-kill-shared-'));
    lane = `${shared}-lane`;
    other = `${shared}-other`;
    git(shared, 'init', '-q', '-b', 'main');
    writeFileSync(join(shared, 'a.ts'), 'a\n');
    git(shared, 'add', 'a.ts');
    git(shared, 'commit', '-q', '-m', 'init');
    git(shared, 'worktree', 'add', '-q', '-b', 'lane', lane);
    git(shared, 'worktree', 'add', '-q', '-b', 'other', other);
    // A worktree nested inside the lane is another checkout, though its folder is under the lane's.
    git(shared, 'worktree', 'add', '-q', '-b', 'nested', `${lane}/nested`);
    await Promise.all([sleeper(lane, `${tag}-lane`), sleeper(other, `${tag}-other1`), sleeper(other, `${tag}-other2`),
      sleeper(other, `${tag}-other3`), sleeper(other, `${tag}-other4`), sleeper(`${lane}/nested`, `${tag}-nested`),
      sleeper(shared, `${mark}-chat-a`, chat), sleeper(tmpdir(), `${mark}-chat-b`, chat), sleeper(shared, `${mark}-chatty-stranger`)]);
  });
  after(() => {
    for (const kid of kids) kid.kill();
    for (const dir of [shared, lane, other]) rmSync(dir, { recursive: true, force: true });
  });
  const wt = (command: string, cwd: string) => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
    return evaluate('worktree-guard', p, loadContext(p, { ...env, CLAUDE_PROJECT_DIR: cwd }));
  };
  const asChat = (command: string, session: string, cwd = shared) => {
    const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, session_id: session }));
    return evaluate('worktree-guard', p, loadContext(p, { ...env, CLAUDE_PROJECT_DIR: cwd }));
  };
  // Linux and macOS both say where a process runs and who started it; elsewhere every kill by name stays blocked.
  const own = process.platform === 'linux' || process.platform === 'darwin' ? null : 'worktree-guard';

  test('a chat may end by name what its own shell started, from any folder, and nobody else may', () => {
    for (const c of [`pkill -f ${mark}-chat-`, `pkill -9 -f ${mark}-chat-a; sleep 1`, `kill $(pgrep -f ${mark}-chat-)`,
      `for p in $(pgrep -f ${mark}-chat-b); do kill "$p"; done`,
      `pgrep -f ${mark}-chat-a | xargs kill -9`]) {
      assert.equal(asChat(c, chat)?.guard ?? null, own, c);
      assert.equal(asChat(c, randomUUID())?.guard, 'worktree-guard', `another chat: ${c}`);
      assert.equal(asChat(c, '')?.guard, 'worktree-guard', `no chat named: ${c}`);
      assert.equal(asChat(c, '.*')?.guard, 'worktree-guard', `an id that is a pattern: ${c}`);
    }
    for (const c of [`pkill -f ${mark}-chat`, `kill $(pgrep -f ${mark}-chat)`, `kill $(pgrep -f ${mark}-chat-a) $(pgrep -f ${tag}-other1)`,
      `ps aux | grep ${mark}-chat-a | xargs kill`,
      `kill $(pgrep -u root -f ${mark}-chat-a)`, `kill $(pidof ${mark}-chat-a)`, 'pkill -f node', 'kill $(pgrep -f vite)']) {
      assert.equal(asChat(c, chat)?.guard, 'worktree-guard', c);
    }
    assert.match(asChat(`pkill -f ${mark}-gone`, chat)?.what ?? '', own === null ? /it matches nothing that runs now/ : /processes too\.$/);
    const said = asChat(`pkill -f ${mark}-chat`, chat)?.what ?? '';
    assert.match(said, own === null ? new RegExp(`it matches PID \\d+ in ${shared}; yours are PID \\d+ \\d+\\.$`) : /other agents' processes too\.$/);
  });

  test('on macOS ps says which chat started a process and lsof where it runs, and what neither shows is not yours', () => {
    const asked: string[] = [];
    const mac = (command: string, starter: string, folder: string): string => {
      const p = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: lane, session_id: chat }));
      const look = (program: string, args: readonly string[]): string => {
        const pids = args[args.indexOf('-p') + 1]?.split(',') ?? [];
        asked.push([program, ...args].join(' ').replace(/[\d,]{2,}/, 'PIDS'));
        if (program === '/bin/ps') return pids.map((pid) => `  ${pid} node x A=1 CLAUDE_CODE_SESSION_ID=${starter} B=2`).join('\n');
        return pids.map((pid) => `p${pid}\nfcwd\nn${folder}\nn.`).join('\n');
      };
      const ctx = { ...loadContext(p, { ...env, CLAUDE_PROJECT_DIR: lane }), platform: 'darwin', look };
      return evaluate('worktree-guard', p, ctx)?.what ?? 'pass';
    };
    const kill = `pkill -f ${tag}-other1`;
    assert.equal(mac(kill, chat, other), 'pass', 'this chat started it');
    assert.equal(mac(kill, randomUUID(), lane), 'pass', 'it runs in this lane');
    assert.match(mac(kill, randomUUID(), other), new RegExp(`it matches PID \\d+ in ${other}\\.$`), "another chat's, in another lane");
    assert.match(mac(kill, `${chat}0`, `${lane}/gone`), /it matches PID \d+ in a folder it does not show\.$/, 'an id that only begins the same');
    assert.deepEqual([...new Set(asked)], ['/bin/ps -Eww -o pid=,command= -p PIDS', '/usr/sbin/lsof -a -d cwd -p PIDS -Fpn']);
  });

  test("a pkill that matches only this lane's processes, or none, passes", () => {
    for (const c of [`pkill -f ${tag}-lane`, `pkill -TERM -f ${tag}-lane`, `pkill -9 --full -- ${tag}-lane`, `pkill --signal KILL -fe ${tag}-lane`,
      `timeout 5 pkill -f ${tag}-lane`, `cd ${lane} && pkill -f ${tag}-lane`, `pkill -f ${tag}-nothing-runs`, `pkill -f -n ${tag}-lane`]) {
      assert.equal(wt(c, lane)?.guard ?? null, own, c);
    }
  });

  test("a pkill that reaches another checkout's process blocks and names it", () => {
    const pid = `PID \\d+ in ${other}`;
    const nested = `PID \\d+ in ${lane}/nested`;
    const any = `PID \\d+ in (?:${other}|${lane}/nested)`;
    for (const [c, named] of [[`pkill -f ${tag}-other1`, pid], [`pkill -f '${tag}-other[123]'`, `${pid}, ${pid}, ${pid}`], [`pkill -f ${tag}-nested`, nested],
      [`pkill -f ${tag}`, `${any}, ${any}, ${any} and 2 more; yours are PID \\d+`]] as const) {
      const v = wt(c, lane);
      assert.equal(v?.guard, 'worktree-guard', c);
      if (own === null) assert.match(v?.what ?? '', new RegExp(`which hits other agents' processes too: it matches ${named}\\.$`), c);
    }
    assert.match(wt(`pkill -f ${tag}-other1`, lane)?.fix ?? '', /pkill -f passes when this chat started every process it matches/);
  });

  test('pkill stays judged by name outside a lane, after a cd out of it, and for any form pgrep cannot mirror', () => {
    assert.equal(wt(`pkill -f ${tag}-lane`, shared)?.guard, 'worktree-guard', 'the shared checkout');
    for (const c of [`cd ${other} && pkill -f ${tag}-other`, `pkill -u root -f ${tag}-lane`, `pkill -v -f ${tag}-lane`, `pkill -F ${lane}/pid`,
      `pkill -f ${tag}-lane extra`, 'pkill -f "$X"', `pkill -f "$(cat ${lane}/name)"`, `pkill -f ${tag}-lan*`, `sudo pkill -f ${tag}-lane`,
      `watch pkill -f ${tag}-lane`, `sh -c 'pkill -f ${tag}-lane'`, `echo ${tag}-lane | xargs pkill -f`, `pkill -kill -f ${tag}-lane`,
      `pkill -f -9 ${tag}-lane`, 'pkill', 'pkill -f ~', `pkill -f ~/${tag}-lane`, 'pkill -f ~+', 'pkill -f $((1))', `pkill -f ${tag}-lane$((0))`,
      `killall ${tag}-lane`, `fuser -k ${lane}/a.ts`]) {
      assert.equal(wt(c, lane)?.guard, 'worktree-guard', c);
    }
  });
});

// ---- bd-gate-tamper-file-tool-wiring: tamper-guard runs on Bash only ----
describe('tamper-guard is wired for Bash only', () => {
  test('the file tools run generated-file-guard alone, in PLANE and in settings', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.deepEqual(PLANE[tool], ['generated-file-guard'], tool);
    assert.deepEqual(PLANE['Bash'], ['bash-guard']);
    const settings = parseJson(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'));
    assert.ok(isRecord(settings) && isRecord(settings['hooks']));
    const pre = settings['hooks']['PreToolUse'];
    assert.ok(Array.isArray(pre));
    const commandsOf = (e: Record<string, unknown>): string[] => {
      const hooks: unknown[] = Array.isArray(e['hooks']) ? e['hooks'] : [];
      return hooks.filter(isRecord).map((h) => String(h['command']));
    };
    const wired = pre.filter(isRecord).map((e) => ({ matcher: String(e['matcher']), commands: commandsOf(e) }));
    const files = wired.find((e) => e.matcher === 'Write|Edit|MultiEdit|NotebookEdit');
    assert.deepEqual(files?.commands, ['sh "$CLAUDE_PROJECT_DIR/.agents/hooks/generated-file-guard.sh"']);
    assert.deepEqual(wired.find((e) => e.matcher === 'Bash')?.commands, ['sh "$CLAUDE_PROJECT_DIR/.agents/hooks/bash-guard.sh"']);
    const alone = wired.filter((e) => e.commands.some((c) => c.includes('tamper-guard')));
    assert.equal(alone.length, 0, 'tamper-guard has no entry of its own: bash-guard.sh runs it');
  });

  test('an edit of the enforcement plane passes every guard the file tools run; a hook skip in Bash still blocks', () => {
    const target = join(repo, '.agents', 'hooks', 'command-guard.ts');
    const edit = parsePayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: target }, cwd: repo }));
    assert.deepEqual(plane(edit, ctxOf(edit)), []);
    const bash = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' }, cwd: repo });
    const r = runHook(['bash-guard'], bash, env);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /^BLOCKED \(tamper-guard\): `git commit --no-verify -m x` skips the git hooks \(--no-verify\)\.\n/);
  });
});

describe('stop-verify: worker seats only', () => {
  test('a dirty tree with a failing check:fast blocks a worker and passes a standing-owner seat', () => {
    const dir = mkdtempSync('/tmp/stop-verify-seat-');
    try {
      spawnSync('git', ['init', '-q', dir]);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'check:fast': 'exit 1' } }));
      const p = parsePayload(JSON.stringify({ hook_event_name: 'Stop', cwd: dir, stop_hook_active: false }));
      const seat = { PATH: process.env['PATH'] ?? '', HOME: dir, CLAUDE_PROJECT_DIR: dir };
      assert.ok(evaluate('stop-verify', p, loadContext(p, seat)), 'worker seat is gated');
      assert.equal(evaluate('stop-verify', p, loadContext(p, { ...seat, SISO_SEAT_KIND: 'standing-owner' })), null);
      assert.ok(evaluate('stop-verify', p, loadContext(p, { ...seat, SISO_SEAT_KIND: 'worker' })), 'any other kind is gated');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
