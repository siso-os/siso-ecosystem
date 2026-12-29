// SPDX-License-Identifier: MIT
// Catches: a Rust library that is not the proved rule. rust-core.sh takes the promises off a proved main.rt, and what it does not know it must
// refuse: rustc would build a rule that means something else, without a word. It must also see one wrong answer in many, a wrong exit status, and
// a comparison that compares nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'rust-core.sh');
const at = mkdtempSync(join(tmpdir(), 'rust-core-'));
after(() => rmSync(at, { recursive: true, force: true }));
// A machine that says it is slow gets longer, up to two minutes.
const TIMEOUT_MS = Math.min(120_000, 20_000 * Math.max(1, Number(process.env['SISO_TIME_SCALE'] ?? '1') || 1));
const run = (...args: string[]): { status: number | null; said: string } => {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: TIMEOUT_MS });
  return { status, said: status === 0 ? stdout : stderr };
};

const CORE = `#![targets("x86_64-linux")]

use std::io::Read;

/// One of them. It says "requires { this }" and that is only a word here.
#[derive(Clone, Copy, Drop)]
pub struct One {
    pub n: u64,
}

/// A row.
#[derive(Drop)]
pub struct Row<T> {
    all: Vec<T>,
}

impl<T: Drop> Row<T> {
    #[total]
    pub fn new() -> Row<T>
        requires { (n : ℕ) → n ≡ n }
        ensures empty { result.all ≡ [] }
    {
        Row { all: Vec::new() }
    }
}

#[total]
pub fn most(a: &[u64; 2], b: u64) -> u64
    ensures { match b { | 0 ↦ ⊤ | _ ↦ ⊤ } }
{
    // ensures nothing { it is a comment }
    let brace = '{';
    if !(a[0] != b) && brace == '{' { b } else { a[1] }
}

/// It asks.
#[unconfined]
fn main() {
    let mut bytes = Vec::new();
    if std::io::stdin().read_to_end(&mut bytes).is_err() {
        std::process::exit(2);
    }
}
`;
const BARE = `
/// One of them. It says "requires { this }" and that is only a word here.
#[derive(Clone, Copy)]
pub struct One {
    pub n: u64,
}

/// A row.
pub struct Row<T> {
    all: Vec<T>,
}

impl<T> Row<T> {
    pub fn new() -> Row<T>
    {
        Row { all: Vec::new() }
    }
}

pub fn most(a: &[u64; 2], b: u64) -> u64
{
    // ensures nothing { it is a comment }
    let brace = '{';
    if !(a[0] != b) && brace == '{' { b } else { a[1] }
}
`;
const strip = (source: string): ReturnType<typeof run> => {
  const file = join(at, 'main.rt');
  writeFileSync(file, source);
  return run('--strip', file);
};

test('the promises go, and every other letter stays', () => {
  const { status, said } = strip(CORE);
  assert.equal(status, 0, said);
  assert.equal(said.split('\n').slice(3).join('\n'), BARE);
});

test('what it does not know it refuses, by its line', () => {
  const body = '    let brace = \'{\';\n', total = '#[total]\npub fn most';
  const plants: [name: string, from: string, to: string, refused: RegExp][] = [
    ['a word of the prover before a value', body, `${body}    ghost seen = b;\n`, /:33: refused: `ghost seen`/],
    ['a kind of function that Rust has not', 'pub fn most', 'pub proof fn most', /`proof fn`/],
    ['a macro of the prover', body, `${body}    prove!(b);\n`, /the macro prove!/],
    ['a clause of a loop', body, `${body}    while b > 0 ensures { b } {}\n`, /`ensures` that is not a clause of a function/],
    ['a clause in another form', 'ensures empty {', 'ensures* empty {', /a form of `ensures`/],
    ['text in a clause', '{ result.all ≡ [] }', '{ result.all ≡ "}" }', /text or a comment in a clause/],
    ['a clause that does not end', '{ result.all ≡ [] }', '{ { result.all ≡ [] }', /`ensures` that ends in the wrong place/],
    ['an attribute', total, `#[partial]\n${total}`, /the attribute #\[partial\]/],
    ['another way to count', '#![targets("x86_64-linux")]', '#![dialect(Rust)]', /the attribute #!\[dialect\(Rust\)\]/],
    ['a derive', 'Clone, Copy, Drop', 'Clone, Copy, Ord', /#\[derive\(Ord\)\]/],
    ['Drop as Rust has it', 'impl<T: Drop> Row<T> {', 'impl<T> Drop for Row<T> {', /`Drop` that is not the one bound/],
    ['a sign that Rust has not', '!(a[0] != b)', 'a[0] ≡ b', /`≡` in the code/],
    ['effects outside main', total, `#[unconfined]\n${total}`, /#\[unconfined\] on a function that is not `main`/],
    ['a second file', '/// A row.', 'mod other;\n/// A row.', /`mod`/],
    ['code past the prover', '    let brace', '    unsafe {}\n    let brace', /`unsafe`/],
    ['no main', 'fn main() {', 'fn start() {', /one `fn main`/],
  ];
  for (const [name, from, to, refused] of plants) {
    assert.equal(CORE.split(from).length, 2, `${name}: "${from}" is not in the source once`);
    const { status, said } = strip(CORE.replace(from, () => to));
    assert.equal(status, 1, `${name}: it was not refused`);
    assert.match(said, refused, name);
  }
});

test('the comparison sees one wrong answer, a wrong exit status, and that it compared nothing', () => {
  const program = (name: string, does: string): string => {
    const file = join(at, name);
    writeFileSync(file, `#!/bin/sh\n${does}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const asked = join(at, 'asked'), empty = join(at, 'empty');
  mkdirSync(asked);
  mkdirSync(empty);
  writeFileSync(join(asked, 'one'), Uint8Array.from({ length: 3000 }, (_, i) => i % 251));
  const same = program('same', 'exec cat'), compare = (a: string, b: string, on = asked): ReturnType<typeof run> => run('--compare', a, b, on, '60');
  const agreed = compare(same, same);
  assert.equal(agreed.status, 0, agreed.said);
  assert.match(agreed.said, /1 questions of the test and 60 others/);
  assert.match(compare(same, program('one-wrong', 'LC_ALL=C exec tr "\\372" "\\373"')).said, /they differ on question 0/);
  assert.match(compare(same, program('ends-wrong', 'cat; exit 3')).said, /they differ on question 0/);
  assert.match(compare(program('mute', 'exec true'), program('mute', 'exec true')).said, /only 1 different answers/);
  assert.match(compare(same, same, empty).said, /no question/);
  // Many a core answers nothing to a question that is cut short: here one of 60 bytes, or more of them.
  const strict = program('strict', "said=$(base64 | tr -d '\\n'); case $said in *=*) exit 0;; esac; [ $((${#said} % 80)) = 0 ] && echo \"$said\"; exit 0");
  const whole = run('--compare', strict, strict, asked, '200');
  assert.equal(whole.status, 0, whole.said);
});
