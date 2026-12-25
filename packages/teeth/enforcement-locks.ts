// Locks on the enforcement plane itself (audit sections 5.2 and 5.4): the T3 floor and an unrelaxed oxlint step in the
// check runner, the hook wiring in .claude/settings.json, the hook entry points, CODEOWNERS over every plane path, and a
// `test` script that goes through strict-test-assert and filters nothing out. These are statements about content, not hashes, so re-hashing
// a lock file cannot satisfy them: weakening one means editing this file, which CODEOWNERS and the flywheel stamp cover.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ENFORCEMENT_PLANE, GUARDS, PLANE } from '../../.agents/hooks/index.ts';
import { isRecord, parseJson, readJsonOrNull } from '../contract/contract.api.ts';
import { checkDaemonParity, type V2Finding as Finding } from '../gates/index.ts';
import { FEATURES_FILE, deriveFeatures, render } from './proof-features.ts';
import { checkRequiredNames } from './required-names.ts';
import { checkToolList, TOOL_LIST } from './tool-list.ts';
import { checkWorkflowPins, WORKFLOW_PINS } from './workflow-pins.ts';
import { STRICT_RUNNER, TEST_FILTER, checkLint, checkPlaneWorkflow, checkWorkflow, checkWorkflowScripts, readLintLock, type LintLock }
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

/** The Quint spec the release gate is bound to, and the definitions its safety and liveness rest on. */
const SPEC = 'packages/formal/live-promotion.qnt';
/** The idempotency ledger's spec (P18): its `inv` and every conjunct of it are pinned as well (re-audit #3, V13). */
const LEDGER_SPEC = 'packages/formal/idempotency-ledger.qnt';
/**
 * sha256 of each definition, whitespace collapsed (re-audit #2, P06: Q2 turned `releaseEnds` into a tautology and Q4
 * weakened `releaseCanEnd`, and only a stale receipt hash noticed). Changing a property means changing its pin here,
 * in the same reviewed change: CODEOWNERS and the flywheel stamp cover this file.
 */
const PROPERTY_PINS: Readonly<Record<string, string>> = {
  releaseEnds: '2cae194d7ebd92fea40b26f69824efc9c606a2fdfc7d7256a6f5d88ba7e64023',
  releaseCanEnd: '4fcff608b502458e5115ef5b300821ea230864de4d02bfea8c2be0b53d0e3801',
  endRelease: '7876a2c2e0624ab3c37a29f78ae8c31cbf6caf0c66ff88f1fa515c85c062774f',
  inv: '053424f8aed7087417e02c5f00a48d17720db62eb28d535ef36dc58d947fa678',
};
/**
 * Re-audit #3 (V13): `inv` was pinned but its conjuncts were not, so `val driftCap = true` kept `inv` byte-identical and
 * proved nothing. Every conjunct of each spec's `inv` must be a named definition pinned here; one unpinned is a finding.
 */
