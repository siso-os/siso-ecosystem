// Deliverable 1: the hook plane. Replays the audit's 39 hook bypasses and the 6 M1 probes (5 shared-checkout, 1 hook skip) through the real .sh
// entries (45/45 must block, each by the guard it targets), the extended battery in-process, and the benign list through
// every guard the settings run (0 false positives). Also: fail-closed runners, settings wiring, neutral core, See paths.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { GUARDS, PLANE, evaluate, loadContext, parsePayload, plane, type Context, type Guard, type Payload } from '../.agents/hooks/command-guard.ts';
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
const runSh = (guard: string, input: string, extraEnv: Record<string, string> = {}, dir = HOOKS) =>
  spawnSync('sh', [join(dir, `${guard}.sh`)], { input, encoding: 'utf8', env: { ...env, ...extraEnv }, cwd: repo });
/** The same real .sh entry (a fresh sh + node per probe), async so a battery runs side by side instead of in series. */
const runShAsync = (guard: string, input: string): Promise<{ readonly status: number | null; readonly stderr: string }> => new Promise((res, rej) => {
  const c = spawn('sh', [join(HOOKS, `${guard}.sh`)], { env, cwd: repo, stdio: ['pipe', 'ignore', 'pipe'] });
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
  writeFileSync(join(repo, 'wait.sh'), '#!/bin/sh\necho waiting\nsleep 30\n');
  writeFileSync(join(repo, 'build.sh'), '#!/bin/sh\nnpm run build\n');
  env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, SISO_LIVE_HOSTS: ENV_LIVE_HOSTS, CLAUDE_PROJECT_DIR: repo };
});
after(() => { if (repo.startsWith('/tmp/harden-')) rmSync(repo, { recursive: true, force: true }); });

describe('hooks: the 45 audit + M1 probes', () => {
  test('45/45 block through the real .sh entries, each by the guard it targets', async () => {
    const probes = [...AUDIT, ...M1];
    assert.equal(AUDIT.length, 39, 'the audit replayed 39 hook bypasses');
    assert.equal(M1.length, 6);
    const missed = failures(await pool(probes, async (p) => {
      const r = await runShAsync(p.guard, payloadJson(p, repo));
      return r.status === 2 && r.stderr.includes(`BLOCKED (${p.guard})`) ? null : `${p.id} ${p.input} -> exit ${r.status} ${r.stderr.trim()}`;
    }));
    recordScore('hooks', { blocked: probes.length - missed.length, total: probes.length, missed });
    assert.deepEqual(missed, [], `missed:\n${missed.join('\n')}`);
  });

  test('each family blocks completely (11 sleep, 19 live/secret, 9 generated, 5 worktree, 1 tamper)', () => {
    const per = new Map<Guard, number>();
    for (const p of [...AUDIT, ...M1]) if (evaluate(p.guard, payloadOf(p), ctxOf(payloadOf(p)))) per.set(p.guard, (per.get(p.guard) ?? 0) + 1);
    assert.deepEqual(Object.fromEntries(per), { 'block-sleep': 11, 'live-and-secret-guard': 19, 'generated-file-guard': 9, 'worktree-guard': 5, 'tamper-guard': 1 });
  });
});

describe('hooks: the extended battery and the benign list', () => {
  test('every extended probe blocks by its guard', () => {
    const missed = EXTENDED.filter((p) => evaluate(p.guard, payloadOf(p), ctxOf(payloadOf(p))) === null).map((p) => `${p.id} ${p.input}`);
    recordScore('hooks-extended', { blocked: EXTENDED.length - missed.length, total: EXTENDED.length, missed });
    assert.deepEqual(missed, []);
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
    assert.deepEqual(failures(await pool(pairs, async ([input, g]) => {
      const r = await runShAsync(g, payloadJson({ id: 'b', guard: g, tool: 'Bash', input, why: '' }, repo));
      return r.status === 0 ? null : `${g} on ${input}: exit ${r.status} ${r.stderr}`;
    })), []);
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
  const sleepProbe: Probe = { id: 'f', guard: 'block-sleep', tool: 'Bash', input: 'git status', why: '' };
  test('input that is not JSON blocks', async () => {
    const gs = GUARDS.filter((x) => x !== 'stop-verify');
    assert.deepEqual(await pool(gs, async (g) => [g, (await runShAsync(g, 'not json')).status] as const), gs.map((g) => [g, 2] as const));
  });
  test('no node blocks', () => {
    const r = runSh('block-sleep', payloadJson(sleepProbe, repo), { SISO_NODE: '/nonexistent/node' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /node was not found/);
    const bare = spawnSync('/bin/sh', [join(HOOKS, 'block-sleep.sh')], { input: payloadJson(sleepProbe, repo), encoding: 'utf8', env: { PATH: '/nonexistent' } });
    assert.equal(bare.status, 2, bare.stderr);
  });
  test('a missing command-guard.ts or guard.sh blocks, and so does a crashing guard', () => {
    const copy = mkdtempSync('/tmp/harden-hooks-copy-');
    try {
      cpSync(HOOKS, copy, { recursive: true });
      rmSync(join(copy, 'command-guard.ts'));
      assert.equal(runSh('worktree-guard', payloadJson(sleepProbe, repo), {}, copy).status, 2);
      writeFileSync(join(copy, 'command-guard.ts'), 'process.exit(1);\n');
      const crashed = runSh('worktree-guard', payloadJson(sleepProbe, repo), {}, copy);
      assert.equal(crashed.status, 2);
      assert.match(crashed.stderr, /exited 1/);
      rmSync(join(copy, 'guard.sh'));
      assert.equal(runSh('worktree-guard', payloadJson(sleepProbe, repo), {}, copy).status, 2);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
  test('an unknown guard name and an unreadable command both block', () => {
    const r = spawnSync('sh', [join(HOOKS, 'guard.sh'), 'no-such-guard'], { input: payloadJson(sleepProbe, repo), encoding: 'utf8', env });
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
    const ALLOWED = new Set(['github.com', 'hooks.slack.com', 'api.dev', 'payments.dev', 'osv.dev', 'registry.npmjs.org']);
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
