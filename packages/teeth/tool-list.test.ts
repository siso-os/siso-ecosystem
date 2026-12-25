// The list of tools CI and the test box install from: what must be red in it, whatever its pin says, and what only the pin sees.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeBin, makeTmp } from '../../test-support/harness.ts';
import { checkToolList, TOOL_LIST } from './tool-list.ts';
import { pin, WORKFLOW_PINS } from './workflow-pins.ts';

const at = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const list = at(TOOL_LIST), wf = at('.github/workflows/verify.yml'), pins: unknown = JSON.parse(at(WORKFLOW_PINS));
const rules = (l: string | null, w = wf, p: unknown = pins): string[] => [...new Set(checkToolList(w, l, p).map((f) => f.rule))];
/** The rules that stay when somebody pins the edit as well. */
const pinned = (l: string, w = wf): string[] => rules(l, w, { [TOOL_LIST]: pin(l) });
const edit = (from: string | RegExp, to: string, text = list): string => {
  const out = text.replace(from, () => to);
  assert.notEqual(out, text, `${String(from)}: the attack still finds its place`);
  return out;
};

test('the list as it is holds, and its comments are free', () => {
  assert.deepEqual(rules(list), []);
  assert.deepEqual(rules(edit('  # uv (kept', '  # And uv (kept')), []);
});

test('a changed sum and a tool left out are red until they are pinned', () => {
  const less = [edit(/\n {2}get zizmor[\s\S]*? zizmor\n/, '\n'), edit(' odiff-bin@4.5.1', '')];
  for (const l of [...less, edit('551f6fc83ea4', '551f6fc83ea5'), edit('postgres@sha256:e742', 'postgres@sha256:e743')]) {
    assert.deepEqual([rules(l), pinned(l)], [['workflow/tool-list'], []]);
  }
  assert.deepEqual(rules(list, wf, {}), ['workflow/tool-list']);
  assert.deepEqual(rules(list, wf, null), ['workflow/tool-list']);
});

test('no pin excuses a file without its sum, a version that moves, or a list whose failure nobody sees', () => {
  const unchecked: readonly (readonly [string | RegExp, string])[] = [
    [' | sha256sum -c -', ''], ['echo "$sum  $1"', 'echo "$sum  $1" || true; echo'],
    ['551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb', 'none'],
    ['  tar -xzf zizmor.tgz', '  curl -fsSLo zizmor.tgz https://x.example/z.tgz\n  tar -xzf zizmor.tgz'], ['linux_{arm64|x64}.tar.gz', 'linux_x64.tar.gz'],
  ];
  for (const [from, to] of unchecked) assert.deepEqual(pinned(edit(from, to)), ['workflow/unchecked-download'], to);
  const moving = [['squawk-cli@2.75.0', 'squawk-cli'], ['wrangler@4.158.0', 'wrangler@latest'], ['schemathesis==4.35.3', 'schemathesis'],
    ['kamal-proxy@v0.10.4', 'kamal-proxy@main'], ['download/v2.7.1/', 'download/nightly/'],
    ['releases/download/v2.7.1/', 'releases/latest/download/']] as const;
  for (const [from, to] of moving) {
    assert.deepEqual(pinned(edit(from, to)), ['workflow/unpinned-download'], to);
  }
  assert.deepEqual(rules(list, edit('ci-tools.sh baseline', 'ci-tools.sh baseline || true', wf)), ['workflow/tool-list']);
  assert.deepEqual([rules(null), rules(null, 'jobs:\n')], [['workflow/tool-list'], []]);
});

