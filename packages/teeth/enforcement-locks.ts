

// Locks on the enforcement plane itself (audit sections 5.2 and 5.4): the T3 floor and an unrelaxed oxlint step in the
// check runner, the hook wiring in .claude/settings.json, the hook entry points, CODEOWNERS over every plane path, and a
// `test` script that goes through strict-test-assert and filters nothing out. These are statements about content, not hashes, so re-hashing
// a lock file cannot satisfy them: weakening one means editing this file, which CODEOWNERS and the flywheel stamp cover.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ENFORCEMENT_PLANE, GUARDS, PLANE } from '../../.agents/hooks/index.ts';
import { isRecord, parseJson, readJsonOrNull, sha256 } from '../contract/contract.api.ts';
import { checkDaemonParity, type V2Finding as Finding } from '../gates/index.ts';
import { FEATURES_FILE, deriveFeatures, render } from './proof-features.ts';
import { checkCacheWriters, checkMachines, checkRequiredNames } from './required-names.ts';
import { checkToolList, TOOL_LIST } from './tool-list.ts';
import { checkWorkflowPins, WORKFLOW_PINS } from './workflow-pins.ts';
import { STRICT_RUNNER, TEST_FILTER, checkNeeds, checkLint, checkPlaneWorkflow, checkWorkflow, checkWorkflowScripts, readLintLock, type LintLock }
  from './workflow-and-lint-lock.ts';

const SEE = 'packages/teeth/enforcement-locks.ts';
const finding = (rule: string, file: string, line: number, message: string, fix: string): Finding =>
  ({ gate: 'enforcement-lock', rule, file, line, message, fix, see: SEE, severity: 'error', kind: 'safety' });

/**
 * Paths whose edit changes what the checks check. Each one that exists needs an owner in CODEOWNERS. One source: the
 * hooks' ENFORCEMENT_PLANE minus what git never tracks (.git/, .out/), so the flywheel stamp, the agent sandbox, the
 * CODEOWNERS lock and the kit's stamped CODEOWNERS (packages/kit/kit.ts) can never disagree (re-audit #3, E6: the kit
 * stamped eight owners, the lock demanded fifteen, and a stamped repo with a rules.json failed one or the other).
 */
export const PLANE_PATHS: readonly string[] = ENFORCEMENT_PLANE.filter((p) => !p.startsWith('.git/') && !p.startsWith('.out/'));
const CODEOWNERS_FILES = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
const FLOOR = 'T3';

const read = (repo: string, rel: string): string | null =>
  (statSync(join(repo, rel), { throwIfNoEntry: false })?.isFile() === true ? readFileSync(join(repo, rel), 'utf8') : null);
const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/** Every --fail-below in a file must be the T3 floor; `required` also demands at least one. */
function floorFindings(file: string, text: string, required: boolean): Finding[] {
  const out: Finding[] = [];
  let seen = 0;
  for (const m of text.matchAll(/--fail-below(?:=|['"]?\s*,\s*['"]|\s+['"]?)(T[0-3])\b/g)) {
    seen++;
    if (m[1] !== FLOOR) out.push(finding('locks/floor', file, lineAt(text, m.index), `the gates floor is ${m[1] ?? '?'}; it is locked at ${FLOOR} (audit 5.2: T3 to T0 passed every check).`, `set --fail-below back to ${FLOOR}.`));
  }
  if (required && seen === 0) out.push(finding('locks/floor', file, 1, 'the gates step has no --fail-below: any tier passes.', `run the gates with --fail-below ${FLOOR}.`));
  return out;
}

