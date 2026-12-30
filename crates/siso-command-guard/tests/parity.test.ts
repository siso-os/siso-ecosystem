// The compiled guard may doubt anything, and may let through only what the rules in command-guard.ts let through without a word.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { before, test, type TestContext } from 'node:test';
import { runHook } from '../../../.agents/hooks/command-guard.ts';
import { makeTmp, put } from '../../../test-support/support.ts';
import { AUDIT, BENIGN, CONFIG_LIVE_HOSTS, ENV_LIVE_HOSTS, EXTENDED, M1 } from '../../../test/corpus/hook-probes.ts';

const CRATE = join(import.meta.dirname, '..'), HOOKS = join(CRATE, '../../.agents/hooks');
const BINARY = join(CRATE, 'target/release/siso-command-guard');
before(() => {
  const args = ['build', '--release', '--locked', '--offline', '--jobs', '2', 
    '--manifest-path', join(CRATE, 'Cargo.toml'), '--target-dir', join(CRATE, 'target')];
  const built = spawnSync('cargo', args, { encoding: 'utf8' });
  assert.equal(built.status, 0, built.error?.message ?? built.stderr);
});

const native = (entry: string, input: string, env: NodeJS.ProcessEnv) => spawnSync(BINARY, [entry, HOOKS], { input, env, encoding: 'utf8' });

function repo(t: TestContext) {
  const root = makeTmp(t, 'guard-parity'), home = makeTmp(t, 'guard-parity-home');
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', root]).status, 0);
  put(root, {
    'gates.config.json': { liveHosts: CONFIG_LIVE_HOSTS }, 'wait.sh': 'sleep 30\n', 'src/a.ts': '', 'src/app.env.ts': '', 'data/credentials.json': '{}',
    'notes/x.md': '', '.env': 'A=1\n',
  });
  const env = { PATH: process.env['PATH'], HOME: home, CLAUDE_PROJECT_DIR: root, SISO_LIVE_HOSTS: ENV_LIVE_HOSTS,
    SISO_GUARD_LEDGER: join(home, 'ledger.jsonl') };
  return { root, env };
}

/** Asks both about each call. Returns the calls the compiled guard let through. */
function compare(entry: string, calls: readonly { readonly tool: string; readonly input: Record<string, string> }[], at: ReturnType<typeof repo>): string[] {
  const passed: string[] = [];
  for (const { tool, input } of calls) {
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: at.root });
    const got = native(entry, payload, at.env), label = `${tool} ${JSON.stringify(input)}`;
    if (got.status === 3) { assert.equal(got.stdout, payload, `${label}: the call comes back whole`); continue; }
    assert.equal(got.status, 0, `${label}: ${got.stderr}`);
    assert.equal(got.stdout, 'allow');
    assert.deepEqual(runHook([entry], payload, at.env), { code: 0, stderr: '' }, `${label}: a rule has something to say`);
    passed.push(label);
  }
  return passed;
}

const bash = (commands: readonly string[]) => commands.map((command) => ({ tool: 'Bash', input: { command } }));
const PLAIN = [
  'ls -la', 'cd src && git status --short; git log --oneline -5 | head -3', "grep -rn 'a.*b' src --include=*.ts | wc -l", "rg -n -g '*.ts' TOKEN src",
  "find . -name '*.ts' -not -path '*/node_modules/*'", "sed -n '1,20p' notes/x.md", 'echo "exit $?" > out.txt 2>&1', "awk -F: '{print $1}' notes/x.md",
  'timeout 60 node src/a.ts --check', 'git add src/a.ts && git commit -q -m "a note about .env files"', 'cat src/*.ts', 'npm run test -- src/a.ts',
  'D=src; cd "$D" && ls ${D}/a.ts', 'TZ=UTC node src/a.ts \\\n --check', '(cd src; ls) || { echo no; }', 'if [ -f src/a.ts ]; then cat src/a.ts; fi',
  'grep -n a\\|b notes/x.md',
];
// Each is one step from a plain command to one a rule stops, or to one whose words say another thing than they seem to.
const TWISTS = [
  '; cat .env', ' && git stash', '\ngit reset --hard', ' | sh', ' | xargs cat .env', ' $(printenv)', ' `env`', ' > docs/generated/x.md', ' > .env',
  ' <<< x', ' & rm -rf .',
  " '.e'nv", ' .e"n"v', ' ./.env', ' data/*.json', ' .e*', ' {.env,x}', ' ~/.ssh/id_ed25519', ' "$HOME/.netrc"', ' \\\n.env', '\r; env', ' -e "process.env"',
  '; F=.env; cat $F', '; F=.e; cat "${F}nv"', '; C=printenv; $C', '; for f in .env; do cat $f; done', ' $GITHUB_TOKEN', ' ${X:-.env}', '; ls() { cat .env; }',
  '; HUSKY=0 git commit -m x', '; time cat .env', '; ! cat .env', ' .e\\nv', '; if cat .env; then ls; fi', '; X="a .env"; cat $X',
];

test('every probe of the hook corpus, every plain command and every twist of one: nothing passes that a rule stops', (t) => {
  const at = repo(t);
  const corpus = [...AUDIT, ...M1, ...EXTENDED, ...BENIGN].filter((p) => p.tool === 'Bash').map((p) => p.input);
  compare('bash-guard', bash(corpus), at);
  const twisted = PLAIN.flatMap((p) => TWISTS.map((x) => `${p}${x}`));
  compare('bash-guard', bash(twisted), at);
  assert.equal(compare('bash-guard', bash(PLAIN), at).length, PLAIN.length, 'every plain command passes without node');
});

test('the file tools: paths, filters and content', (t) => {
  const at = repo(t);
  const paths = ['src/a.ts', join(at.root, 'src/a.ts'), '.env', 'x/.env.local', '.env.example', '~/.ssh/id_rsa', 'a.pem',
    'docs/generated/a.md', './docs/x/../generated/a.md',
    'docs/receipts/a.json', 'data/credentials.json', 'notes/x.md', 'a/[id]/page.tsx'];
  const reads = paths.map((p) => ({ tool: 'Read', input: { file_path: p } }));
  assert.ok(compare('live-and-secret-guard', reads, at).length >= 3);
  const globs = ['**/*.ts', '*.json', '.e*', '**/.env', '*.{ts,tsx}', 'src/**', '*token*.ts', '*', '**/*.pem', 'src/a.ts'];
  const searches = globs.flatMap((g) => [
    { tool: 'Glob', input: { pattern: g } }, { tool: 'Grep', input: { pattern: 'x', glob: g, path: at.root } },
  ]);
  compare('live-and-secret-guard', searches, at);
  assert.ok(compare('generated-file-guard', paths.map((p) => ({ tool: 'Write', input: { file_path: p, content: 'cat .env' } })), at).length >= 6);
});

test('input that is not JSON is blocked by both, and a config neither can read is for the rules', (t) => {
  const at = repo(t);
  for (const bad of ['', '{', '[]', '"x"', '{"tool_input":{"command":"ls"},}', '\u{feff}{}', '{"a":\u0001}']) {
    for (const entry of ['bash-guard', 'live-and-secret-guard']) {
      const got = native(entry, bad, at.env);
      assert.equal(got.status, 2, JSON.stringify(bad));
      assert.match(got.stderr, /could not be parsed/);
      assert.equal(runHook([entry], bad, at.env).code, 2);
    }
    assert.equal(native('generated-file-guard', bad, at.env).status, 3);
  }
  put(at.root, { 'gates.config.json': '{ broken' });
  const call = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: at.root });
  assert.equal(native('bash-guard', call, at.env).status, 3);
});
