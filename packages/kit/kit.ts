// Stamp canonical files, check their content and run the consumer's verification suite.
// Init seeds missing app files once. Sync preserves client edits unless explicitly forced.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ciMain, gitHeadOf } from '../ci/index.ts';
import {
  applyHeld, DAEMON_POLICY, astGrepOwner, formatV2Finding as formatFinding, HELD_FILE, heldMain, type Laid, laidAtInit, laidBy, type LaidPin, laidPinProblem,
  type MovedIn, movedInProblem, oxOwner, provenLaid, readLaid, runV2, tsconfigProblems, type V2Finding as Finding, validLaidPin, validMovedIn,
} from '../gates/index.ts';
import { type Arrived, readArrived, type Releases } from '../gates/index.ts';
import { fileURLToPath } from 'node:url';
import { isRecord, nativeTsc, parseJson, readJsonOrNull, sha256, strings } from '../contract/contract.api.ts';
import { checkLaws, LOCK, LOCK_SCHEMA, repoFiles, type RepoSize, validRepoSize } from './laws.ts';
import { skillIndex, skillMain, skillsProblem } from './skills.ts';
import { goldNotConfigured, readGoldConfig, runGoldGate, runStaticGoldChecks } from './gold-gate.ts';
import { arrivedTypes } from './arrived.ts';
import { oldBugsFor, oldBugsMain } from './old-bugs.ts';
import { applyUpgradeHeld, CAPTURE, UPGRADE_HELD, upgradedMain } from './upgrade-held.ts';
import { main as toolchainMain } from './toolchain.ts';
import { checkDrift, checkReachabilityAt, scanHarnessSources } from '../rewrite-gates/index.ts';
import { checkLocks, childEnv, PLANE_PATHS, proveMain, tapFailures } from '../teeth/index.ts';
import { classifyTestTiers, inspectEveryTestRuns, scanProdStubs, walk, type RealityFinding } from '../truth/index.ts';

const REPO_KINDS = ['client', 'pack', 'data', 'source', 'core'] as const;
export type RepoKind = (typeof REPO_KINDS)[number];
const isRepoKind = (x: unknown): x is RepoKind => REPO_KINDS.some((r) => r === x);
export { LOCK, LOCK_SCHEMA };
const PINS = {
  checkout: 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
  setupNode: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0',
  cache: 'actions/cache@5a3ec84eff668545956fd18022155c47e93e2684 # v4.2.3',
  node: '22.23.5',
} as const;
const HOOK_FILES = ['guard.sh', 'command-guard.ts', 'shell-normalize.ts', 'bash-guard.sh',
  'live-and-secret-guard.sh', 'generated-file-guard.sh', 'worktree-guard.sh', 'stop-verify.sh'] as const;
const EXCLUDE = ['node_modules/**', '.out/**', 'scratch/**', '.bedrock/**', '.siso-kit/**', '.siso/**', '.agents/**', '**/fixtures/**'] as const;
const SEE = 'packages/kit/kit.ts';
/** The kit is siso-bedrock itself: this checkout stamps, renders and checks; nothing is looked up at run time. */
export const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Where a kit file's canonical body lives in this checkout. */
const KIT_SOURCE: Readonly<Record<string, string>> = { 'launcher.ts': 'packages/kit/launcher.ts', 'claude-settings.json': '.claude/settings.json' };

export const kitVersion = (): string => {
  const v = readJsonOrNull(join(KIT_ROOT, 'package.json'));
  return isRecord(v) && typeof v['version'] === 'string' ? v['version'] : '0.0.0';
};

const CI_MODES = ['local-daemon', 'any-device'] as const;
export type CiModeParam = (typeof CI_MODES)[number];
const isCiMode = (x: unknown): x is CiModeParam => CI_MODES.some((m) => m === x);