const CONJUNCT_PINS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [SPEC]: {
    liveIsProven: '9bd7402993ccf27b771303918ea49feab1e6276019fcde0b1ce872b1c1a9e87a',
    lastGoodIsProven: '86afc0c8c49b585f09a1623513f5ac2faebf01918c12248ceb8090ee7837e07e',
    neverDuringShow: 'ee1f9968df7ca1ba7391969217f33106407acf252fb349531824919899d7f84c',
    neverWhileFrozen: '8b5e7d9400bd058a4aaf2ae62ead543865e6e19bb93b05c60d2f38f9c10497de',
    backupBeforeMigrate: 'a9a9380a450b84bc6a0b6304bdcee64d0bbdf4053152e38c2febfea0bfa5c260',
    noRefusedCallDuringSwap: 'f072a8d03fadfeffd02e40f32ed11179b18685309ff48fe5aabf7efe8e4702fe',
    creatorHeartbeat60sOrRollback: 'dc1a23bce1e2f8f9cfb9bfdc177771c53e8056cf2debb17ce21e18a672543d7c',
    inv_killswitch_3level_never_blocks_rollback: 'f1d9339cb06bc0bda10940fc7aecbe8a1793c1544fedf35ef3f700917f516b31',
    inv_killswitch_3level_blocks_forward: '036f89c13cb67d71946741f657b6507bbade1f32a9f54de60d816fe472fdb643',
    generationFence: '08f401d0e70b0c6475a3b98db7be4903feee63f03d13caf8bc4ec594cc013be6',
    driftCap: '3f92331672a48a9e74ae6335ba0b6c280668ad41d2b81b22c7fcfb8e58f86df1',
    flagParity: '54aca25ae18c639dea866171d8878c437f9ce7d2833a0d1d4492f6d64c1761f9',
    releaseCanEnd: '4fcff608b502458e5115ef5b300821ea230864de4d02bfea8c2be0b53d0e3801',
    // The induction CI proves inv by (INDUCTIONS): indInvOn must imply inv and indInit must build every state it admits.
    invOn: '2f04471599e5e17cb7133cc00f1c96073c1a428cca3082d3d9c46c8d25a58646',
    indInvOn: '5a99c2747c673021988cc4bc9730ea64e7fefd1f277a7bb90d61fec79e9d4430',
    indInv: 'f5cc3885e09877763ebe22f3ecb8030d4134d0acd3aa6f480c7719f894f16e85',
    indInit: 'ba627258f2f27f8356af47c8e0e2b6e22dd3a3d60fc267ef4d3424b9e59d60a6',
  },
  [LEDGER_SPEC]: {
    noDoubleApply: 'c8e56f1d3d5fbf7a58b4ff7ce048452856781e461a7e7deffaba2bb7898c7081',
    storedIsApplied: 'cc7cbb68dcbc36e3dfccd1d09375d8f8cc59f08289a1613ad4a72a60216cc68d',
    boundedLedger: 'd759c6753312c30894c7fe9fd77ab079c224d790cccbadf854af21790ccd5b4b',
    orderIsHeld: '633588a54904c3e52e819ee95cc43ed8a2c694d89996e1ef9054f49a389e7676',
    orderDistinct: '353a6afcfa299e97bda6b80b3fdb1dd688f1174b9e322f1cee780f6feccabe0d',
    budgetBounded: '8e7c71e3988eec769755d6c9b3082d62acd50dcaf635eed42933a6d0ced93ab8',
    inv: '335b9ba3e2d56e2f497dfcb4bb486595170e6ec2fbeddece0f5b65dfacd4ddcf',
    // The induction CI proves inv by (INDUCTIONS): an indInit that builds no state, or misses states indInv admits
    // (ORDERS past its generate(2) lists), proves nothing at every depth.
    ORDERS: '56129b24183fa361d2ce592c2800457906157512439fb37f7bfc908019ca3603',
    indInvOn: '6a0213dc14ba61cb92713c49e70071530a45dbe7e96033334e47b16391a8a406',
    indInv: 'db68276a3ee93adabf4e1a18409c5f74f358722d5f27db0e72dcd93d2432d866',
    indInit: '6512aadc558930c74c4c50fd00d2d200ed0cb157da50e4ebf0e1e8c7d070bae6',
  },
};
/** Each spec's `--inductive=<indInv>,<indInit>`, both pinned above: the only induction CI may prove its inv by. */
const INDUCTIONS: Readonly<Record<string, string>> = { [SPEC]: 'indInv,indInit', [LEDGER_SPEC]: 'indInv,indInit' };