/** A CODEOWNERS pattern covers a plane path (gitignore-like: leading / anchors, trailing / is a directory). */
function covers(pattern: string, path: string): boolean {
  const p = pattern.replace(/^\//, '');
  if (p === '*' || p === '**') return true;
  if (p.endsWith('/')) return path === p || path.startsWith(p);
  if (p.includes('*')) {
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\uE000').replace(/\*/g, '[^/]*').replace(/\uE000/g, '.*')}(/.*)?$`);
    return re.test(path.replace(/\/$/, ''));
  }
  return path.replace(/\/$/, '') === p || (!pattern.startsWith('/') && path.split('/').at(-1) === p);
}

function codeownersFindings(repo: string, allowPlaceholder: boolean): Finding[] {
  const file = CODEOWNERS_FILES.find((f) => existsSync(join(repo, f)));
  const present = PLANE_PATHS.filter((p) => existsSync(join(repo, p.replace(/\/$/, ''))));
  if (file === undefined) {
    return present.length ? [finding('locks/codeowners', '.github/CODEOWNERS', 1, `no CODEOWNERS: ${present.length} enforcement path(s) can change with no owner's review.`, 'add .github/CODEOWNERS from packages/teeth/templates/CODEOWNERS.')] : [];
  }
  const rules = (read(repo, file) ?? '').split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean)
    .map((l) => l.split(/\s+/)).map(([pattern = '', ...owners]) => ({ pattern, owners: owners.filter((o) => /^@\S+$|^\S+@\S+\.\S+$/.test(o)) }));
  const out: Finding[] = [];
  for (const p of present) {
    // The last matching line wins, as on GitHub; it must name at least one owner.
    const last = rules.findLast((r) => covers(r.pattern, p));
    if (!last || last.owners.length === 0) {
      out.push(finding('locks/codeowners', file, 1, `${p} has no owner: an agent can weaken it without a review.`,
        `add a line: /${p} @<your-org>/enforcement-owners`));
    }
  }
  // The kit's stand-in owner names no real team: GitHub requests no review, so every plane path is unowned in practice.
  const lines = (read(repo, file) ?? '').split('\n');
  const owners = (l: string): string[] => { const hash = l.indexOf('#'); return (hash < 0 ? l : l.slice(0, hash)).trim().split(/\s+/).slice(1); };
  const at = lines.findIndex((l) => owners(l).some((o) => PLACEHOLDER_OWNER.test(o)));
  if (at >= 0 && !allowPlaceholder) {
    out.push(finding('locks/codeowners-placeholder', file, at + 1, `${file} names the placeholder owner ${PLACEHOLDER_SAMPLE}: no review is ever requested.`,
      'stamp the repo with a real team (siso-kit init --owners @<org>/<team>, or kit.lock params.owners) and re-sync.'));
  }
  return out;
}
/** The stand-in CODEOWNERS team siso-kit writes when no --owners is given. */
const PLACEHOLDER_OWNER = /^@your-org(?:\/|$)/i;
const PLACEHOLDER_SAMPLE = '@your-org/...';

interface HookEntry { readonly matcher: string; readonly commands: readonly string[] }
function hookEntries(settings: unknown, event: string): HookEntry[] {
  const hooks = isRecord(settings) && isRecord(settings['hooks']) ? settings['hooks'][event] : undefined;
  if (!Array.isArray(hooks)) return [];
  return hooks.filter(isRecord).map((h) => ({
    matcher: typeof h['matcher'] === 'string' ? h['matcher'] : '',
    commands: (Array.isArray(h['hooks']) ? h['hooks'] : []).filter(isRecord).map((x) => (typeof x['command'] === 'string' ? x['command'] : '')),
  }));
}
const matches = (matcher: string, tool: string): boolean => matcher === '' || matcher === '*' || matcher.split('|').map((s) => s.trim()).includes(tool);