export interface KitParams {
  readonly name: string; readonly role: RepoKind; readonly liveHosts: readonly string[]; readonly trunks: readonly string[]; readonly owners: readonly string[];
  readonly protectedPaths?: readonly string[]; // Repo-relative CODEOWNERS paths that survive sync.
  readonly prodEntrypoints?: readonly string[];
  readonly ciMode?: CiModeParam;
  readonly verifyTriggers?: 'push-only';
  readonly strictWorkflows?: boolean;
  readonly allowedWorkflows?: readonly string[];
  readonly repoSize?: RepoSize;
  readonly movedIn?: readonly MovedIn[]; // Folders that arrived with old faults: gates.held.json holds those, and only shrinks.
  readonly upgradeHeld?: true; // gates.upgrade.json holds what a newer Bedrock found in old code; only `upgraded` writes this.
  readonly skills?: readonly string[]; // Kit skills this repo uses: one line each in AGENTS.md, printed by `siso-kit skill <name>`.
  readonly laid?: LaidPin; // The list of files a generator laid here (packages/gates/laid.ts): only init and `laid` write it.
  readonly guide?: 'own'; // AGENTS.md was here before the kit: it stays the repo's own, and the kit holds only its section of it.
  readonly proofsOff?: string; // Why this repo has no proof.features.json: prove passes without one only on this reason.
}
const validReason = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
/** What init and sync record when a repo has no proof.features.json, so a pass that proves nothing is on record and listed. */
export const NO_PROOFS_YET = 'no proof.features.json when the kit stamped or synced this repo: list features there, then delete this';
const PROOFS = 'proof.features.json';
const isProtectedPath = (x: unknown): x is string => typeof x === 'string' && /^[\w.-][^\s#\\:]*$/.test(x) && !x.split('/').includes('..');
/** `section`: the body is the kit's part of a file that is otherwise the repo's own, from its first marker to its last. */
export interface Stamp { readonly path: string; readonly body: string; readonly mode?: number; readonly section?: true }
const SECTION = { open: '<!-- siso-kit: from here to the end mark is the kit\'s, written by sync -->', close: '<!-- siso-kit: end -->' } as const;
/** Where the kit's section stands in a file; two sections count as one long one, which is then not the kit's text. */
const sectionAt = (text: string): readonly [number, number] | null => {
  const from = text.indexOf(SECTION.open), to = text.lastIndexOf(SECTION.close);
  return from < 0 || to < from ? null : [from, to + SECTION.close.length];
};
/** The kit's part of a stamped file as it is on disk, or null when it is not there. */
function onDisk(dir: string, s: Stamp): string | null {
  const p = join(dir, s.path), text = existsSync(p) ? readFileSync(p, 'utf8') : null;
  if (text === null || s.section === undefined) return text;
  const at = sectionAt(text);
  return at && text.slice(...at);
}
export interface KitLock {
  readonly schema: string; readonly kitVersion: string; readonly kitRoot: string; readonly bedrock: string; readonly bedrockRef: string;
  readonly params: KitParams; readonly files: Readonly<Record<string, string>>;
}

const kitBody = (rel: string): string => readFileSync(join(KIT_ROOT, rel), 'utf8');
const finding = (rule: string, file: string, line: number, message: string, fix: string, see = SEE): Finding =>
  ({ gate: 'kit', rule, file, line, message, fix, see, severity: 'error', kind: 'safety' });

function workflow(bedrockRef: string, pushOnly: boolean, daemon: boolean, lists: readonly string[]): string {
  const triggers = daemon ? '\n  workflow_dispatch:' : (pushOnly ? '' : '\n  pull_request:') + '\n  push:\n    branches: [main]';
  const ref = bedrockRef || 'UNPINNED';
  const runner = pushOnly ? "    runs-on: ${{ vars.SISO_CI_RUNS_ON || 'ubuntu-24.04' }}\n" :
    `    # A self-hosted label from the repo variables (pushes: SISO_CI_RUNS_ON; pull requests, whose code may come from a
    # fork, only on their own opt-in: SISO_CI_PR_RUNS_ON), else GitHub's ubuntu-24.04.
    runs-on: \${{ github.event_name == 'pull_request' && (vars.SISO_CI_PR_RUNS_ON || 'ubuntu-24.04') || (vars.SISO_CI_RUNS_ON || 'ubuntu-24.04') }}
`;
  const labels = pushOnly ? 'SISO_CI_RUNS_ON' : 'SISO_CI_RUNS_ON and SISO_CI_PR_RUNS_ON';
  const proveLiveStep = pushOnly
    ? '      - run: node .agents/siso-kit.ts prove . check --verify-live\n'
    : "      - if: github.event_name != 'pull_request'\n        run: node .agents/siso-kit.ts prove . check --verify-live\n";
  // Without pull requests there is nothing to cancel.
  const why = '# A pull request needs its newest commit checked. On main each commit keeps its own check: no other run may cancel it.';
  const group = '  group: verify-${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}';
  const cancel = "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}";
  const oneAtATime = pushOnly ? '' : `${why}\nconcurrency:\n${group}\n${cancel}\n`;
  return `# verify (stamped by siso-kit): pinned actions, exact Node, pre-baked runner-store + cached bedrock at a
# pinned commit, NODE_COMPILE_CACHE, single-pass typecheck + verify + strict-test-assert, live receipt re-proof on trunk. Kit-owned: edit it in the kit.
name: verify
on:${triggers}
permissions:
  contents: read
${oneAtATime}jobs:
  verify:
${runner}    timeout-minutes: 20
    env:
      TZ: UTC
      SISO_BEDROCK: .bedrock
      SISO_KIT: .bedrock
      SISO_PG_TMP: /dev/shm
      NODE_COMPILE_CACHE: \${{ github.workspace }}/../.siso-node-compile-cache
    steps:
      - if: runner.environment == 'github-hosted' && github.event.repository.private
        run: echo "::warning::this private repo spends GitHub minutes; to use your own runner, set its label in ${labels}"
      # The kernel's owner/repo is the repo variable SISO_BEDROCK_REPO. Unset, checkout read this repo: "not our ref".
      - run: test -n "$REPO" || { echo "::error::set the repo variable SISO_BEDROCK_REPO (owner/repo of the kernel)"; exit 1; }
        env:
          REPO: \${{ vars.SISO_BEDROCK_REPO }}
      ${lists.length ? `# The whole history: the held list (${lists.join(', ')}) is compared with the one where this change left the trunk.`
    : '# Two commits: the second is what this change is compared with (a row that left SCARS.json).'}
      - uses: ${PINS.checkout}
        with:
          fetch-depth: ${lists.length ? 0 : 2}
          persist-credentials: false
      - id: bedrock_store
        env:
          SISO_REQUIRE_WARM: \${{ vars.SISO_REQUIRE_WARM }}
        run: |
          for store in "/var/cache/siso-bedrock/${ref}" "\${SISO_RUNNER_STORE:-/var/cache/siso-store}/bedrock/${ref}"; do
            if [ -f "$store/.ready" ] && [ -f "$store/.git/HEAD" ] && [ -x "$store/node_modules/@typescript/native/bin/tsc" ] && [ -x "$store/node_modules/.bin/sg" ]; then
              ln -sfn "$store" .bedrock
              [ -O .bedrock/.git ] || git config --global --add safe.directory "$(readlink -f .bedrock)"
              if [ -w "$store" ]; then touch "$store"; fi
              echo "hit=true" >> "$GITHUB_OUTPUT"
              exit 0
            fi
          done
          if [ "$SISO_REQUIRE_WARM" = 1 ]; then
            echo "::error::Pinned runner store missing or unhealthy"
            exit 1
          fi
          echo "hit=false" >> "$GITHUB_OUTPUT"
      - if: steps.bedrock_store.outputs.hit != 'true'
        uses: ${PINS.checkout}
        with:
          repository: \${{ vars.SISO_BEDROCK_REPO }}
          ref: ${ref}
          path: .bedrock
          fetch-depth: 1
          fetch-tags: false
          persist-credentials: false
      - uses: ${PINS.setupNode}
        with:
          node-version: ${PINS.node}
      # Only GitHub's machines need its cache. Our own keep a copy below, and sending 45 MB away took them longer than installing.
      - id: bedrock_cache
        if: steps.bedrock_store.outputs.hit != 'true' && runner.environment == 'github-hosted'
        uses: ${PINS.cache}
        with:
          path: .bedrock/node_modules
          key: bedrock-nm-\${{ runner.os }}-\${{ runner.arch }}-${ref}
      - if: steps.bedrock_store.outputs.hit != 'true' && steps.bedrock_cache.outputs.cache-hit != 'true'
        run: cd .bedrock && npm ci --ignore-scripts && npm rebuild @ast-grep/cli && node bin/siso-one-pass.ts fetch
      # Our own runner keeps it for the next check, before any code of this repo runs. Hosted runners cannot write there.
      # A full disk, or another check that was faster, only means this one keeps nothing. What nobody used for a day goes,
      # but never the four used last; so does half a copy that a cancelled check left behind.
      - if: steps.bedrock_store.outputs.hit != 'true'
        run: |
          s="\${SISO_RUNNER_STORE:-/var/cache/siso-store}/bedrock"
          if mkdir -p "$s" 2>/dev/null && [ -w "$s" ] && [ ! -e "$s/${ref}" ] && t=$(mktemp -d "$s/.new.XXXXXX"); then
            if { cp -cRp .bedrock "$t/${ref}" || { rm -rf "$t/${ref}" && cp -Rp .bedrock "$t/${ref}"; }; } 2>/dev/null &&
              echo .ready >> "$t/${ref}/.git/info/exclude" && touch "$t/${ref}" "$t/${ref}/.ready" && mv "$t/${ref}" "$s/" 2>/dev/null
            then echo "kept for the next check"; else echo "::notice::this runner keeps no copy of Bedrock this time"; fi
            rm -rf "$t"
            old() { [ -n "$(find "$1" -maxdepth 0 -mtime +0 2>/dev/null)" ]; }
            for d in "$s"/*/; do
              newer=0
              for e in "$s"/*/; do if [ "$e" -nt "$d" ]; then newer=$((newer + 1)); fi; done
              if [ "$newer" -gt 3 ] && old "$d"; then rm -rf "$d"; fi
            done
            for d in "$s"/.new.*; do if old "$d"; then rm -rf "$d"; fi; done
          fi
      - run: if [ -f package-lock.json ]; then npm ci --ignore-scripts; fi
      - run: npm run typecheck
      - run: npm run verify -- --no-typecheck --no-test
      - run: npm test
${proveLiveStep}`;
}

/** The daily job that asks whether the pin is more than one minor release behind the kit's newest tag. Never a pull-request
 *  check: a release of the kit must not turn someone's unrelated change red. */
const freshness = (bedrockRef: string): string => `# kit-freshness (stamped by siso-kit): fails once this repo is two or more minor releases behind the newest kit tag.
# To fix it, run \`siso-kit sync .\` from the new release. Kit-owned: edit it in the kit.
name: kit-freshness
on:
  schedule:
    - cron: '13 4 * * *'
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    runs-on: \${{ vars.SISO_CI_RUNS_ON || 'ubuntu-24.04' }}
    timeout-minutes: 5
    env:
      TZ: UTC
      NODE_COMPILE_CACHE: \${{ github.workspace }}/../.siso-node-compile-cache
      REPO: \${{ vars.SISO_BEDROCK_REPO }}
    steps:
      - run: test -n "$REPO" || { echo "::error::set the repo variable SISO_BEDROCK_REPO (owner/repo of the kernel)"; exit 1; }
      - uses: ${PINS.checkout}
        with:
          persist-credentials: false
      - uses: ${PINS.checkout}
        with:
          repository: \${{ vars.SISO_BEDROCK_REPO }}
          ref: ${bedrockRef || 'UNPINNED'}
          path: .bedrock
          fetch-depth: 1
          fetch-tags: false
          persist-credentials: false
      - uses: ${PINS.setupNode}
        with:
          node-version: ${PINS.node}
      - run: node .bedrock/packages/kit/bin/siso-autoupdate.ts check --remote "https://github.com/$REPO.git" --min-free-gb 0
`;

/** Kit-owned files, rendered from the lock's params alone: doctor re-renders them and compares bytes. */
export function kitFiles(p: KitParams, bedrockRef: string): Stamp[] {
  const owners = (p.owners.length ? p.owners : ['@your-org/enforcement-owners']).join(' ');
  // A repo can also weaken verification through its ignore rules, scripts, dependencies or compiler settings.
  const owned = new Set([...PLANE_PATHS, '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json']);
  const daemon = p.ciMode === 'local-daemon';
  const dispatchOnly = daemon || p.ciMode === 'any-device';
  if (daemon) owned.add('.siso/ci-daemon.json');
  const movedIn = p.movedIn ?? [];
  const lists = [...(movedIn.length ? [HELD_FILE] : []), ...(p.upgradeHeld ? [UPGRADE_HELD] : [])];
  for (const list of lists) owned.add(list);
  const heldNote = movedIn.length ? `- Old findings of ${movedIn.map((m) => m.dir).join(', ')} are held in ${HELD_FILE}, which only goes down:
  \`node .agents/siso-kit.ts held . --lower\`.\n` : '';
  const upgradeNote = p.upgradeHeld ? `- What a newer Bedrock found in code that was here before is held in ${UPGRADE_HELD}, which only goes down:
  \`node .agents/siso-kit.ts upgraded . --lower\`.\n` : '';
  const laidNote = p.laid ? `- The files ${p.laid.list} lists are ${laidBy(p.laid)}'s. While nobody changes one, the rules about how code is written leave it out.
  After its own update: \`node .agents/siso-kit.ts laid . --generator <its folder>\`.\n` : '';
  const own = [...new Set(p.protectedPaths)].filter(path => !owned.has(path));
  const ownerLines = (paths: Iterable<string>): string => Array.from(paths, path => `${('/' + path).padEnd(20)} ${owners}`).join('\n');
  const repoOwned = own.length ? `\n# This repo's own protected paths (kit.lock params.protectedPaths).\n${ownerLines(own)}\n` : '';
  const gates = {
    exclude: [...EXCLUDE], layout: { slices: ['packages/*'], processRoots: [], sharedRoots: ['packages/*'] },
    liveHosts: [...p.liveHosts], trunks: [...p.trunks], exemptions: { max: 0 }, prodEntrypoints: p.prodEntrypoints,
  };
  const page = `${p.guide === 'own' ? "## Bedrock's Agent Kit" : `# ${p.name}`}

Stamped by siso-kit (role: ${p.role}). Kit-owned files are listed in kit.lock and doctor holds each one byte-equal
to the kit's canonical render: change them in the kit and run \`node .agents/siso-kit.ts sync .\`, never by hand.

- Check: \`npm run verify\` runs the typecheck, doctor (kit files, laws, locks, the gates (v1 and v2 rules),
  ast-grep, unsourced numbers in every Markdown file) and the tests through strict-test-assert. A skip is red.
- A mistake that must not come back is a row in SCARS.json: \`{ id, title, machineGuard: <its test>, plant: { file, search, replace },
  safeToDeleteWhen }\`. The plant is the one edit that brings the bug back. \`node .agents/siso-kit.ts old-bugs . --only <id>\` plants it in a
  copy, where the test must fail; verify repeats that from then on.
- Findings print as file:line, rule id and Fix. Waive one only with
  \`// siso-exempt(<rule>): reason="why" expires=YYYY-MM-DD\`, inside the budget in gates.config.json.
- LIVE hosts are named only in gates.config.json liveHosts (or $SISO_LIVE_HOSTS); code and tests use DEV or a fake.
- Time: every script and CI job runs with TZ=UTC.
- This repo's own map (modules, owners, routes) is [MAP.md](MAP.md): repo-owned, never written by the kit. Its own
  gates vocabulary (slices, process roots, money and role words, frozen lists) is gates.local.json, merged on top of
  gates.config.json; it may only add or tighten.
${heldNote}${upgradeNote}${laidNote}${skillIndex(KIT_ROOT, p.skills ?? [])}`;
  return [
    p.guide === 'own' ? { path: 'AGENTS.md', body: `${SECTION.open}
${page}${SECTION.close}`, section: true } : { path: 'AGENTS.md', body: page },
    { path: 'CLAUDE.md', body: '@AGENTS.md\n' },
    { path: '.gitattributes', body: '* text=auto eol=lf\n' },
    // .siso/* and not .siso/: git cannot re-include a file under an ignored directory, and siso-kit-sync-safe's baseline is committed
    { path: '.gitignore', body: 'node_modules/\n.out/\nscratch/\n.beads/\n.siso/*\n!.siso/sync-baseline.json\n'
      + (daemon ? '!.siso/ci-daemon.json\n' : '') + '.bedrock/\n.siso-kit/\n.claude/worktrees/\ncoverage/\n*.log\n' },
    ...(daemon ? [{ path: '.siso/ci-daemon.json', body: JSON.stringify(DAEMON_POLICY, null, 2) + '\n' }] : []),
    { path: '.agents/siso-kit.ts', body: kitBody(KIT_SOURCE['launcher.ts'] ?? ''), mode: 0o755 },
    ...HOOK_FILES.map((f): Stamp => (f.endsWith('.sh') ? { path: `.agents/hooks/${f}`, body: kitBody(`.agents/hooks/${f}`), mode: 0o755 } : { path: `.agents/hooks/${f}`, body: kitBody(`.agents/hooks/${f}`) })),
    { path: '.claude/settings.json', body: kitBody(KIT_SOURCE['claude-settings.json'] ?? '') },
    { path: 'gates.config.json', body: `${JSON.stringify(gates, null, 2)}\n` },
    { path: '.github/workflows/verify.yml', body: workflow(bedrockRef, dispatchOnly || p.verifyTriggers === 'push-only', dispatchOnly, lists) },
    { path: '.github/workflows/kit-freshness.yml', body: freshness(bedrockRef) },
    { path: '.github/CODEOWNERS', body: `# The enforcement plane (stamped by siso-kit): an edit here needs an owner's review.\n${ownerLines(owned)}\n${repoOwned}` },
  ];
}