/** One top-level Quint definition (`val|def|action|temporal|pure val|pure def NAME ...`) with its body, whitespace collapsed. */
function quintDefinition(text: string, name: string): string | null {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^\\s*(?:pure\\s+)?(?:val|def|action|temporal)\\s+${name}\\b`).test(l));
  if (start < 0) return null;
  const body: string[] = [];
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    const l = (lines[i] ?? '').replace(/\/\/.*$/, '');
    body.push(l);
    for (const c of l) depth += c === '(' || c === '{' || c === '[' ? 1 : c === ')' || c === '}' || c === ']' ? -1 : 0;
    if (depth <= 0) break;
  }
  return body.join(' ').replace(/\s+/g, ' ').trim();
}

/** The names `inv` is the conjunction of; a conjunct that is not a bare name is returned as written. */
function invConjuncts(text: string): string[] | null {
  const def = quintDefinition(text, 'inv');
  if (def === null) return null;
  return def.replace(/^.*?\binv\s*=\s*/, '').split(/\s+and\s+/).map((c) => c.trim()).filter((c) => c !== '');
}

const pinOf = (def: string): string => createHash('sha256').update(def).digest('hex');

function pinFindings(text: string, spec: string, pins: Readonly<Record<string, string>>, table: string): Finding[] {
  const out: Finding[] = [];
  for (const [name, pin] of Object.entries(pins)) {
    const def = quintDefinition(text, name);
    const line = def === null ? 1 : lineAt(text, text.search(new RegExp(`(?:val|def|action|temporal)\\s+${name}\\b`)));
    if (def === null) out.push(finding('formal/property-changed', spec, 1, `${name} is gone from the spec: the property CI model-checks no longer exists.`, `restore ${name}; a reviewed change re-pins it in ${SEE}.`));
    else if (pinOf(def) !== pin) out.push(finding('formal/property-changed', spec, line, `${name} differs from its pinned definition: a weakened property (a tautology, a dropped clause) proves nothing and no test notices.`, `restore ${name}, or re-pin ${table}.${name} in ${SEE} in a reviewed change that says why the property changed.`));
  }
  return out;
}

function propertyFindings(repo: string): Finding[] {
  const out: Finding[] = [];
  const text = read(repo, SPEC);
  if (text !== null) out.push(...pinFindings(text, SPEC, PROPERTY_PINS, 'PROPERTY_PINS'));
  for (const [spec, pins] of Object.entries(CONJUNCT_PINS)) {
    const t = read(repo, spec);
    if (t === null) continue;
    out.push(...pinFindings(t, spec, pins, `CONJUNCT_PINS['${spec}']`));
    const conj = invConjuncts(t);
    const line = lineAt(t, Math.max(0, t.search(/val\s+inv\b/)));
    if (conj === null) { out.push(finding('formal/property-changed', spec, 1, 'inv is gone from the spec: nothing is model-checked.', `restore inv; a reviewed change re-pins it in ${SEE}.`)); continue; }
    for (const c of conj) {
      if (pins[c] !== undefined) continue;
      out.push(finding('formal/unpinned-conjunct', spec, line, `inv checks \`${c}\`, which is not a pinned definition: a conjunct rewritten to \`true\` (or a new one) keeps inv green and proves nothing.`, `name it as a val and pin it in CONJUNCT_PINS['${spec}'] (${SEE}) in a reviewed change.`));
    }
  }
  return out;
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
  return list['mutants'].flatMap((m: unknown) => {
    const { id, file, search } = isRecord(m) ? m : {};
    if (typeof file !== 'string' || typeof search !== 'string' || search === '') return [misfit(`${String(id)} names no file and line`)];
    const times = (read(repo, file) ?? '').split(search).length - 1;
    return times === 1 ? [] : [misfit(`${String(id)} edits a line that is in ${file} ${String(times)} times, not once`)];
  });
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
  out.push(...breakFitFindings(repo), ...propertyFindings(repo), ...proofFeatureFindings(repo));
  out.push(...checkDaemonParity(repo, opts.ciMode));
  const wf = opts.workflow ?? '.github/workflows/verify.yml';
  const wfText = read(repo, wf);
  const pkg = readJsonOrNull(join(repo, 'package.json'));
  const testScript = isRecord(pkg) && isRecord(pkg['scripts']) && typeof pkg['scripts']['test'] === 'string' ? pkg['scripts']['test'] : null;
  if (wfText === null) out.push(finding('workflow/missing', wf, 1, 'no CI workflow: nothing runs on a pull request.', 'add .github/workflows/verify.yml from packages/teeth/templates/verify.yml.'));
  else {
    out.push(...checkWorkflow(wf, wfText, testScript));
    if (isRecord(pkg)) out.push(...checkWorkflowScripts(wf, wfText, new Set(isRecord(pkg['scripts']) ? Object.keys(pkg['scripts']) : [])));
    out.push(...floorFindings(wf, wfText, false));
    if (check !== null) {
      out.push(...coreFindings(repo, wf, wfText), ...checkRequiredNames(workflows(repo), wf));
      const pins = readJsonOrNull(join(repo, WORKFLOW_PINS)), tools = read(repo, TOOL_LIST);
      out.push(...checkWorkflowPins(wf, wfText, pins), ...checkToolList(wfText, tools, pins));
      out.push(...checkPlaneWorkflow(wf, wfText, {
        hostTools: hostTools(repo), toolList: tools ?? '', quint: existsSync(join(repo, SPEC)),
        proof: existsSync(join(repo, 'proof.features.json')) && existsSync(join(repo, 'docs/proof')),
        // releaseEnds is pinned but not model-checked (AUDIT-111-P06b in bugs.json): Apalache refuses its fairness.
        pinned: Object.keys(PROPERTY_PINS), temporal: null,
        ledger: existsSync(join(repo, LEDGER_SPEC)) ? LEDGER_SPEC : null, 
        inductions: Object.fromEntries(Object.entries(INDUCTIONS).filter(([spec]) => existsSync(join(repo, spec)))),
        rehearsal: existsSync(join(repo, 'packages/deploy/rehearsal.test.ts')), ossDeny: existsSync(join(repo, 'bin/siso-oss-check.ts')),
        formalSelfTest: existsSync(join(repo, 'packages/formal/bin/siso-formal.ts')),
      }));
    }
  }
  const ox = opts.oxlint ?? 'packages/lint/oxlint.json';
  const oxText = read(repo, ox);
  if (oxText !== null) out.push(...checkLint(ox, oxText, opts.lintLock ?? readLintLock()));
  else if (check !== null) out.push(finding('lint/missing', ox, 1, 'the oxlint config is gone: the runner lints with defaults.', 'restore it from the kit.'));
  return out;
}
