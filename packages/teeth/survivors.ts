// The five planted faults that survived bedrock's 627 tests (audit section 5.5), and one behavioural probe per fault.
// Each probe drives the real code of a bedrock checkout (a root directory) the way a user would and returns whether the
// behaviour holds. On a pristine checkout every probe passes; with the matching fault planted, its probe fails. The
// campaign in bin/siso-survivors.ts plants each fault in a scratch copy and proves exactly that, so a probe that stops
// killing its mutant turns red. Probes run in their own process (bin/siso-survivors.ts probe) so no module cache is
// shared between the pristine and the mutated code.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export interface Mutant { readonly id: string; readonly file: string; readonly from: string; readonly to: string; readonly fault: string }

/** The audit's survivors, as exact edits on the current tree. `from` must occur exactly once in the pristine file. */
export const MUTANTS: readonly Mutant[] = [
  { id: 'A1', file: 'packages/gates/tier.ts', fault: 'tier.ts gives T3 with one hard finding',
    from: "if (hard === 0 && soft === 0) return { tier: 'T3'", to: "if (hard <= 1 && soft === 0) return { tier: 'T3'" },
  { id: 'A2', file: 'packages/scan/extract.ts', fault: 'generic-secret entropy floor 3.5 to 4.6',
    from: 'entropy(value) < 3.5) continue;', to: 'entropy(value) < 4.6) continue;' },
  { id: 'A6', file: 'bin/siso-check.ts', fault: 'bin/siso-check.ts main returns 0 always',
    from: '  return ok ? 0 : 1;\n}', to: '  return 0;\n}' },
  { id: 'A14', file: 'packages/formal/release-trace-replay.ts', fault: 'trace replay skips the initial enabled-set comparison',
    from: "  const en0 = enabled(code, gate).toSorted()\n  if (!isDeepStrictEqual(en0, [...first.en].toSorted())) return { ok: false, steps: 0, kinds, mismatch: { index: 0, action: 'init', reason: `enabled events differ: spec [${first.en.join(',')}], code [${en0.join(',')}]` } }\n",
    to: '' },
  { id: 'A18', file: 'packages/gates/bin/siso-gates.ts', fault: 'siso-gates --fail-below never fails',
    from: 'return belowFloor || v2Hard.length > 0 ? 1 : r.exitCode;', to: 'return v2Hard.length > 0 ? 1 : r.exitCode;' },
];

export interface ProbeResult { readonly id: string; readonly ok: boolean; readonly detail: string }
type Probe = (root: string, work: string) => Promise<ProbeResult>;

const seeded = (seed: string, n: number): Buffer => {
  const parts: Buffer[] = [];
  for (let i = 0; parts.length * 32 < n; i++) parts.push(createHash('sha256').update(`${seed}:${i}`).digest());
  return Buffer.concat(parts).subarray(0, n);
};
/** Random-looking values made at run time, so no credential-shaped literal sits in this file. */
const alnum = (seed: string, n: number): string => seeded(seed, n * 3).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const hex = (seed: string, n: number): string => seeded(seed, n).toString('hex').slice(0, n);