/** Seed files: written once by init when absent, then the repo's own. */
export function seedFiles(name: string, starter?: InitOptions['starter'], movedIn: readonly MovedIn[] = []): Stamp[] {
  const ts = parseJson(kitBody('tsconfig.json'));
  const compilerOptions = isRecord(ts) && isRecord(ts['compilerOptions']) ? { ...ts['compilerOptions'], jsx: 'react-jsx' } : {};
  const exclude = ['node_modules', '.out', 'scratch', '.bedrock', '.siso-kit', '**/fixtures/**', ...movedIn.map((m) => m.dir.slice(0, -1))];
  const test = 'node .agents/siso-kit.ts strict-test-assert . -- --test-timeout=300000 "packages/**/*.test.ts"' + (starter ? ` ${starter.test}` : '');
  return [
    { path: 'package.json', body: `${JSON.stringify({
      name, version: '0.0.0', private: true, type: 'module', engines: { node: '>=22.18' },
      scripts: { verify: 'node .agents/siso-kit.ts verify .', typecheck: 'node .agents/siso-kit.ts typecheck .', test, 'check:fast': 'node .agents/siso-kit.ts verify . --no-test', 'prove:verify-live': 'node .agents/siso-kit.ts prove . check --verify-live' },
      exports: starter?.exports, dependencies: {}, devDependencies: { '@types/node': '22.20.7', typescript: '6.0.3' },
    }, null, 2)}\n` },
    { path: 'tsconfig.json', body: `${JSON.stringify({ compilerOptions, include: ['**/*.ts', '**/*.tsx'], exclude }, null, 2)}\n` },
    { path: 'MAP.md', body: `# ${name}: map\n\nRepo-owned (the kit never writes it after init). One line per module: path, what it does, its owner.\n\n- \`packages/app\` the first module.\n` },
    { path: 'SCARS.json', body: `${JSON.stringify({ schema: 'siso.scars/1', scars: [] }, null, 2)}\n` },
    { path: 'gates.local.json', body: `${JSON.stringify({ $about: 'Repo-owned gates vocabulary, merged on top of the kit-owned gates.config.json. It may only add or tighten (packages/gates/config.ts mergeLocal).', layout: { slices: [], processRoots: [] } }, null, 2)}\n` },
    ...(starter ? [] : [
      { path: 'packages/app/index.ts', body: `// ${name}'s first module. Each module is a slice under packages/; other slices import it only through index.ts.\nexport const greet = (who: string): string => \`hello, \${who}\`;\n` },
      { path: 'packages/app/index.test.ts', body: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { greet } from './index.ts';\n\ntest('greet names who it greets', () => {\n  assert.equal(greet('ava'), 'hello, ava');\n});\n" },
    ]),
  ];
}

export function readLock(dir: string): KitLock | string {
  const raw = readJsonOrNull(join(dir, LOCK));
  if (raw === null) return `${LOCK} is missing or not JSON: stamp the repo with siso-kit init`;
  if (!isRecord(raw) || raw['schema'] !== LOCK_SCHEMA) return `${LOCK} is not ${LOCK_SCHEMA}: re-stamp with siso-kit (a /1 lock hashes files and nothing else)`;
  const p = raw['params'];
  const files = raw['files'];
  if (!isRecord(p) || typeof p['name'] !== 'string' || !isRepoKind(p['role']) || !isRecord(files)) return `${LOCK}: params or files are malformed`;
  const hashes: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) return `${LOCK}: ${k} has no SHA-256 hex digest`;
    hashes[k] = v;
  }
  const str = (k: string): string => (typeof raw[k] === 'string' ? raw[k] : '');
  const { prodEntrypoints, protectedPaths, ciMode, verifyTriggers, strictWorkflows, allowedWorkflows, repoSize, movedIn, laid, guide, proofsOff, skills,
    upgradeHeld } = p;
  if (ciMode !== undefined && (!isCiMode(ciMode) || verifyTriggers !== undefined)) return `${LOCK}: invalid params.ciMode or conflicting triggers`;
  if (verifyTriggers !== undefined && verifyTriggers !== 'push-only') return `${LOCK}: invalid params.verifyTriggers (expected push-only)`;
  if (strictWorkflows !== undefined && typeof strictWorkflows !== 'boolean') return `${LOCK}: invalid params.strictWorkflows (expected boolean)`;
  if (allowedWorkflows !== undefined && !validEntries(allowedWorkflows)) return `${LOCK}: invalid params.allowedWorkflows`;
  if (repoSize !== undefined && !validRepoSize(repoSize)) return `${LOCK}: params.repoSize needs positive integer bytes and a non-empty reason`;
  if (movedIn !== undefined && !validMovedIn(movedIn)) return `${LOCK}: ${movedInProblem(movedIn) ?? ''}`;
  if (upgradeHeld !== undefined && upgradeHeld !== true) return `${LOCK}: invalid params.upgradeHeld (expected true, or leave it out)`;
  if (laid !== undefined && !validLaidPin(laid)) return `${LOCK}: ${laidPinProblem(laid) ?? ''}`;
  if (guide !== undefined && guide !== 'own') return `${LOCK}: invalid params.guide (expected own)`;
  if (proofsOff !== undefined && !validReason(proofsOff)) return `${LOCK}: params.proofsOff needs a reason (a non-empty string)`;
  const badSkills = skills === undefined ? null : skillsProblem(KIT_ROOT, skills);
  if (badSkills !== null) return `${LOCK}: ${badSkills}`;
  if (prodEntrypoints !== undefined && !validEntries(prodEntrypoints)) return `${LOCK}: invalid params.prodEntrypoints`;
  if (protectedPaths !== undefined && !validEntries(protectedPaths)) {
    return `${LOCK}: params.protectedPaths must be repo-relative CODEOWNERS paths ("db/migrations/"): no leading /, .., spaces or #`;
  }
  return {
    schema: LOCK_SCHEMA, kitVersion: str('kitVersion'), kitRoot: str('kitRoot'), bedrock: str('bedrock'), bedrockRef: str('bedrockRef'), files: hashes,
    params: {
      name: p['name'], role: p['role'], liveHosts: strings(p['liveHosts']), trunks: strings(p['trunks']), owners: strings(p['owners']),
      ...(protectedPaths === undefined ? {} : { protectedPaths }),
      ...(prodEntrypoints === undefined ? {} : { prodEntrypoints }),
      ...(ciMode === undefined ? {} : { ciMode }),
      ...(verifyTriggers === undefined ? {} : { verifyTriggers }),
      ...(strictWorkflows === undefined ? {} : { strictWorkflows }),
      ...(allowedWorkflows === undefined ? {} : { allowedWorkflows }),
      ...(repoSize === undefined ? {} : { repoSize }),
      ...(movedIn === undefined ? {} : { movedIn }),
      ...(upgradeHeld === undefined ? {} : { upgradeHeld }),
      ...(laid === undefined ? {} : { laid }),
      ...(guide === undefined ? {} : { guide }),
      ...(skills === undefined ? {} : { skills: strings(skills) }),
      ...(proofsOff === undefined ? {} : { proofsOff }),
    },
  };
}

function writeLock(dir: string, lock: Omit<KitLock, 'schema' | 'files'>, stamps: readonly Stamp[]): void {
  const files = Object.fromEntries(stamps.map((s) => [s.path, sha256(s.body)]).toSorted(([a = ''], [b = '']) => (a < b ? -1 : 1)));
  writeFileSync(join(dir, LOCK), `${JSON.stringify({ schema: LOCK_SCHEMA, ...lock, files }, null, 2)}\n`);
}
function write(dir: string, s: Stamp): void {
  const p = join(dir, s.path);
  mkdirSync(dirname(p), { recursive: true });
  const text = s.section && existsSync(p) ? readFileSync(p, 'utf8') : null, at = text === null ? null : sectionAt(text);
  if (text === null) writeFileSync(p, s.body);
  else writeFileSync(p, at ? text.slice(0, at[0]) + s.body + text.slice(at[1]) : `${text.trimEnd()}\n\n${s.body}\n`);
  if (s.mode !== undefined) chmodSync(p, s.mode);
}
const HOME_PATH_RE = /(?:^|\/)(?:home|Users)\/[A-Za-z0-9._-]+/;
/** The kit's sibling checkout names, newest first: siso-bedrock was renamed siso-ecosystem in v2.0.0 (audit D3). */
const SIBLING_KITS = ['siso-ecosystem', 'siso-bedrock'] as const;
const LOCAL_KIT_FILE = join('.siso', 'kit-root.local');
/** Never leak developer machine home paths (/home/<user>/... or /Users/<user>/...) into committed kit.lock. */
function portableKitRef(dir: string, target: string): string {
  const rel = relative(resolve(dir), resolve(target)).split('\\').join('/');
  if (rel && !HOME_PATH_RE.test(rel) && !isAbsolute(rel) && (!rel.startsWith('..') || SIBLING_KITS.some((k) => rel === `../${k}`))) return rel;
  return '.bedrock';
}
function writeLocalKitRoot(dir: string, target: string): void {
  const p = join(dir, LOCAL_KIT_FILE);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${resolve(target)}\n`);
}
/** HEAD of `dir` when it is its own git checkout (the launcher pins the same thing), else ''. */
const gitHead = (dir: string): string => {
  const read = gitHeadOf(dir); // from git's own files, so a stamp starts no process
  if (read !== null && /^[0-9a-f]{40}$/.test(read)) return read;
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(dir)) return '';
  const r = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 && /^[0-9a-f]{40}$/.test(r.stdout.trim()) ? r.stdout.trim() : '';
};

export interface InitOptions {
  readonly git?: boolean; readonly bedrock?: string;
  readonly starter?: { readonly test: string; readonly exports: Readonly<Record<string, string>> };
}
const validEntries = (protectedPaths: unknown): protectedPaths is readonly string[] =>
  Array.isArray(protectedPaths) && protectedPaths.every(isProtectedPath);
export function init(dir: string, params: KitParams, opts: InitOptions = {}): string[] {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(params.name)) throw new Error(`name '${params.name}' must be lowercase letters, digits and dashes`);
  if (existsSync(join(dir, LOCK))) throw new Error(`${LOCK} already exists: use siso-kit sync`);
  if (params.ciMode !== undefined && (!isCiMode(params.ciMode) || params.verifyTriggers !== undefined)) {
    throw new Error('invalid ciMode or conflicting triggers');
  }
  if (params.verifyTriggers !== undefined && params.verifyTriggers !== 'push-only') throw new Error('invalid verifyTriggers (expected push-only)');
  if (params.strictWorkflows !== undefined && typeof params.strictWorkflows !== 'boolean') throw new Error('invalid strictWorkflows (expected boolean)');
  if (params.allowedWorkflows !== undefined && !validEntries(params.allowedWorkflows)) throw new Error('invalid allowedWorkflows');
  if (params.repoSize !== undefined && !validRepoSize(params.repoSize)) throw new Error('repoSize needs positive integer bytes and a non-empty reason');
  if (params.movedIn !== undefined && !validMovedIn(params.movedIn)) throw new Error(movedInProblem(params.movedIn) ?? '');
  if (params.proofsOff !== undefined && !validReason(params.proofsOff)) throw new Error('proofsOff needs a reason (a non-empty string)');
  const badSkills = params.skills === undefined ? null : skillsProblem(KIT_ROOT, params.skills);
  if (badSkills !== null) throw new Error(badSkills);
  const badPath = (params.protectedPaths ?? []).find((x): boolean => !isProtectedPath(x));
  if (badPath !== undefined) throw new Error(`protected path '${badPath}' must be repo-relative ("db/migrations/"): no leading /, .., spaces or #`);
  const bedrock = opts.bedrock ?? KIT_ROOT;
  const bedrockRef = gitHead(bedrock);
  mkdirSync(dir, { recursive: true });
  // Adopt existing application roots before taking ownership of gates.config.json. Sync re-renders them from the lock.
  const config = join(dir, 'gates.config.json');
  const prior = existsSync(config) ? parseJson(readFileSync(config, 'utf8')) : {};
  if (!isRecord(prior)) throw new Error('gates.config.json must be an object');
  const { prodEntrypoints: entries = [] } = prior;
  if (!validEntries(entries) || !validEntries(params.prodEntrypoints ?? [])) throw new Error('invalid prodEntrypoints');
  const roots = [...new Set([...entries, ...(params.prodEntrypoints ?? [])])];
  const proofs = params.proofsOff !== undefined || existsSync(join(dir, PROOFS)) ? {} : { proofsOff: NO_PROOFS_YET };
  const laid = laidAtInit(dir), guide = join(dir, 'AGENTS.md'), mine = existsSync(guide) && readFileSync(guide, 'utf8').trim() !== '';
  const stamp: KitParams = { ...params, ...(roots.length ? { prodEntrypoints: roots } : {}),
    ...(laid ? { laid } : {}), ...(mine ? { guide: 'own' } : {}), ...proofs };
  const kit = kitFiles(stamp, bedrockRef);
  for (const s of kit) write(dir, s);
  const seeded = seedFiles(params.name, opts.starter, params.movedIn).filter((s) => !existsSync(join(dir, s.path)));
  for (const s of seeded) write(dir, s);
  const portableRoot = portableKitRef(dir, KIT_ROOT);
  const portableBedrock = HOME_PATH_RE.test(bedrock) || isAbsolute(bedrock) ? portableKitRef(dir, bedrock) : bedrock;
  writeLock(dir, { kitVersion: kitVersion(), kitRoot: portableRoot, bedrock: portableBedrock, bedrockRef, params: stamp }, kit);
  writeLocalKitRoot(dir, KIT_ROOT);
  const inRepo = (): boolean => spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).status === 0;
  if (opts.git !== false && !inRepo()) spawnSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
  return [...kit, ...seeded].map((s) => s.path).concat(LOCK);
}