/** Every guard wired for every tool it covers, a Stop hook, and each entry point present and sourcing guard.sh. */
function hookFindings(repo: string): Finding[] {
  const out: Finding[] = [];
  const settingsFile = '.claude/settings.json';
  const text = read(repo, settingsFile);
  if (text === null) return [finding('locks/hook-wiring', settingsFile, 1, 'no .claude/settings.json: no hook runs.', 'install hooks/claude-settings.json from the kit.')];
  let settings: unknown;
  try {
    settings = parseJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [finding('locks/hook-wiring', settingsFile, 1, 'settings.json is not JSON: Claude Code runs no hook.', 'restore it from the kit.')];
  }
  const pre = hookEntries(settings, 'PreToolUse');
  for (const [tool, guards] of Object.entries(PLANE)) {
    for (const g of guards) {
      if (!pre.some((e) => matches(e.matcher, tool) && e.commands.some((c) => c.includes(`/${g}.sh`)))) {
        out.push(finding('locks/hook-wiring', settingsFile, 1, `${g} does not run before ${tool}.`, `wire .agents/hooks/${g}.sh under a PreToolUse matcher that covers ${tool}.`));
      }
    }
  }
  if (!hookEntries(settings, 'Stop').some((e) => e.commands.some((c) => c.includes('/stop-verify.sh')))) {
    out.push(finding('locks/hook-wiring', settingsFile, 1, 'no Stop hook runs check:fast: a session can end on a red tree.', 'wire .agents/hooks/stop-verify.sh under Stop.'));
  }
  // The Stop hook passes in silence when package.json lacks the script it runs (check:fast, or the one settings.json names).
  const env = isRecord(settings) && isRecord(settings['env']) ? settings['env']['SISO_STOP_VERIFY_SCRIPT'] : undefined;
  const script = typeof env === 'string' && env !== '' ? env : 'check:fast';
  const pkg = readJsonOrNull(join(repo, 'package.json'));
  if (isRecord(pkg) && !(isRecord(pkg['scripts']) && typeof pkg['scripts'][script] === 'string')) {
    out.push(finding('locks/hook-wiring', 'package.json', 1,
      `the Stop hook runs \`npm run ${script}\` and package.json has no such script, so it checks nothing.`,
      `add a ${script} script: your lint, types and rules on the files that changed, in under 30 s.`));
  }
  for (const f of ['guard.sh', 'command-guard.ts', 'shell-normalize.ts']) {
    if (!existsSync(join(repo, '.agents/hooks', f))) out.push(finding('locks/hook-entry', `.agents/hooks/${f}`, 1, `.agents/hooks/${f} is missing.`, 'restore .agents/hooks from the kit (siso-kit sync).'));
  }
  // Every entry the settings wire (bash-guard for Bash, the file-tool guards, stop-verify) must exist; a guard reached only
  // through bash-guard (worktree-guard, tamper-guard) needs no entry of its own, but one that exists must stay thin.
  const wired = new Set<string>([...Object.values(PLANE).flat(), 'stop-verify']);
  for (const g of GUARDS) {
    const rel = `.agents/hooks/${g}.sh`;
    const body = read(repo, rel);
    if (body === null) { if (wired.has(g)) out.push(finding('locks/hook-entry', rel, 1, `${rel} is missing.`, 'restore it from the kit.')); }
    else if (!/^\s*\.\s+"\$d\/guard\.sh"/m.test(body) || !new RegExp(`^set -- ${g}$`, 'm').test(body)) out.push(finding('locks/hook-entry', rel, 1, `${rel} no longer hands its payload to guard.sh as ${g}.`, 'restore the thin entry from the kit.'));
  }
  return out;
}

function scriptFindings(repo: string): Finding[] {
  const pkg = readJsonOrNull(join(repo, 'package.json'));
  const scripts = isRecord(pkg) && isRecord(pkg['scripts']) ? pkg['scripts'] : {};
  const out: Finding[] = [];
  // scripts.test always; scripts['test:cold'] when present, since CI's tests jobs run it (TEST_CMD accepts both).
  for (const name of ['test', 'test:cold']) {
    const test = scripts[name];
    if (name !== 'test' && test === undefined) continue;
    if (typeof test !== 'string' || !STRICT_RUNNER.test(test)) out.push(finding('locks/test-script', 'package.json', 1, `\`npm run ${name}\` is not run through strict-test-assert or siso-test: a skipped, todo or zero-test run is green.`, `set scripts.${name} to node bin/siso-test.ts (or node <kit>/strict-test-assert.ts -- <node --test args>).`));
    if (typeof test === 'string' && TEST_FILTER.test(test)) out.push(finding('locks/test-filter', 'package.json', 1, `\`npm run ${name}\` leaves tests out (--test-skip-pattern, --test-name-pattern, --test-only, --test-shard, --leave-out or --changed): the gating run must run every test.`, `drop the filter from scripts.${name}; run a subset from a script CI does not gate on.`));
  }
  const verifyCmd = scripts['verify'];
  if (typeof verifyCmd !== 'string') out.push(finding('locks/verify-script', 'package.json', 1, 'no `verify` script.', 'add scripts.verify.'));
  else if (/--no-(?:test|typecheck)\b/.test(verifyCmd)) {
    const msg = '`npm run verify` skips typecheck or tests (--no-typecheck / --no-test): local verify must run every wall.';
    out.push(finding('locks/verify-filter', 'package.json', 1, msg, 'drop --no-typecheck and --no-test from scripts.verify.'));
  }
  for (const [name, cmd] of Object.entries(scripts)) if (typeof cmd === 'string') out.push(...floorFindings('package.json', cmd, false).map((f) => Object.assign({}, f, { message: `${name}: ${f.message}` })));
  return out;
}