test('a red names the line it is about and what to write', () => {
  const said = (from: string, to: string): string[] => {
    const l = edit(from, to);
    return checkToolList(wf, l, { [TOOL_LIST]: pin(l) }).map((f) => `${l.split('\n')[f.line - 1]?.trim().split(' ').slice(0, 2).join(' ')} <- ${f.fix}`);
  };
  assert.deepEqual(said('linux_{arm64|x64}.tar.gz', 'linux_x64.tar.gz'),
    ["get gitleaks.tgz <- write it as `get <file> <sha256 arm64> <sha256 amd64> '<url with {arm64|amd64}>'`."]);
  assert.deepEqual(said('squawk-cli@2.75.0', 'squawk-cli'), ['NPM_CONFIG_PREFIX="$CACHE/gold" npm <- write name@x.y.z (or name==x.y.z).']);
  assert.match(said('download/v2.7.1/', 'download/nightly/').join(), /^get osv-scanner <- download a fixed vX\.Y\.Z release\.$/);
  assert.match(said('kamal-proxy@v0.10.4', 'kamal-proxy@main').join(), /^GOTOOLCHAIN=auto GOFLAGS=-mod=readonly <- pin @vX/);
  assert.match(said(' | sha256sum -c -', '').join(), /<- fetch with `get <file> <sha256> <sha256> <url>` only\.$/);
  const [unpinned] = checkToolList(wf, list, {}), [hidden] = checkToolList(edit('ci-tools.sh baseline', 'ci-tools.sh baseline || true', wf), list, pins);
  assert.match(unpinned?.fix ?? '', new RegExp(`set "\\.github/ci-tools\\.sh": "${pin(list)}" in packages/teeth/workflow-pins\\.json`));
  assert.match(hidden?.fix ?? '', /`run: bash \.github\/ci-tools\.sh baseline`/);
});

/** The list on a machine where every program it calls is a stand-in that writes down what it was asked. */
function run(t: Parameters<typeof makeTmp>[0], sums: string, ...args: string[]): { status: number | null; asked: string[]; path: string } {
  const dir = makeTmp(t, 'ci-tools'), bin = join(dir, 'bin'), asked = join(dir, 'asked'), path = join(dir, 'path');
  mkdirSync(bin);
  writeFileSync(asked, '');
  writeFileSync(path, '');
  for (const name of ['curl', 'tar', 'npm']) fakeBin(bin, name, `echo "${name} $*" >> '${asked}'`);
  fakeBin(bin, 'uname', 'echo x86_64');
  fakeBin(bin, 'readlink', 'echo "$2"');
  fakeBin(bin, 'sha256sum', `case "$1" in -c) ${sums} ;; *) shasum -a 256 "$@" ;; esac`);
  const env = { ...process.env, HOME: dir, RUNNER_TEMP: dir, GITHUB_PATH: path, SISO_CI_TOOLS_NO_GHCR: '1', PATH: `${bin}:${process.env['PATH'] ?? ''}` };
  const script = fileURLToPath(new URL(`../../${TOOL_LIST}`, import.meta.url));
  const once = (): number | null => spawnSync('bash', [script, ...args], { env, encoding: 'utf8' }).status;
  const status = once();
  if (status === 0) assert.equal(once(), 0);
  return { status, asked: readFileSync(asked, 'utf8').split('\n').filter((l) => l !== ''), path: readFileSync(path, 'utf8').replaceAll(dir, '~') };
}

test('it fetches the build for this machine, once, and names its folders to the job', (t) => {
  const { status, asked, path } = run(t, 'cat > /dev/null', 'baseline');
  assert.equal(status, 0);
  assert.equal(asked.filter((l) => l.startsWith('curl')).length, 4, 'the second run fetched nothing');
  assert.match(asked[0] ?? '', /gitleaks_8\.30\.1_linux_x64\.tar\.gz$/);
  assert.equal(path, '~/.cache/siso-ci-tools/bin\n~/.cache/siso-ci-tools/gold/bin\n'.repeat(2));
});

test('a file with another sum stops it before it is unpacked; so does a word it does not know', (t) => {
  const { status, asked } = run(t, 'exit 1', 'baseline');
  assert.notEqual(status, 0);
  assert.deepEqual(asked.map((l) => l.split(' ')[0]), ['curl']);
  assert.equal(run(t, 'exit 1', 'everything').status, 2);
});