/** The folders the kit stamps files into: the only places a sync deletes a file the kit stopped shipping. */
const KIT_DIRS = /^\.(agents|claude|github)\//;
/** `removed`: files the old lock stamped that this kit no longer ships, deleted as stamped. `left`: such files that are
 *  edited, outside the kit's folders or reached through a link, which stay as the repo's own (even with force). */
export interface SyncReport {
  readonly updated: string[]; readonly unchanged: string[]; readonly kept: string[]; readonly removed: string[]; readonly left: string[];
  /** The repo's own files that named the previous engine commit and now name this one. */
  readonly repinned: string[];
}
/** Replace the engine commit `from` with `to` in the repo's own workflows and bedrock.pin: one upgrade, one command. */
function repin(dir: string, from: string, to: string, owned: ReadonlySet<string>): string[] {
  if (from === to || !/^[0-9a-f]{40}$/.test(from)) return [];
  return repoFiles(dir).filter((f) => {
    const p = join(dir, f);
    if (owned.has(f) || !(f === 'bedrock.pin' || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)) || !lstatSync(p).isFile()) return false;
    const text = readFileSync(p, 'utf8');
    if (!text.includes(from)) return false;
    writeFileSync(p, text.replaceAll(from, to));
    return true;
  });
}
export function sync(dir: string, force = false, skills?: readonly string[], laid?: LaidPin, upgradeHeld?: boolean): SyncReport {
  const current = readLock(dir);
  if (typeof current === 'string') throw new Error(current);
  const badSkills = skills === undefined ? null : skillsProblem(KIT_ROOT, skills);
  if (badSkills !== null) throw new Error(badSkills);
  const { upgradeHeld: had, ...rest } = current.params, listed = upgradeHeld ?? had === true;
  const lock = { ...current, params: { ...rest, ...(listed ? { upgradeHeld: true as const } : {}), ...(skills ? { skills } : {}), ...(laid ? { laid } : {}) } };
  const report: SyncReport = { updated: [], unchanged: [], kept: [], removed: [], left: [], repinned: [] };
  // sync re-pins: the stamped launcher refuses any kit whose commit is not kit.lock's bedrockRef, so keeping in step records this kit's HEAD.
  const bedrockRef = gitHead(KIT_ROOT) || lock.bedrockRef;
  const kit = kitFiles(lock.params, bedrockRef);
  for (const s of kit) {
    const text = onDisk(dir, s), have = text === null ? null : sha256(text);
    if (have === sha256(s.body)) report.unchanged.push(s.path);
    else if (have !== null && have !== lock.files[s.path] && !force) report.kept.push(s.path);
    else { write(dir, s); report.updated.push(s.path); }
  }
  const shipped = new Set(kit.map((s) => s.path.toLowerCase())); // a case-only rename is the same file on macOS
  const top = realpathSync(dir);
  for (const [path, hash] of Object.entries(lock.files)) {
    const p = join(dir, path);
    if (shipped.has(path.toLowerCase()) || !existsSync(p) || !lstatSync(p).isFile()) continue;
    // The kit's to delete: a key as the kit writes it, in the kit's own folders, reached through no link, with the bytes it stamped.
    const stamped = KIT_DIRS.test(path) && posix.normalize(path) === path && realpathSync(p) === join(top, path);
    if (stamped && sha256(readFileSync(p)) === hash) { unlinkSync(p); report.removed.push(path); }
    else report.left.push(path);
  }
  // A sibling kitRoot hint (../siso-ecosystem) survives a sync run from a kit elsewhere (a worktree, the kit store): the
  // launcher finds the pinned commit by search either way, so the lock line does not churn with whoever ran the sync.
  const here = portableKitRef(dir, KIT_ROOT);
  const portableRoot = here === '.bedrock' && SIBLING_KITS.some((k) => lock.kitRoot === `../${k}`) ? lock.kitRoot : here;
  const rawBedrock = HOME_PATH_RE.test(lock.bedrock) || isAbsolute(lock.bedrock) ? portableKitRef(dir, lock.bedrock) : lock.bedrock;
  const portableBedrock = rawBedrock === '../siso-bedrock' && portableRoot === '../siso-ecosystem' ? '../siso-ecosystem' : rawBedrock;
  // A repo with no proof list gets the reason on record (doctor lists it) instead of a prove step that passes on nothing.
  const params = lock.params.proofsOff === undefined && !existsSync(join(dir, PROOFS)) ? { ...lock.params, proofsOff: NO_PROOFS_YET } : lock.params;
  writeLock(dir, { kitVersion: kitVersion(), kitRoot: portableRoot, bedrock: portableBedrock, bedrockRef, params }, kit);
  report.repinned.push(...repin(dir, lock.bedrockRef, bedrockRef, new Set(kit.map((s) => s.path))));
  if (process.env['SISO_KIT_NO_LOCAL_LOCATOR'] !== '1') writeLocalKitRoot(dir, KIT_ROOT);
  return report;
}

const firstDiffLine = (a: string, b: string): number => {
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i + 1;
  return 1;
};
const lineOf = (text: string, needle: string): number => { const i = text.split('\n').findIndex((l) => l.includes(needle)); return i < 0 ? 1 : i + 1; };