/**
 * What each proved core promises: every `ensures`, `requires` and mark (`#[total]`: it ends and does not panic) in its main.rt and the
 * words they use (specs/Lib.antt), whitespace collapsed. The prover says a promise holds, never that it was made weaker or dropped, so
 * changing one means changing its pin here, in the same reviewed change: CODEOWNERS and the flywheel stamp cover this file. The proofs
 * need no pin: the prover refuses a hole and an axiom, also one that nothing uses.
 */
const PROMISE_PINS: Readonly<Record<string, string>> = {
  'agent-lease-core': '84c420329cdfef12',
  'approvals-core': '7a7f259a72c5f45a',
  'backoff-core': '1a5a99ac50acaea6',
  'cache-invalidation-core': '366035c48e5cbbd6',
  'egress-relay-core': '07ac2dae55e6d638',
  'external-write-core': '3e86842e01dd1935',
  'landing-core': 'a92e2dab4921ea40',
  'ledger-core': 'c12e435c97678b05',
  'money-core': '1982f20533e7cffd',
  'policy-rls-core': '83c66459f5397153',
  'release-core': 'aae8d9960be269c2',
  'release-crash-core': 'e7639af91ff9df76',
  'scar-ratchet-core': '17dc8b53892ef0f2',
  'secret-egress-core': '87f7dff873a684e7',
  'shard-core': '67fdbfdc2262c973',
};
const CORES = 'packages/formal';
const promises = (repo: string, core: string): string => {
  const said = (read(repo, `${CORES}/${core}/src/main.rt`) ?? '').split('\n')
    .filter((l) => /^\s*(?:#!?\[|(?:pub )?(?:fn|ensures|requires)\b)/.test(l));
  return sha256([...said, read(repo, `${CORES}/${core}/specs/Lib.antt`) ?? ''].join('\n').replace(/\s+/g, ' ')).slice(0, 16);
};
function promiseFindings(repo: string): Finding[] {
  if (!existsSync(join(repo, CORES))) return [];
  const here = readdirSync(join(repo, CORES)).filter((d) => d.endsWith('-core'));
  return [...new Set([...here, ...Object.keys(PROMISE_PINS)])].filter((c) => !here.includes(c) || promises(repo, c) !== PROMISE_PINS[c]).map((c) =>
    finding('formal/property-changed', `${CORES}/${c}/src/main.rt`, 1, `${c} does not promise what was last read: a weaker or a missing promise is proved just as well.`,
      `read your change: does each promise say at least as much as before? Then set '${c}': '${promises(repo, c)}' in PROMISE_PINS (${SEE}).`));
}

/** Every proved core has a row in the plan's step `cores`: one without is proved on the pull request that brings it and never again. */
function coreFindings(repo: string, wf: string, text: string): Finding[] {
  const dir = join(repo, 'packages/formal');
  const cores = (existsSync(dir) ? readdirSync(dir) : []).filter((d) => d.endsWith('-core'));
  const planned = (d: string): boolean => new RegExp(`\\n +${d.slice(0, -5)} [\\w-]+ packages/[\\w./-]+\\n`).test(text);
  return cores.filter((d) => !planned(d)).map((d) => finding('workflow/core-not-proved', wf, 1,
    `packages/formal/${d} has no row in step cores of job plan: a landing does not wait for its proof.`, 'add its row there: name, crate, twin.'));
}

/** Every workflow of the repo, by path. */
function workflows(repo: string): Map<string, string> {
  const dir = '.github/workflows';
  return new Map(readdirSync(join(repo, dir)).filter((f) => /\.ya?ml$/i.test(f)).map((f) => [`${dir}/${f}`, read(repo, `${dir}/${f}`) ?? '']));
}

/** proof.features.json is derived from feature-map.json and mutants.json: a hand edit (a planted mutant dropped, a
 *  verifier swapped) is drift, and drift is red. */
function proofFeatureFindings(repo: string): Finding[] {
  const have = read(repo, FEATURES_FILE);
  if (have === null || !existsSync(join(repo, 'feature-map.json')) || !existsSync(join(repo, 'mutants.json'))) return [];
  return have === render(deriveFeatures(repo)) ? [] : [finding('proof/features-drift', FEATURES_FILE, 1, `${FEATURES_FILE} is not what feature-map.json and mutants.json derive: a feature, verifier or planted mutant was edited by hand.`, 'run node packages/teeth/proof-features.ts write, then re-mint the receipts it changes.')];
}

/** A planted break is one exact edit. When the line it aims at moves, nothing is planted, and only certification used to say so. */
function breakFitFindings(repo: string): Finding[] {
  if (read(repo, 'mutants.json') === null) return [];
  const misfit = (what: string): Finding => finding('proof/break-misfit', 'mutants.json', 1, `${what}: nothing is planted, so nothing is proven.`,
    'aim its search and replace at the line that does the job now, then run node packages/teeth/proof-features.ts write.');
  const list = readJsonOrNull(join(repo, 'mutants.json'));
  if (!isRecord(list) || !Array.isArray(list['mutants'])) return [misfit('it cannot be read as { "mutants": [] }')];
  const idOf = (m: unknown): unknown => (isRecord(m) ? m['id'] : undefined), planted = new Set(list['mutants'].map(idOf));
  const names = readJsonOrNull(join(repo, 'mutants.killers.json'));
  const left = (Array.isArray(names) ? names : []).map(idOf).filter((id) => !planted.has(id));
  const gone = left.map((id) => finding('proof/killer-left-over', 'mutants.killers.json', 1,
    `${String(id)} has a test that catches it, and mutants.json has no such mistake.`, 'take its row out, or put the mistake back.'));
  return [...gone, ...list['mutants'].flatMap((m: unknown) => {
    const { id, file, search } = isRecord(m) ? m : {};
    if (typeof file !== 'string' || typeof search !== 'string' || search === '') return [misfit(`${String(id)} names no file and line`)];
    const times = (read(repo, file) ?? '').split(search).length - 1;
    return times === 1 ? [] : [misfit(`${String(id)} edits a line that is in ${file} ${String(times)} times, not once`)];
  })];
}

/** Host tools bin/siso-check.ts fails closed on (its missing() calls), minus the pinned npm devDependencies. */
function hostTools(repo: string): string[] {
  const check = read(repo, 'bin/siso-check.ts') ?? '';
  const pkg = readJsonOrNull(join(repo, 'package.json'));
  const dev = isRecord(pkg) && isRecord(pkg['devDependencies']) ? Object.keys(pkg['devDependencies']) : [];
  const names = [...check.matchAll(/missing\('([^']+)'/g)].flatMap((m) => (m[1] ?? '').split(/\s+or\s+/));
  return [...new Set(names)].filter((n) => !dev.includes(n) && !existsSync(join(repo, 'node_modules', '.bin', n))).toSorted();
}

/** CLI flags that turn rules off or down, or hide findings, on top of the config. */
const RELAXING_OX_FLAG = /'(?:-A|--allow|-W|--warn|--quiet|--disable-[a-z-]+)'/;

export interface LockOptions {
  readonly ciMode?: 'local-daemon' | 'any-device';
  readonly workflow?: string;
  readonly oxlint?: string;
  readonly lintLock?: LintLock;
  /** kit doctor on a stamp whose kit.lock names no owners: the kit's stand-in team is expected there, not a finding. */
  readonly allowKitPlaceholderOwners?: boolean;
}

/** Every lock over one repo. */
export function checkLocks(repo: string, opts: LockOptions = {}): Finding[] {
  const out: Finding[] = [];
  const check = read(repo, 'bin/siso-check.ts');
  if (check !== null) {
    out.push(...floorFindings('bin/siso-check.ts', check, true));
    // Path A (2.25.0): the main oxlint step honours oxlint.json's own denyWarnings (false: `warn` is advisory, every locked
    // rule is error), so it must lint with that config and carry no flag that relaxes it. The type-aware step's config
    // is error-only, so it keeps --deny-warnings.
    const ox = /\{\s*name:\s*'oxlint'[^\n]*/.exec(check);
    if (ox && (!ox[0].includes("'-c', 'packages/lint/oxlint.json'") || RELAXING_OX_FLAG.test(ox[0]))) {
      out.push(finding('locks/oxlint-step', 'bin/siso-check.ts', lineAt(check, ox.index),
        'the oxlint step no longer lints with packages/lint/oxlint.json as written: a flag or another config relaxes it.',
        "run oxlint with '-c', 'packages/lint/oxlint.json' and no -A/--allow/-W/--warn/--quiet/--disable-* flag."));
    }
    const typeaware = /\{\s*name:\s*'oxlint-typeaware'[^\n]*/.exec(check);
    if (typeaware && !typeaware[0].includes("'--deny-warnings'")) {
      out.push(finding('locks/deny-warnings', 'bin/siso-check.ts', lineAt(check, typeaware.index),
        'the type-aware oxlint step lost --deny-warnings: warnings pass.',
        "put '--deny-warnings' back in the oxlint-typeaware step."));
    }
  }
  out.push(...scriptFindings(repo), ...hookFindings(repo), ...codeownersFindings(repo, opts.allowKitPlaceholderOwners === true));
  // Misfits first: a check that shortens this list keeps its end, and an attack often moves a planted line as well.
  out.push(...breakFitFindings(repo), ...promiseFindings(repo), ...proofFeatureFindings(repo));
  out.push(...checkDaemonParity(repo, opts.ciMode));
  const wf = opts.workflow ?? '.github/workflows/verify.yml';
  const wfText = read(repo, wf);
  if (wfText !== null) for (const [f, text] of workflows(repo)) out.push(...checkNeeds(f, text));
  const pkg = readJsonOrNull(join(repo, 'package.json'));
  const testScript = isRecord(pkg) && isRecord(pkg['scripts']) && typeof pkg['scripts']['test'] === 'string' ? pkg['scripts']['test'] : null;
  if (wfText === null) out.push(finding('workflow/missing', wf, 1, 'no CI workflow: nothing runs on a pull request.', 'add .github/workflows/verify.yml from packages/teeth/templates/verify.yml.'));
  else {
    out.push(...checkWorkflow(wf, wfText, testScript));
    if (isRecord(pkg)) out.push(...checkWorkflowScripts(wf, wfText, new Set(isRecord(pkg['scripts']) ? Object.keys(pkg['scripts']) : [])));
    out.push(...floorFindings(wf, wfText, false));
    if (check !== null) {
      out.push(...coreFindings(repo, wf, wfText), ...checkRequiredNames(workflows(repo), wf), ...checkMachines(workflows(repo), wf),
        ...checkCacheWriters(workflows(repo), wf));
      const pins = readJsonOrNull(join(repo, WORKFLOW_PINS)), tools = read(repo, TOOL_LIST);
      out.push(...checkWorkflowPins(wf, wfText, pins), ...checkToolList(wfText, tools, pins));
      out.push(...checkPlaneWorkflow(wf, wfText, {
        hostTools: hostTools(repo), toolList: tools ?? '',
        proof: existsSync(join(repo, 'proof.features.json')) && existsSync(join(repo, 'docs/proof')),
        rehearsal: existsSync(join(repo, 'packages/deploy/rehearsal.test.ts')), ossDeny: existsSync(join(repo, 'bin/siso-oss-check.ts')),
      }));
    }
  }
  const ox = opts.oxlint ?? 'packages/lint/oxlint.json';
  const oxText = read(repo, ox);
  if (oxText !== null) out.push(...checkLint(ox, oxText, opts.lintLock ?? readLintLock()));
  else if (check !== null) out.push(finding('lint/missing', ox, 1, 'the oxlint config is gone: the runner lints with defaults.', 'restore it from the kit.'));
  return out;
}