test('hydrate pulls the pinned container image when available and falls back to curl on miss', (t) => {
  const script = fileURLToPath(new URL(`../../${TOOL_LIST}`, import.meta.url));
  const dir = makeTmp(t, 'ci-tools-ghcr'), bin = join(dir, 'bin'), asked = join(dir, 'asked'), path = join(dir, 'path');
  const stage = join(dir, 'stage'), archive = join(dir, 'ci-tools.tar');
  mkdirSync(bin);
  mkdirSync(join(stage, 'bin'), { recursive: true });
  writeFileSync(asked, '');
  writeFileSync(path, '');
  fakeBin(bin, 'uname', 'echo x86_64');
  fakeBin(bin, 'readlink', 'echo "$2"');
  fakeBin(bin, 'sha256sum', 'case "$1" in -c) cat > /dev/null ;; *) shasum -a 256 "$@" ;; esac');
  const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const out: NodeJS.ProcessEnv = { ...process.env, ...extra };
    delete out['SISO_CI_TOOLS_NO_GHCR'];
    return out;
  };
  const baseEnv = cleanEnv({ HOME: dir, RUNNER_TEMP: dir, GITHUB_PATH: path, PATH: `${bin}:${process.env['PATH'] ?? ''}` });
  const idRes = spawnSync('bash', [script, 'id'], { env: baseEnv, encoding: 'utf8' });
  assert.equal(idRes.status, 0);
  const id = idRes.stdout.trim();
  assert.match(id, /^[0-9a-f]{16}$/);
  writeFileSync(join(stage, `.baseline-${id}`), '');
  writeFileSync(join(stage, 'bin', 'gitleaks'), 'ok');
  assert.equal(spawnSync('tar', ['-cf', archive, '-C', stage, '.'], { encoding: 'utf8' }).status, 0);
  for (const name of ['curl', 'npm']) fakeBin(bin, name, `echo "${name} $*" >> '${asked}'`);
  fakeBin(bin, 'docker', [
    `echo "docker $*" >> '${asked}'`,
    'case "$1" in',
    '  pull) exit 0 ;;',
    '  create) echo "cid-123" ;;',
    `  cp) cp '${archive}' "$3" ;;`,
    '  rm) exit 0 ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const hit = spawnSync('bash', [script, 'baseline'], { env: baseEnv, encoding: 'utf8' });
  assert.equal(hit.status, 0, hit.stderr);
  const log = readFileSync(asked, 'utf8').split('\n').filter(Boolean);
  assert.ok(log.some((l) => l.startsWith('docker pull -q ') && l.endsWith(`/siso-os/ci-tools:${id}`)), log.join('\n'));
  assert.ok(log.some((l) => l.startsWith('docker create ') && l.endsWith(`/siso-os/ci-tools:${id} /`)), log.join('\n'));
  assert.equal(log.filter((l) => l.startsWith('curl') || l.startsWith('npm')).length, 0);

  const missDir = makeTmp(t, 'ci-tools-ghcr-miss'), missAsked = join(missDir, 'asked'), missBin = join(missDir, 'bin');
  mkdirSync(missBin);
  writeFileSync(missAsked, '');
  fakeBin(missBin, 'uname', 'echo x86_64');
  fakeBin(missBin, 'readlink', 'echo "$2"');
  fakeBin(missBin, 'sha256sum', 'case "$1" in -c) cat > /dev/null ;; *) shasum -a 256 "$@" ;; esac');
  for (const name of ['curl', 'tar', 'npm']) fakeBin(missBin, name, `echo "${name} $*" >> '${missAsked}'`);
  fakeBin(missBin, 'docker', `echo "docker $*" >> '${missAsked}'; exit 1`);
  const missEnv = cleanEnv({ HOME: missDir, RUNNER_TEMP: missDir, GITHUB_PATH: join(missDir, 'path'), PATH: `${missBin}:${process.env['PATH'] ?? ''}` });
  const miss = spawnSync('bash', [script, 'baseline'], { env: missEnv, encoding: 'utf8' });
  assert.equal(miss.status, 0, miss.stderr);
  const missLog = readFileSync(missAsked, 'utf8').split('\n').filter(Boolean);
  assert.equal(missLog.filter((l) => l.startsWith('curl')).length, 4);
});