/** What this repo has switched off, with the reason on record: doctor prints these on every run, so none is silent. */
export function switchedOff(dir: string, lock: KitLock): string[] {
  const off = lock.params.proofsOff;
  if (off === undefined) return [];
  if (existsSync(join(dir, PROOFS))) return [`params.proofsOff is set but ${PROOFS} exists, so prove runs it; delete proofsOff from ${LOCK}`];
  return [`prove, 0 features proven (${LOCK} params.proofsOff): ${off}`];
}
/** The kit files against their canonical render, and kit.lock against the canonical hashes (the anti-forgery check). */
export function kitFindings(dir: string, lock: KitLock): Finding[] {
  const out: Finding[] = [];
  const lockText = readFileSync(join(dir, LOCK), 'utf8');
  const kit = kitFiles(lock.params, lock.bedrockRef);
  if (lock.kitVersion !== kitVersion()) out.push(finding('kit/stale', LOCK, lineOf(lockText, '"kitVersion"'), `stamped by kit ${lock.kitVersion}; this kit is ${kitVersion()}.`, 'run node .agents/siso-kit.ts sync . and commit the result.'));
  if (lock.params.proofsOff === undefined && !existsSync(join(dir, PROOFS))) {
    out.push(finding('kit/proofs-none', LOCK, 1, `no ${PROOFS} and no params.proofsOff: prove fails.`, 'list features, or say why not in proofsOff.'));
  }
  for (const s of kit) {
    const want = sha256(s.body);
    const have = onDisk(dir, s);
    if (have === null) out.push(finding('kit/missing', s.path, 1,
      `${s.section ? `the kit's section of ${s.path}` : s.path} is kit-owned and missing.`, 'run node .agents/siso-kit.ts sync .'));
    else if (sha256(have) !== want) {
      const above = s.section ? readFileSync(join(dir, s.path), 'utf8').split(SECTION.open)[0]?.split('\n').length ?? 1 : 1;
      out.push(finding('kit/drift', s.path, above - 1 + firstDiffLine(have, s.body),
        `${s.path} differs from the kit's canonical body (first at this line).`,
        'kit-owned files change in the kit, then sync; run node .agents/siso-kit.ts sync . --force to restore it.'));
    }
    if (lock.files[s.path] !== want) {
      out.push(finding('kit/lock-forged', LOCK, lineOf(lockText, `"${s.path}"`), `${LOCK} records ${lock.files[s.path]?.slice(0, 12) ?? 'nothing'}… for ${s.path}; the kit's canonical body hashes to ${want.slice(0, 12)}….`, 'kit.lock is written by the kit only: restore it with sync; a hand-written hash is the second half of the two-edit forgery.'));
    }
  }
  const owned = new Set(kit.map((s) => s.path));
  if (existsSync(join(dir, 'agent-kit.lock'))) {
    out.push(finding('kit/copied-skills', 'agent-kit.lock', 1, 'agent-kit.lock pins copied skill files; the kit no longer copies skills.', 'delete agent-kit.lock and every file it lists, then name the skills you use: node .agents/siso-kit.ts sync . --skills a,b'));
  }
  for (const k of Object.keys(lock.files)) if (!owned.has(k)) out.push(finding('kit/lock-extra', LOCK, lineOf(lockText, `"${k}"`), `${LOCK} lists ${k}, which the kit does not own.`, 'remove it with sync.'));
  const filesInRepo = repoFiles(dir);
  for (const f of filesInRepo) {
    if (!(f.startsWith('.agents/') || f.startsWith('.claude/')) || owned.has(f)) continue;
    out.push(finding('kit/unowned-plane-file', f, 1, `${f} sits in the enforcement plane, which gates do not scan, but the kit does not own it.`, 'move it out of .agents/ and .claude/, or add it to the kit.'));
  }
  if (lock.params.strictWorkflows === true) {
    const allowedWf = new Set<string>(owned);
    for (const entry of lock.params.allowedWorkflows ?? []) {
      allowedWf.add(entry.startsWith('.github/') ? entry : `.github/workflows/${entry}`);
    }
    for (const f of filesInRepo) {
      const isWf = /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f);
      const isAction = f.startsWith('.github/actions/');
      if ((isWf || isAction) && !allowedWf.has(f)) {
        const msg = `${f} is outside kit.lock and params.allowedWorkflows while params.strictWorkflows is true.`;
        const fix = 'remove the unowned workflow/action or declare it explicitly in kit.lock params.allowedWorkflows under owner review.';
        out.push(finding('kit/workflow-unowned', f, 1, msg, fix));
      }
    }
  }
  return out;
}

const semverOf = (v: string): readonly [number, number, number] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
/** Why a kit.lock stamped by kit `stamped` is too old for kit `current` (major differs, or minor >1 behind); null when fresh enough. */
export function minorDrift(stamped: string, current: string): string | null {
  const a = semverOf(stamped), b = semverOf(current);
  if (a === null) return `kit.lock kitVersion "${stamped}" is not major.minor.patch`;
  if (b === null) return null;
  if (a[0] !== b[0]) return `major drift: stamped by kit ${stamped}, this kit is ${current}`;
  if (b[1] - a[1] > 1) return `minor drift: stamped by kit ${stamped}, this kit is ${current} (${b[1] - a[1]} minors behind, limit 1)`;
  return null;
}
/** Where the upstream kit's version comes from: an explicit option, the environment, or a sibling checkout. */
export interface UpstreamOptions {
  readonly upstreamVersion?: string;
  readonly upstreamRef?: string;
  readonly env?: NodeJS.ProcessEnv;
}
export interface Upstream { readonly version: string; readonly ref: string; readonly source: string }
const newer = (a: string, b: string): boolean => {
  const x = semverOf(a), y = semverOf(b);
  if (x === null) return false;
  if (y === null) return true;
  return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0;
};
/** Use an independent release or sibling checkout when checking a pinned kit. */
export function resolveUpstream(dir: string, opts: UpstreamOptions = {}): Upstream {
  const env = opts.env ?? process.env;
  const refOf = (fallback: string): string => opts.upstreamRef ?? env['SISO_UPSTREAM_REF'] ?? fallback;
  if (opts.upstreamVersion !== undefined) return { version: opts.upstreamVersion, ref: refOf(''), source: 'upstreamVersion option' };
  const fromEnv = env['SISO_UPSTREAM_VERSION'];
  if (fromEnv !== undefined && fromEnv !== '') return { version: fromEnv, ref: refOf(''), source: '$SISO_UPSTREAM_VERSION' };
  let best: Upstream = { version: kitVersion(), ref: refOf(''), source: `the running kit (${KIT_ROOT})` };
  for (const name of SIBLING_KITS) {
    const sib = resolve(dir, '..', name);
    const pkg = readJsonOrNull(join(sib, 'package.json'));
    const v = isRecord(pkg) && typeof pkg['version'] === 'string' ? pkg['version'] : null;
    if (v !== null && newer(v, best.version)) best = { version: v, ref: refOf(existsSync(join(sib, '.git')) ? gitHead(sib) : ''), source: `../${name}` };
  }
  return best;
}

const DRIFT_RULE: Readonly<Record<string, string>> = {
  LOCK_ABSOLUTE_PATH: 'kit/lock-absolute-path',
  LOCK_INVALID: 'kit/lock-invalid',
  LOCK_BAD_VERSION: 'kit/stale-minor',
  UPSTREAM_BAD_VERSION: 'kit/upstream-invalid',
};
/** Report major drift, more than one minor of lag, and machine-local locks. */
export function staleMinorFindings(dir: string, lock: KitLock, opts: UpstreamOptions = {}): Finding[] {
  const text = readFileSync(join(dir, LOCK), 'utf8');
  const raw: unknown = readJsonOrNull(join(dir, LOCK));
  const up = resolveUpstream(dir, opts);
  const out: Finding[] = [];
  const syncFix = 'run siso-kit sync . (node .agents/siso-kit.ts sync .) and commit the result.';
  for (const f of checkDrift(raw, { version: up.version, ref: up.ref, graduated: [] }).findings) {
    if (f.severity !== 'hard') continue;
    const rule = DRIFT_RULE[f.code] ?? 'kit/stale-minor';
    const at = f.code === 'LOCK_ABSOLUTE_PATH' ? (f.subject.replace(/^kit\.lock:/, '').split(/[.[]/)[0] ?? '') : 'kitVersion';
    const isDrift = f.code === 'MINOR_DRIFT' || f.code === 'MAJOR_BEHIND' || f.code === 'MAJOR_AHEAD';
    const why = isDrift ? minorDrift(lock.kitVersion, up.version) ?? f.message : f.message;
    const fix = f.code === 'LOCK_ABSOLUTE_PATH' ? `kit.lock must be portable: re-stamp with ${syncFix}` : syncFix;
    const subj = f.subject === 'kit.lock' ? '' : `${f.subject} `;
    out.push(finding(rule, LOCK, lineOf(text, `"${at}"`), `${f.code}: ${subj}${why} (upstream ${up.version} from ${up.source}).`, fix));
  }
  return out;
}

function lawFindings(dir: string, files?: readonly string[], sizes?: ReadonlyMap<string, number>): Finding[] {
  return checkLaws(dir, files ?? repoFiles(dir), sizes).map((l) => {
    const { law, message } = l;
    const file = /^(\S+) (?:is|does not)/.exec(message)?.[1] ?? (law === 'no-submodules' ? '.gitmodules' : law === 'tz-utc' ? '.github/workflows' : '.');
    return finding(`law/${law}`, file, 1, message, 'see the five federated laws in AGENTS.md.', 'packages/kit/laws.ts (siso-bedrock)');
  });
}

/** A spawnSync result, narrowed to what K0 (ran-or-null) reads. */
interface ToolRun {
  readonly error?: Error | undefined;
  readonly signal: NodeJS.Signals | null;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
const REBUILD_FIX = 'run `npm rebuild @ast-grep/cli` (or `npm ci` on this platform: a node_modules installed on another OS or CPU holds '
  + 'the wrong native binary) in the kit checkout, then rerun.';
const OXLINT_FIX = 'run `npm ci` in the kit checkout on this platform (oxlint loads a per-platform native binding; a node_modules copied '
  + 'from another OS or CPU has none), then rerun.';
const brief = (text: string): string => text.trim().split('\n').slice(0, 3).join(' | ').slice(0, 300);
/** Unexpected tool exits are hard failures even if no findings were printed. */
function toolCrash(tool: string, r: ToolRun, okCodes: readonly number[]): string | null {
  if (r.error !== undefined) {
    const code = Reflect.get(r.error, 'code');
    return `${tool} did not run: spawn failed (${typeof code === 'string' ? code : r.error.name}: ${r.error.message})`;
  }
  if (r.signal !== null) return `${tool} was killed by ${r.signal}`;
  if (r.status === null) return `${tool} exited with no status`;
  if (!okCodes.includes(r.status)) {
    const detail = brief(`${r.stderr}${r.stdout}`);
    return `${tool} exited ${r.status}${detail ? `: ${detail}` : ' with no output'}`;
  }
  return null;
}

function runToolAsync(cmd: string, args: readonly string[], cwd: string): Promise<ToolRun> {
  return new Promise((done) => {
    const child = spawn(cmd, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let settled = false;
    const finish = (r: ToolRun): void => { if (!settled) { settled = true; done(r); } };
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (error) => finish({ error, signal: null, status: null, stdout: '', stderr: '' }));
    child.on('close', (status, signal) => finish({
      signal, status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

function astGrepArgs(exclude: readonly string[]): string[] {
  return ['scan', '-c', join(KIT_ROOT, 'sgconfig.yml'), '--json=compact', ...exclude.flatMap((g) => ['--globs', `!${g}`]), '.'];
}
function parseAstGrep(r: ToolRun): Finding[] {
  const failed = (why: string): Finding[] => [finding('tool/failed', '.', 1, `${why}. A scan that did not run is red, never 0 findings.`, REBUILD_FIX)];
  const crash = toolCrash('ast-grep', r, [0, 1]);
  if (crash !== null) return failed(crash);
  let parsed: unknown;
  try { parsed = parseJson(r.stdout); } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return failed(`ast-grep exited ${String(r.status)} without a JSON match list (${errMsg}; stderr: ${brief(r.stderr) || 'empty'})`);
  }
  if (!Array.isArray(parsed)) {
    return failed(`ast-grep exited ${String(r.status)} with non-array JSON (stderr: ${brief(r.stderr) || 'empty'})`);
  }
  if (r.status === 1 && parsed.length === 0) return failed(`ast-grep exited 1 with an empty match list (stderr: ${brief(r.stderr) || 'empty'})`);
  return parsed.filter(isRecord).map((m) => {
    const range = isRecord(m['range']) && isRecord(m['range']['start']) ? m['range']['start'] : {};
    const id = String(m['ruleId']);
    const note = typeof m['note'] === 'string' ? m['note'] : '';
    return {
      gate: 'ast-grep', rule: `ast-grep/${id}`, file: String(m['file']).replace(/^\.\//, ''),
      line: (typeof range['line'] === 'number' ? range['line'] : 0) + 1,
      message: String(m['message']), fix: note.replace(/^Fix:\s*/, '') || 'see the rule.', see: `packages/lint/ast-grep/rules/${id}.yml`,
      severity: m['severity'] === 'warning' || m['severity'] === 'hint' ? 'warn' : 'error', kind: 'safety',
    };
  });
}
/** An ast-grep exit of 1 needs a real match in the JSON output. */
export function astGrepFindings(dir: string, bedrock: string, exclude: readonly string[]): Finding[] {
  const bin = join(bedrock, 'node_modules', '.bin', 'ast-grep');
  if (!existsSync(bin)) {
    return [finding('tool/missing', '.', 1, `ast-grep is not installed at ${bin}: missing tool is red.`,
      'run npm ci in the kit checkout (siso-ecosystem).')];
  }
  return parseAstGrep(spawnSync(bin, astGrepArgs(exclude), { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}
async function astGrepFindingsAsync(dir: string, bedrock: string, exclude: readonly string[]): Promise<Finding[]> {
  const bin = join(bedrock, 'node_modules', '.bin', 'ast-grep');
  if (!existsSync(bin)) {
    return [finding('tool/missing', '.', 1, `ast-grep is not installed at ${bin}: missing tool is red.`,
      'run npm ci in the kit checkout (siso-ecosystem).')];
  }
  return parseAstGrep(await runToolAsync(bin, astGrepArgs(exclude), dir));
}

export interface DoctorOptions extends UpstreamOptions {
  readonly today?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Where the kit's tools (node_modules/.bin/ast-grep, oxlint) live; the running kit by default. */
  readonly toolRoot?: string;
  /** Releases to hold an arrived folder against; Bedrock's own list by default, and the command line takes no other. */
  readonly releases?: readonly Releases[];
}
/** The gate id an ast-grep or oxlint finding is also reported under: the gates engine runs the kit's ast-grep rules and
 *  owns six oxlint rules (lint-owners), so `verify` sees each of those twice. */
const twinOf = (rule: string): string => (rule.startsWith('ast-grep/') ? astGrepOwner(rule.slice('ast-grep/'.length))
  : rule.startsWith('lint/') ? oxOwner(rule.slice('lint/'.length)) : undefined) ?? rule;
/** One finding per issue: an exact repeat goes, and an ast-grep match its gate also reported on that file:line folds into
 *  the one that stands (an error over a warning), whose message names the other rule. Only the second report goes. */
export function foldTwins(found: readonly Finding[]): Finding[] {
  const kept = new Map<string, Finding>();
  for (const f of found) {
    const k = `${f.file}:${f.line}:${twinOf(f.rule)}`;
    const had = kept.get(k);
    if (had === undefined) kept.set(k, f);
    else if (had.rule !== f.rule) {
      const [stand, folded] = had.severity !== 'error' && f.severity === 'error' ? [f, had] : [had, f];
      kept.set(k, { ...stand, message: `${stand.message} (also ${folded.rule})` });
    }
  }
  return [...kept.values()];
}
/** Every finding, before the held list and before twins are folded. */
async function rawFindings(dir: string, opts: DoctorOptions, laid: Laid): Promise<Finding[]> {
  const env = opts.env ?? process.env;
  const today = opts.today ?? env["SISO_TODAY"] ?? new Date().toISOString().slice(0, 10);
  const bedrock = opts.toolRoot ?? KIT_ROOT;
  const cfg = readJsonOrNull(join(dir, "gates.config.json"));
  const excludes = isRecord(cfg) ? strings(cfg["exclude"]) : [...EXCLUDE];
  const sgP = join(bedrock, 'sgconfig.yml'), stdSg = existsSync(sgP) && readFileSync(sgP, 'utf8').includes('- packages/lint/ast-grep/rules');
  const canUnify = bedrock === KIT_ROOT && stdSg && existsSync(join(dir, '.git')) && !existsSync(join(dir, '.ignore')) && !existsSync(join(dir, '.rgignore'));
  const v2Task = runV2({ repo: dir, today, env, includeKitAstGrep: canUnify, runFastScar: (file) => runFastScar(dir, file) });
  const sgTask = canUnify ? Promise.resolve<Finding[] | null>(null) : astGrepFindingsAsync(dir, bedrock, excludes);
  const goldCfg = readGoldConfig(dir);
  const hasGold = Boolean(goldCfg.sql || goldCfg.ci || goldCfg.api || goldCfg.ui || goldCfg.csp?.length);
  // Defer start by a microtask so v2Task and sgTask kick off before synchronous SQL checks inside runGoldGate.
  const goldTask = hasGold ? Promise.resolve().then(() => runGoldGate(dir, { today, env })) : Promise.resolve(null);
  const out: Finding[] = [];
  const lock = readLock(dir);
  if (typeof lock === "string") out.push(finding("kit/lock-invalid", LOCK, 1, lock, "stamp with node <siso-bedrock>/bin/siso-kit.ts init, or restore kit.lock with sync."));
  else out.push(...kitFindings(dir, lock), ...staleMinorFindings(dir, lock, { ...opts, env }));
  // A lock with no owners records the kit's own stand-in team, and kit/drift keeps CODEOWNERS equal to that render:
  // siso-locks still reports the placeholder; doctor does not fail a fresh stamp for the stand-in it was asked to write.
  out.push(...checkLocks(dir, { allowKitPlaceholderOwners: typeof lock !== 'string' && lock.params.owners.length === 0 }));
  const [v2, sg, gr] = await Promise.all([v2Task, sgTask, goldTask]);
  out.push(...lawFindings(dir, v2.allVisible, v2.sizes), ...tsconfigProblems(dir, v2.allVisible));
  for (const hit of v2.lexJsFiles) {
    if (/\.(?:ts|mts|js|mjs)$/.test(hit.file) && !hit.file.startsWith(".agents/")) {
      out.push(finding("kit/one-lexer", hit.file, hit.line, `${hit.file} defines a lexer.`, "use siso-bedrock's packages/scan; never a copy."));
    }
  }
  for (const f of v2.allVisible) {
    if (v2.scannedSet.has(f) || !/\.(?:ts|mts|js|mjs)$/.test(f) || f.startsWith(".agents/")) continue;
    const text = readFileSync(join(dir, f), "utf8");
    if (/^\s*export\s+(?:async\s+)?function\s+lexJs\b/m.test(text)) out.push(finding("kit/one-lexer", f, lineOf(text, "lexJs"), `${f} defines a lexer.`, "use siso-bedrock's packages/scan; never a copy."));
  }
  const goldFiles = existsSync(join(dir, '.git')) ? v2.allVisible
    : v2.allVisible.filter((f) => !/(?:^|\/)(?:\.siso|\.bedrock|coverage)\//.test(f));
  out.push(...v2.findings, ...(sg ?? v2.kitAstGrep), ...runStaticGoldChecks(dir, today, goldFiles),
    ...goldNotConfigured(dir, v2.allVisible.filter((f) => !laid.given(f))));
  if (gr !== null) {
    out.push(...gr.findings, ...gr.problems.map((p) => finding(
      'gold/tool-problem', 'gates.config.json', 1, p, 'install required Wave-1 binary or fix gold config.', 'packages/kit/gold-gate.ts',
    )));
  }
  return out;
}
export interface DoctorReport {
  readonly findings: Finding[]; readonly held: number; readonly beside: string; readonly heldLines: readonly string[];
  /** What a generator laid here, and the findings left out because of it (packages/gates/laid.ts). */
  readonly laid: Laid; readonly notOurs: readonly Finding[];
  /** The same for code that arrived from a release (packages/gates/arrived.ts). */
  readonly arrived: Arrived; readonly arrivedLine: string;
}
const arrivedIn = (dir: string, opts: DoctorOptions): Arrived =>
  readArrived(dir, { toolRoot: opts.toolRoot ?? KIT_ROOT, ...(opts.releases ? { releases: opts.releases } : {}) });
/** Who wrote this file is not this repo: laid by a generator, or a release's own. */
const withArrived = (laid: Laid, arrived: Arrived): Laid => ({ ...laid, given: (f) => laid.given(f) || arrived.given(f) });
/** A check's findings without what the arrived release already had: the same check runs over the release as published. */
async function lessArrived<T extends Finding>(
  arrived: Arrived, findings: readonly T[], check: (dir: string) => readonly Finding[] | Promise<readonly Finding[]>,
): Promise<{ readonly own: readonly T[]; readonly out: readonly T[] }> {
  const base = arrived.lay();
  try { return arrived.split(findings, base ? { dir: base.dir, findings: await check(base.dir) } : undefined); } finally { base?.done(); }
}
/** Type errors of the arrived folder, which the repo's own tsconfig need not read. */
function typesOfArrived(dir: string, arrived: Arrived, bedrock: string): Finding[] {
  if (arrived.release === null) return [];
  const base = arrived.lay();
  try {
    let crashed: Finding[] = [];
    const found = arrivedTypes(dir, arrived, repoFiles(dir), base?.dir ?? null, join(bedrock, 'node_modules', '@types'), (cwd, config) => {
      const r = typecheck(cwd, bedrock, config);
      crashed = r.findings.filter((f) => f.rule === 'typecheck/failed' || f.rule === 'tool/missing');
      return r.findings;
    });
    return [...found, ...crashed];
  } finally { base?.done(); }
}
/** This repo's own findings, before the upgrade list: nothing a generator or a release laid, nothing a moved-in folder holds. */
async function ownFindings(dir: string, opts: DoctorOptions) {
  const laid = readLaid(dir), arrived = arrivedIn(dir, opts), mine = laid.split(await rawFindings(dir, opts, withArrived(laid, arrived)));
  const came = await lessArrived(arrived, mine.own, (base) => rawFindings(base, opts, withArrived(readLaid(base), arrivedIn(base, opts))));
  return { laid, arrived, mine, came, old: applyHeld(dir, came.own) };
}
/** Doctor without the findings on files a generator laid, and with the moved-in folders' held findings taken out and counted (packages/gates/held.ts). */
export async function doctorReport(dir: string, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const { laid, arrived, mine, came, old } = await ownFindings(dir, opts), types = typesOfArrived(dir, arrived, opts.toolRoot ?? KIT_ROOT);
  const upgrade = applyUpgradeHeld(dir, old.findings), held = old.held + upgrade.held;
  const findings = foldTwins([...laid.problems, ...arrived.problems, ...upgrade.findings, ...old.problems, ...upgrade.problems, ...types])
    .toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { findings, held, beside: held ? `, ${held} held and not counted` : '', heldLines: [...old.lines, ...upgrade.lines], laid,
    notOurs: foldTwins(mine.out), arrived, arrivedLine: arrived.line(foldTwins(came.out)) };
}
export const doctor = async (dir: string, opts: DoctorOptions = {}): Promise<Finding[]> => (await doctorReport(dir, opts)).findings;

function typecheckCmd(dir: string, bedrock: string, config = join(dir, 'tsconfig.json')): { cmd: string; args: string[]; label: string } | null {
  const typeRoots = existsSync(join(dir, 'node_modules', '@types', 'node')) ? [] : ['--typeRoots', join(bedrock, 'node_modules', '@types')];
  const native = nativeTsc(dir, bedrock);
  if (native) {
    // A config written for one question keeps its own build info beside it, and never the repo's.
    const info = config === join(dir, 'tsconfig.json') ? join(dir, '.out', 'tsgo.tsbuildinfo') : `${config}.tsbuildinfo`;
    return { cmd: native, label: basename(native), args: ['--noEmit', '--pretty', 'false', '--incremental',
      '--tsBuildInfoFile', info, '-p', config, ...typeRoots] };
  }
  const tsc = [join(dir, 'node_modules', 'typescript', 'bin', 'tsc'), join(bedrock, 'node_modules', 'typescript', 'bin', 'tsc')].find((p) => existsSync(p));
  return tsc ? { cmd: process.execPath, label: 'tsc', args: [tsc, '--noEmit', '--pretty', 'false', '-p', config, ...typeRoots] } : null;
}
function parseTypecheck(dir: string, label: string, r: ToolRun): { ok: boolean; findings: Finding[] } {
  const findings: Finding[] = [];
  for (const m of `${r.stdout}${r.stderr}`.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/gm)) {
    findings.push({ gate: 'typecheck', rule: `typecheck/${m[3] ?? 'TS'}`, file: relative(dir, resolve(dir, m[1] ?? '.')), line: Number(m[2]),
      message: m[4] ?? '', fix: 'fix the type error; the stamped tsconfig is strict on purpose.', see: 'tsconfig.json', severity: 'error', kind: 'safety' });
  }
  if (r.status !== 0 && findings.length === 0) {
    findings.push(finding('typecheck/failed', 'tsconfig.json', 1, `${label} exited ${String(r.status)}: ${brief(`${r.stdout}${r.stderr}`)}`, 'run npm run typecheck to see why.'));
  }
  return { ok: r.status === 0, findings };
}
export function typecheck(dir: string, bedrock: string, config?: string): { ok: boolean; findings: Finding[] } {
  const spec = typecheckCmd(dir, bedrock, config);
  if (!spec) {
    return { ok: false, findings: [finding('tool/missing', 'tsconfig.json', 1,
      'TypeScript is not installed in the repo or in siso-bedrock.', 'run npm ci.')] };
  }
  return parseTypecheck(dir, spec.label, spawnSync(spec.cmd, spec.args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}
async function typecheckAsync(dir: string, bedrock: string): Promise<{ ok: boolean; findings: Finding[] }> {
  const spec = typecheckCmd(dir, bedrock);
  if (!spec) {
    return { ok: false, findings: [finding('tool/missing', 'tsconfig.json', 1,
      'TypeScript is not installed in the repo or in siso-bedrock.', 'run npm ci.')] };
  }
  return parseTypecheck(dir, spec.label, await runToolAsync(spec.cmd, spec.args, dir));
}

function lintArgs(bedrock: string): string[] {
  return ['-c', join(bedrock, 'packages', 'lint', 'oxlint.json'), '--format', 'unix', '--ignore-pattern', '**/fixtures/**', '.'];
}
function parseLint(r: ToolRun): { ok: boolean; findings: Finding[] } {
  const failed = (why: string): { ok: boolean; findings: Finding[] } => ({
    ok: false, findings: [finding('tool/failed', 'package.json', 1, `${why}. A lint that did not run is red, never clean.`, OXLINT_FIX)],
  });
  const crash = toolCrash('oxlint', r, [0, 1]);
  if (crash !== null) return failed(crash);
  const text = `${r.stdout}${r.stderr}`;
  if (/Cannot find native binding|Cannot find module '@oxlint\/|failed to load native/i.test(text)) {
    return failed(`oxlint could not load its native binding: ${brief(text)}`);
  }
  const findings: Finding[] = [];
  for (const m of text.matchAll(/^(.+?):(\d+):\d+: (.*?)(?: \[(\w+)\/(\S+)\])?$/gm)) {
    findings.push({ gate: 'lint', rule: `lint/${m[5] ?? 'oxlint'}`, file: m[1] ?? '.', line: Number(m[2]), message: m[3] ?? '',
      fix: 'fix the lint finding; the kit lint config is strict on purpose.', see: 'packages/lint/oxlint.json',
      severity: m[4] === 'Warning' ? 'warn' : 'error', kind: 'safety' });
  }
  if (r.status !== 0 && findings.length === 0) return failed(`oxlint exited ${String(r.status)} with no finding it could name: ${brief(text) || 'no output'}`);
  return { ok: r.status === 0, findings };
}
/** Reject crashes and lint failures with no usable diagnostics. */
export function lint(dir: string, bedrock: string): { ok: boolean; findings: Finding[] } {
  const bin = join(bedrock, 'node_modules', '.bin', 'oxlint');
  if (!existsSync(bin)) {
    return { ok: false, findings: [finding('tool/missing', 'package.json', 1,
      'oxlint is not installed in the kit checkout.', 'run npm ci in the kit checkout (siso-ecosystem).')] };
  }
  return parseLint(spawnSync(bin, lintArgs(bedrock), { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}
async function lintAsync(dir: string, bedrock: string): Promise<{ ok: boolean; findings: Finding[] }> {
  const bin = join(bedrock, 'node_modules', '.bin', 'oxlint');
  if (!existsSync(bin)) {
    return { ok: false, findings: [finding('tool/missing', 'package.json', 1,
      'oxlint is not installed in the kit checkout.', 'run npm ci in the kit checkout (siso-ecosystem).')] };
  }
  return parseLint(await runToolAsync(bin, lintArgs(bedrock), dir));
}

/** Shell words of a script (quotes removed): enough to read the test args out of `... strict-test-assert . -- <args>`. */
function words(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}
function testArgs(dir: string): string[] {
  const pkg = readJsonOrNull(join(dir, 'package.json'));
  const script = isRecord(pkg) && isRecord(pkg['scripts']) && typeof pkg['scripts']['test'] === 'string' ? pkg['scripts']['test'] : '';
  const w = words(script);
  const dd = w.indexOf('--');
  return /strict-test-assert/.test(script) && dd >= 0 ? w.slice(dd + 1) : ['packages/**/*.test.ts'];
}
function runFastScar(dir: string, file: string): string | null {
  const result = runTests(dir, ['--test-timeout=15000', './' + file], 17_000);
  if (result.code === 0) return null;
  if (result.code === null) return 'runner timed out or could not finish';
  return /strict-test-assert: RED \(([\d ,a-z]+)\)/.exec(result.out)?.[1] ?? `exit ${result.code}`;
}
function runTests(dir: string, args: readonly string[], timeout = 0): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [join(KIT_ROOT, 'packages', 'teeth', 'strict-test-assert.ts'), '--', ...args], {
    cwd: dir, env: { ...childEnv(), TZ: 'UTC' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const REALITY_SEE = 'packages/truth/reality-gates.ts';
const EVERY_RUNS_SEE = 'packages/truth/bin/siso-every-test-runs.ts';
const toKitFinding = (f: RealityFinding): Finding =>
  finding(`reality/${f.gate}/${f.code}`, f.file, f.line, f.message, `see T4-REALITY in ${REALITY_SEE}; fix the cause, never the gate.`, REALITY_SEE);
/** Directories that hold application code: a repo with source here and no prodEntrypoints is not "library-only". */
const APP_ENTRY_DIRS = ['pillars', 'apps', 'src', 'bin'] as const;
const isProdSource = (f: string): boolean => /\.(?:ts|tsx|js|mjs)$/.test(f)
  && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f)
  && !/(?:^|\/)(?:fixtures|node_modules|\.out|scratch)\//.test(f);
/** Only libraries and explicit opt-outs can omit production entrypoints. */
function missingProdEntrypoints(dir: string, cfg: unknown, localCfg: unknown, laid: Laid): Finding[] {
  if ((isRecord(cfg) && cfg['allowNoProdEntrypoints'] === true) || (isRecord(localCfg) && localCfg['allowNoProdEntrypoints'] === true)) return [];
  const files = repoFiles(dir)
    .filter((f) => APP_ENTRY_DIRS.some((d) => f.startsWith(`${d}/`)) && isProdSource(f) && !laid.given(f));
  if (files.length === 0) return [];
  const shown = files.slice(0, 3).join(', ');
  const msg = `${files.length} production source file(s) (${shown}${files.length > 3 ? ', ...' : ''}) under ${APP_ENTRY_DIRS.join('/, ')}/ `
    + 'but no prodEntrypoints: T4-REALITY (stubs, test tiers, wire-reachability, every test runs) would scan nothing.';
  const fix = 'list the app entry files as "prodEntrypoints" in gates.local.json, or set "allowNoProdEntrypoints": true there for a library with no entry point.';
  return [finding('kit/missing-prod-entrypoints', 'gates.local.json', 1, msg, fix, REALITY_SEE)];
}
/** T4-REALITY for a stamped client repo: only when gates.config.json declares prodEntrypoints (stubs, test tiers, every test runs). */
export function runClientRealityChecks(dir: string, opts: DoctorOptions = {}): Finding[] {
  const cfg = readJsonOrNull(join(dir, 'gates.config.json'));
  const localCfg = readJsonOrNull(join(dir, 'gates.local.json'));
  const entrypoints = [...new Set([
    ...(isRecord(cfg) ? strings(cfg['prodEntrypoints']) : []),
    ...(isRecord(localCfg) ? strings(localCfg['prodEntrypoints']) : []),
  ])];
  if (entrypoints.length === 0) return missingProdEntrypoints(dir, cfg, localCfg, readLaid(dir));
  const env = opts.env ?? process.env;
  const today = opts.today ?? env['SISO_TODAY'] ?? new Date().toISOString().slice(0, 10);
  const tracked = repoFiles(dir);
  const isTest = (f: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && !/(?:^|\/)(?:fixtures|\.out|scratch)\//.test(f);
  const tests = (tracked.length > 0 ? tracked : walk(dir)).filter(isTest);
  const out = [...scanProdStubs(dir, entrypoints), ...classifyTestTiers(dir, tests).findings].map(toKitFinding);
  const reach = checkReachabilityAt(dir, { roots: entrypoints });
  const reachSee = 'packages/rewrite-gates/wire-reachability-gate.ts';
  const reachFix = `wire the module from prodEntrypoints or waive it; see ${reachSee}.`;
  for (const rf of reach.findings) {
    if (rf.severity !== 'hard') continue;
    out.push(finding(`reality/wire-reachability/${rf.code}`, rf.subject, 1, rf.message, reachFix, reachSee));
  }
  const testTree = new Map<string, string>();
  for (const rel of tests) {
    const abs = join(dir, rel);
    if (existsSync(abs)) testTree.set(rel, readFileSync(abs, 'utf8'));
  }
  const pgReport = scanHarnessSources(testTree);
  const pgSee = 'packages/rewrite-gates/non-superuser-pg-gate.ts';
  const pgFix = `connect tests as a NOSUPERUSER app role or add pg-guard-ok: <reason>; see ${pgSee}.`;
  for (const pf of pgReport.findings) {
    if (pf.severity !== 'hard') continue;
    const [file = pf.subject, lineStr = '1'] = pf.subject.split(':');
    out.push(finding(`reality/non-superuser-pg/${pf.code}`, file, Number(lineStr) || 1, pf.message, pgFix, pgSee));
  }
  const runs = inspectEveryTestRuns({ repo: dir, manifests: [], runs: [], strict: false, today });
  const orphanFix = 'wire it into package.json scripts or list it in manual-tools.json.';
  for (const o of runs.orphans) out.push(finding('reality/every-test-runs/ORPHAN', o, 1, `${o} is a test file no command runs.`, orphanFix, EVERY_RUNS_SEE));
  const emptyFix = 'add a real test or delete the file.';
  for (const e of runs.empty) out.push(finding('reality/every-test-runs/EMPTY', e, 1, `${e} registers zero tests.`, emptyFix, EVERY_RUNS_SEE));
  return out;
}

export interface VerifyOptions extends DoctorOptions {
  readonly noTypecheck?: boolean;
  readonly noTest?: boolean;
}
export interface VerifyResult {
  readonly ok: boolean; readonly typecheck: boolean; readonly lint: boolean; readonly findings: readonly Finding[]; readonly heldLines: readonly string[];
  readonly laidLine: string;
  readonly tests: { readonly code: number | null; readonly out: string };
}
export async function verify(dir: string, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const tcTask = opts.noTypecheck ? Promise.resolve({ ok: true, findings: [] as Finding[] }) : typecheckAsync(dir, KIT_ROOT);
  const [tc, lt, doc, reality] = await Promise.all([
    tcTask, lintAsync(dir, KIT_ROOT), doctorReport(dir, opts),
    Promise.resolve().then(() => runClientRealityChecks(dir, opts)),
  ]);
  const realMine = doc.laid.split(reality), lintMine = doc.laid.split(lt.findings), { arrived } = doc;
  const real = await lessArrived(arrived, realMine.own, (base) => runClientRealityChecks(base, opts));
  const linted = await lessArrived(arrived, lintMine.own, (base) => lint(base, KIT_ROOT).findings);
  // The arrived folder's types are doctor's (typesOfArrived), with the settings it was written under.
  const typed = arrived.release === null ? tc.findings : tc.findings.filter((f) => !f.file.startsWith(arrived.folder));
  const allDoc = [...doc.findings, ...real.own, ...oldBugsFor(dir, opts.env, opts.noTest)];
  // A linter that failed on laid files alone has nothing against this repo; one that could not run names no laid file.
  const lintOk = lt.ok || (linted.out.length + lintMine.out.length > 0 && !linted.own.some((f) => f.severity === 'error'));
  const tests = opts.noTest ? { code: 0, out: '' } : runTests(dir, testArgs(dir));
  const laidLine = [doc.laid.line(foldTwins([...lintMine.out, ...doc.notOurs, ...realMine.out])), doc.arrivedLine].filter(Boolean).join('\n');
  const typesOk = tc.ok || (typed.length === 0 && tc.findings.length > 0);
  return { ok: typesOk && lintOk && allDoc.length === 0 && tests.code === 0, typecheck: typesOk, lint: lintOk, heldLines: doc.heldLines, laidLine, tests,
    findings: [...typed, ...foldTwins([...linted.own, ...allDoc])] };
}

const print = (findings: readonly Finding[]): void => { for (const f of findings) process.stdout.write(`${formatFinding(f)}\n`); };

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === 'tools') return toolchainMain(argv.slice(1));
  if (argv[0] === 'skill') return skillMain(KIT_ROOT, argv.slice(1));
  if (argv[0] === 'old-bugs') return oldBugsMain(argv.slice(1), formatFinding);
  if (argv[0] === 'arrived') {
    const [, at = '.', flag, from] = argv, arrived = arrivedIn(resolve(at), {});
    if (arrived.release === null || (flag !== undefined && (flag !== '--from' || from === undefined))) {
      process.stderr.write(`${arrived.problems[0]?.message ?? 'usage: siso-kit.ts arrived <dir> [--from <the unpacked release>]'}\n`);
      return arrived.release === null ? 1 : 2;
    }
    const { kept, lost } = arrived.keep(from);
    process.stdout.write(`arrived: the released text of ${kept.length} changed file(s) is kept in ${arrived.folder}.base/; commit it\n`);
    for (const f of lost) process.stdout.write(`arrived: not found: ${f}\n`);
    return lost.length ? 1 : 0;
  }
  if (argv[0] === 'held') {
    const dir = resolve(argv[1] ?? '.');
    const laid = readLaid(dir);
    const arrived = arrivedIn(dir, {});
    return heldMain(dir, argv[2], async () => [...(await lessArrived(arrived, laid.split(await rawFindings(dir, {}, withArrived(laid, arrived))).own,
      (base) => rawFindings(base, {}, readLaid(base)))).own]);
  }
  if (argv[0] === 'upgraded') {
    const dir = resolve(argv[1] ?? '.');
    return upgradedMain(dir, argv[2], async () => (await ownFindings(dir, {})).old.findings, (listed) => { sync(dir, false, undefined, undefined, listed); });
  }
  if (argv[0] === 'ci') return ciMain(argv.slice(1), { kitRoot: KIT_ROOT });
  const dd = argv.indexOf('--');
  const head = dd >= 0 ? argv.slice(0, dd) : [...argv];
  const tail = dd >= 0 ? argv.slice(dd + 1) : [];
  let parsed;
  try {
    parsed = parseArgs({ args: head, allowPositionals: true, options: {
      name: { type: 'string' }, role: { type: 'string', default: 'client' }, 'live-hosts': { type: 'string', default: '' }, trunks: { type: 'string', default: '' },
      owners: { type: 'string', default: '' }, skills: { type: 'string' }, generator: { type: 'string' },
      'no-git': { type: 'boolean', default: false }, force: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      'ci-mode': { type: 'string' }, 'verify-live': { type: 'boolean', default: false }, today: { type: 'string' },
      'no-typecheck': { type: 'boolean', default: false }, 'no-test': { type: 'boolean', default: false },
      sql: { type: 'boolean', default: false }, ci: { type: 'boolean', default: false }, license: { type: 'boolean', default: false },
      strangler: { type: 'boolean', default: false }, api: { type: 'boolean', default: false }, ui: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
    } });
  } catch (error) {
    process.stderr.write(`siso-kit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const { values: v, positionals: [cmd, target, sub] } = parsed;
  const COMMANDS = ['init', 'sync', 'doctor', 'laid', 'laws', 'typecheck', 'verify', 'strict-test-assert', 'prove', 'gold'];
  if (!cmd || !target || !COMMANDS.includes(cmd)) {
    process.stderr.write('usage: siso-kit.ts init|sync|doctor|laws|typecheck|verify|gold|prove <dir> ... '
      + '| old-bugs <dir> [--only ID] | held <dir> --init|--lower | upgraded <dir> --capture|--lower | tools [install]'
      + ' | laid <dir> --generator <folder> | skill [name]\n');
    return 2;
  }
  const dir = resolve(target);
  const list = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);
  const skills = v.skills === undefined ? undefined : list(v.skills);
  const opts: DoctorOptions = v.today === undefined ? {} : { today: v.today };
  try {
    if (cmd === 'init') {
      if (!v.name) { process.stderr.write('init needs --name <name> (lowercase letters, digits and dashes)\n'); return 2; }
      if (!isRepoKind(v.role)) { process.stderr.write(`--role must be one of ${REPO_KINDS.join('|')} (default client)\n`); return 2; }
      const ciMode = v['ci-mode'];
      if (ciMode !== undefined && !isCiMode(ciMode)) throw new Error('invalid --ci-mode');
      const stamped = init(dir, { name: v.name, role: v.role, liveHosts: list(v['live-hosts']), trunks: list(v.trunks), owners: list(v.owners),
        ...(ciMode ? { ciMode } : {}), ...(skills ? { skills } : {}) }, { git: !v['no-git'] });
      process.stdout.write(`stamped ${stamped.length} files into ${relative(process.cwd(), dir) || '.'} (kit.lock holds the canonical hashes)\n`);
      return 0;
    }
    if (cmd === 'sync') {
      const r = sync(dir, v.force, skills);
      process.stdout.write(`sync: ${r.updated.length} updated, ${r.unchanged.length} unchanged, ${r.kept.length} kept local edits\n`);
      for (const k of r.kept) process.stdout.write(`  kept ${k}: it was edited here; move the change into the kit or pass --force\n`);
      for (const k of r.removed) process.stdout.write(`  removed ${k}: the kit no longer ships it\n`);
      for (const k of r.repinned) process.stdout.write(`  repinned ${k}: it named the previous engine commit\n`);
      for (const k of r.left) {
        process.stdout.write(`  left ${k}: the kit no longer ships it, but it was edited here or sits outside the kit's own folders, so it stays;`
          + ' delete it if nothing uses it\n');
      }
      const hold = 'new checks may find faults in code nobody touched; to hold those on a list that only shrinks';
      if (r.updated.length) process.stdout.write(`  ${hold}: ${CAPTURE}\n`);
      return r.kept.length ? 1 : 0;
    }
    if (cmd === 'laid') {
      if (!v.generator) { process.stderr.write('laid needs --generator <folder of the generator that made this repo>\n'); return 2; }
      const pin = provenLaid(dir, resolve(v.generator));
      if (typeof pin === 'string') { process.stdout.write(`laid: refused: ${pin}\n`); return 1; }
      sync(dir, false, undefined, pin);
      process.stdout.write(`laid: ${laidBy(pin)} ${pin.version} laid ${pin.files} files again, each as listed; ${LOCK} pins that list\n`);
      return 0;
    }
    if (cmd === 'laws') {
      const broken = checkLaws(dir);
      for (const f of broken) process.stdout.write(`FAIL ${f.law}: ${f.message}\n`);
      process.stdout.write(broken.length ? `laws: ${broken.length} breach(es)\n` : 'laws: all five hold\n');
      return broken.length ? 1 : 0;
    }
    if (cmd === 'strict-test-assert') return runTestsPrinted(dir, tail);
    if (cmd === 'prove') {
      if (!existsSync(join(dir, PROOFS))) {
        const lock = readLock(dir), off = typeof lock === 'string' ? undefined : lock.params.proofsOff;
        if (off === undefined) { process.stdout.write(`prove: FAIL no ${PROOFS} and no params.proofsOff in ${LOCK}: 0 features would be proven\n`); return 1; }
        process.stdout.write(`prove: switched off in ${LOCK} (params.proofsOff): ${off}\n`);
        return 0;
      }
      return await proveMain([sub === 'mint' ? 'mint' : 'check', '--repo', dir, ...(v['verify-live'] ? ['--verify-live'] : [])]);
    }
    if (cmd === 'typecheck') {
      const r = typecheck(dir, KIT_ROOT);
      print(r.findings);
      process.stdout.write(r.ok ? 'typecheck: clean\n' : `typecheck: ${r.findings.length} error(s)\n`);
      return r.ok ? 0 : 1;
    }
    if (cmd === 'gold') {
      const r = await runGoldGate(dir, {
        sql: v.sql, ci: v.ci, license: v.license, strangler: v.strangler,
        api: v.api, ui: v.ui, all: v.all, ...(v.today ? { today: v.today } : {}),
      });
      if (v.json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      else {
        print(r.findings);
        for (const p of r.problems) process.stderr.write(`gold problem: ${p}\n`);
        process.stdout.write(r.ok ? `gold: GREEN (${r.checked} checked)\n`
          : `gold: RED (exit ${r.exit}, ${r.findings.length} finding(s), ${r.problems.length} problem(s))\n`);
      }
      return r.exit;
    }
    if (cmd === 'doctor') {
      const { findings: f, held, beside, heldLines, laid, notOurs, arrivedLine } = await doctorReport(dir, opts);
      const laidLine = [laid.line(notOurs), arrivedLine].filter(Boolean).join('\n');
      const lock = readLock(dir), off = typeof lock === 'string' ? [] : switchedOff(dir, lock);
      const extra = { ...(held ? { held } : {}), ...(laidLine ? { notOurs: laidLine } : {}) };
      if (v.json) process.stdout.write(`${JSON.stringify({ ok: f.length === 0, findings: f, switchedOff: off, ...extra }, null, 2)}\n`);
      else {
        print(f);
        for (const line of off) process.stdout.write(`switched off: ${line}\n`);
        for (const line of [...heldLines, ...(laidLine ? [laidLine] : [])]) process.stdout.write(`${line}\n`);
        const clean = `doctor: kit files canonical, laws hold, one lexer, locks hold, gates-v2 T3${beside}, ast-grep-v2 clean\n`;
        process.stdout.write(f.length ? `doctor: ${f.length} finding(s)${beside}\n` : clean);
      }
      return f.length ? 1 : 0;
    }
    const r = await verify(dir, { ...opts, noTypecheck: v['no-typecheck'], noTest: v['no-test'] });
    print(r.findings);
    for (const line of [...r.heldLines, ...(r.laidLine ? [r.laidLine] : [])]) process.stdout.write(`${line}\n`);
    // The last lines are only the counts, so the failing tests are named first.
    if (r.tests.code !== 0) process.stdout.write(`${[...tapFailures(r.tests.out), ...r.tests.out.trim().split('\n').slice(-6)].join('\n')}\n`);
    const tests = /strict-test-assert: (GREEN|RED) \(([^)]*)\)/.exec(r.tests.out);
    const tcLabel = v['no-typecheck'] ? 'skipped (--no-typecheck)' : r.typecheck ? 'clean' : 'red';
    const testLabel = v['no-test'] ? 'skipped (--no-test)' : tests ? `${tests[1] ?? ''}: ${tests[2] ?? ''}` : `exit ${String(r.tests.code)}`;
    process.stdout.write(`verify: ${r.ok ? 'GREEN' : 'RED'} (typecheck ${tcLabel}; ${r.findings.length} finding(s); tests ${testLabel})\n`);
    return r.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`siso-kit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

function runTestsPrinted(dir: string, args: readonly string[]): number {
  const r = runTests(dir, args.length ? args : ['packages/**/*.test.ts']);
  process.stdout.write(r.out);
  return r.code ?? 1;
}