function put(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}
function fixture(work: string, tag: string, files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(work, `${tag}-`));
  put(dir, { 'package.json': '{ "name": "probe", "private": true, "type": "module" }\n', ...files });
  return dir;
}
const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
  delete e['NODE_TEST_CONTEXT'];
  return e;
};
function node(args: readonly string[], cwd: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [...args], { cwd, env: env(), encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
async function load(root: string, rel: string): Promise<Record<string, unknown>> {
  const mod: unknown = await import(pathToFileURL(join(root, rel)).href);
  if (!isRecord(mod)) throw new TypeError(`${rel}: not a module namespace`);
  return mod;
}
function fn(mod: Record<string, unknown>, name: string): (...args: unknown[]) => unknown {
  const f = mod[name];
  if (typeof f !== 'function') throw new TypeError(`${name} is not exported`);
  return (...args: unknown[]): unknown => Reflect.apply(f, undefined, args);
}

/** The tier rule, written out from the docs: T3 only when nothing is wrong at all. */
function expectedTier(files: number, hard: number, soft: number): string {
  if (files === 0) return 'T0';
  if (hard === 0 && soft === 0) return 'T3';
  if (hard === 0 && soft <= 5) return 'T2';
  if (hard <= 3 && soft <= 20) return 'T1';
  return 'T0';
}

const tierProbe: Probe = async (root, work) => {
  const trustTier = fn(await load(root, 'packages/gates/tier.ts'), 'trustTier');
  const wrong: string[] = [];
  for (let hard = 0; hard <= 5; hard++) {
    for (let soft = 0; soft <= 22; soft++) {
      const got = trustTier({ files: 3, hard, soft });
      const tier = isRecord(got) ? got['tier'] : undefined;
      const want = expectedTier(3, hard, soft);
      if (tier !== want) wrong.push(`hard ${hard} soft ${soft}: ${String(tier)} (want ${want})`);
    }
  }
  // End to end: one hard finding must never print T3 or "every gate clean".
  const stripe = `${['sk', 'live', ''].join('_')}${alnum('a1-stripe', 24)}`; // assembled at run time: no secret-shaped literal here
  const dir = fixture(work, 'a1', { 'src/app/pay.ts': `export const stripeKey = '${stripe}';\n` });
  // --no-v2: the probe holds tier.ts to one finding; the v2 engine would report the same key a second time.
  const r = node([join(root, 'packages/gates/bin/siso-gates.ts'), '--repo', dir, '--today', '2026-12-09', '--no-v2'], dir);
  const label = /Trust Tier (T[0-3]): (\d+) hard/.exec(r.out);
  if (label?.[2] !== '1' || label[1] !== 'T1' || /every gate clean/.test(r.out)) wrong.push(`one hard finding printed "${label?.[0] ?? 'no tier line'}"`);
  return { id: 'A1', ok: wrong.length === 0, detail: wrong.length ? wrong.slice(0, 4).join('; ') : 'tier table holds for 138 (hard, soft) pairs; 1 hard prints T1' };
};

const entropyProbe: Probe = async (root, work) => {
  // A 24-character base64 value carries at most log2(24) = 4.58 bits per character, and hex at most 4: a floor above
  // either is blind to it. Both are real generic secrets the 3.5 floor must flag.
  const dir = fixture(work, 'a2', { 'src/app/keys.ts': `export const apiKey = '${alnum('a2-b64', 24)}';\nexport const token = '${hex('a2-hex', 40)}';\n` });
  const r = node([join(root, 'packages/gates/bin/siso-gates.ts'), '--repo', dir, '--only', 'secret-scan', '--today', '2026-12-09'], dir);
  const lines = [...r.out.matchAll(/src\/app\/keys\.ts:(\d+) \[secret\/generic-secret\]/g)].map((m) => m[1]);
  const ok = lines.includes('1') && lines.includes('2') && r.code === 1;
  return { id: 'A2', ok, detail: ok ? 'base64 and hex generic secrets both flagged' : `generic-secret flagged lines [${lines.join(', ')}], exit ${String(r.code)}` };
};

const exitProbe: Probe = async (root, work) => {
  const make = (code: number): string => fixture(work, `a6-${code}`, { 'bin/siso-stack.ts': `process.exit(${code});\n` });
  const red = node([join(root, 'bin/siso-check.ts'), '--repo', make(1), '--only', 'stack', '--no-cache'], work);
  const green = node([join(root, 'bin/siso-check.ts'), '--repo', make(0), '--only', 'stack', '--no-cache'], work);
  const ok = red.code === 1 && /FAIL run 1\/1/.test(red.out) && green.code === 0 && /PASS run 1\/1/.test(green.out);
  return { id: 'A6', ok, detail: ok ? 'a red step exits 1, a green one 0' : `red step: exit ${String(red.code)}; green step: exit ${String(green.code)}` };
};

const replayProbe: Probe = async (root) => {
  const deploy = await load(root, 'packages/deploy/index.ts');
  const formal = await load(root, 'packages/formal/release-trace-replay.ts');
  const replay = fn(formal, 'replay');
  const probeConfigs = fn(formal, 'probeConfigs');
  const enabledUnder = fn(formal, 'enabledUnder');
  const initial = fn(deploy, 'initial');
  const enabled = fn(deploy, 'enabled');
  const createGate = fn(deploy, 'createGate');
  const kinds = deploy['KINDS'];
  if (!Array.isArray(kinds)) throw new TypeError('KINDS is not exported');
  const st = parseJson(JSON.stringify(initial()));
  const en0 = enabled(initial(), createGate());
  const en = Array.isArray(en0) ? en0.filter((k): k is string => typeof k === 'string').toSorted() : [];
  const extra = kinds.find((k): k is string => typeof k === 'string' && !en.includes(k));
  if (extra === undefined || en.length === 0) return { id: 'A14', ok: false, detail: 'the initial state enables every event or none: the probe cannot build a wrong set' };
  // The counterfactual sets the spec carries (events enabled with the kill switch biting, and with it clear), taken
  // from the code itself so only `en` differs between the three traces.
  const s0 = initial();
  const target = isRecord(s0) ? s0['target'] : undefined;
  const configs = probeConfigs(target);
  const bites = (ks: unknown): boolean => isRecord(ks) && isRecord(target) && (ks['global'] === true || (Array.isArray(ks['backends']) && ks['backends'].includes(target['backend'])) || (Array.isArray(ks['brands']) && ks['brands'].includes(target['brand'])));
  const under = (want: boolean): unknown => (Array.isArray(configs) ? configs.find((ks) => bites(ks) === want) : undefined);
  const enKilled = enabledUnder(s0, under(true), createGate());
  const enClear = enabledUnder(s0, under(false), createGate());
  const trace = (set: readonly string[]): { states: unknown[] } => ({ states: [{ st, en: set, enKilled, enClear, lastAction: { kind: 'init', sha: 0 } }] });
  const outcome = (set: readonly string[]): boolean => { const r = replay(trace(set)); return isRecord(r) && r['ok'] === true; };
  const good = outcome(en);
  const tooMany = outcome([...en, extra].toSorted());
  const tooFew = outcome(en.slice(1));
  const ok = good && !tooMany && !tooFew;
  return { id: 'A14', ok, detail: ok ? 'a wrong initial enabled set is rejected (extra and missing), the right one accepted' : `right set accepted: ${good}; extra accepted: ${tooMany}; missing accepted: ${tooFew}` };
};

const floorProbe: Probe = async (root, work) => {
  // Warnings only: a file in no slice and a link that leaves the repo. T2, so a T3 floor must fail and a T2 floor pass.
  const dir = fixture(work, 'a18', { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# probe\n\nSee [the parent](../outside.md).\n' });
  const gates = join(root, 'packages/gates/bin/siso-gates.ts');
  const t3 = node([gates, '--repo', dir, '--fail-below', 'T3', '--today', '2026-12-09'], dir);
  const t2 = node([gates, '--repo', dir, '--fail-below', 'T2', '--today', '2026-12-09'], dir);
  const soft = /Trust Tier T2: 0 hard, [1-5] soft/.test(t3.out);
  const ok = soft && t3.code === 1 && t2.code === 0;
  return { id: 'A18', ok, detail: ok ? 'a warning-only tree fails a T3 floor and passes a T2 floor' : `warning-only tree: T2 label ${soft}; --fail-below T3 exit ${String(t3.code)}, T2 exit ${String(t2.code)}` };
};

export const PROBES: Readonly<Record<string, Probe>> = { A1: tierProbe, A2: entropyProbe, A6: exitProbe, A14: replayProbe, A18: floorProbe };

/** Runs the probes against one checkout; fixtures go to a scratch dir under `workRoot` that is removed afterwards. */
export async function runProbes(root: string, workRoot: string, only: readonly string[] = Object.keys(PROBES)): Promise<ProbeResult[]> {
  const work = mkdtempSync(join(workRoot, 'probes-'));
  try {
    const out: ProbeResult[] = [];
    for (const id of only) {
      const probe = PROBES[id];
      if (!probe) { out.push({ id, ok: false, detail: 'no such probe' }); continue; }
      try {
        out.push(await probe(root, work));
      } catch (error) {
        out.push({ id, ok: false, detail: `probe threw: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
