#!/bin/bash
# rust-core.sh <core>: the same main.rt, without its promises and its `main`, as a Rust library that a Cargo project depends on by path:
# <core>-core/rust. So a Rust program runs the rule that was proved, and nobody writes it a second time.
# KEEP=1 keeps the library; without it, the kept one must be this source's. CORES and TEST are as in prove-core.sh.
# The proof is not about this library: rustc builds it, and rustc is not proved. So it is built with the source's own `main` and must answer
# as the proved program does, in its bytes and its exit status: to every question that the core's test asks, and to a thousand others.
# Two more ways to call it:
#   --strip <main.rt>               the library's text alone
#   --compare <a> <b> <folder> [n]  two programs, and the questions to ask both, one a file; and n others (1000)
# What it does not know it refuses, with its line. An attribute, a macro or a word of Rattle's own may change what the code means: rustc would
# say nothing of that. It also drops the promise that nothing overflows: Rattle proves it, and rustc wraps in silence. So in the Cargo.toml of
# the program: [profile.release.package.<core>-core] overflow-checks = true.
set -euo pipefail
strip() { node - "$@" <<'JS'
const fs = require('fs'), [from, to, rest] = process.argv.slice(2), text = fs.readFileSync(from, 'utf8');
const refuse = (at, why) => { console.error(`${from}:${text.slice(0, at).split('\n').length}: refused: ${why}`); process.exit(1); };
// The clauses are not Rust, so they are found first by their braces alone; the rest must be Rust's own words and signs.
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y, SPACE = /\s+/y, LINE = /\/\/[^\n]*/y, STRING = /b?"(?:[^"\\]|\\[^])*"/y, CHAR = /b?'(?:[^'\\\n]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|[^xu]))'/y, LIFE = /'[A-Za-z_][A-Za-z0-9_]*/y;
const NUMBER = /[0-9][0-9_]*(?:x[0-9a-fA-F_]+|b[01_]+|o[0-7_]+)?(?:[iu](?:8|16|32|64|128|size))?(?![A-Za-z0-9_])/y, SIGN = /[-+*/%^!&|=<>@.,;:#$?~()[\]{}]/y;
const tokens = [], cut = [];
let at = 0;
const take = (what) => { what.lastIndex = at; const m = what.exec(text); if (!m) return null; at = what.lastIndex; return m[0]; };
let header = null; // between `fn name` and its body: how deep in brackets
while (at < text.length) {
  const start = at;
  if (take(SPACE) !== null || take(LINE) !== null) continue;
  if (text.startsWith('/*', at)) refuse(at, 'a comment in /* */: use //');
  if (take(STRING) !== null || take(CHAR) !== null) { tokens.push({ at: start, to: at, kind: 'text', is: text.slice(start, at) }); continue; }
  if (take(LIFE) !== null) { tokens.push({ at: start, to: at, kind: 'life', is: text.slice(start, at) }); continue; }
  const word = take(WORD);
  if (word === 'requires' || word === 'ensures') {
    if (header !== 0) refuse(start, `\`${word}\` that is not a clause of a function`);
    const name = /\s*(?:[a-z_][a-z0-9_]*\s*)?\{/y; name.lastIndex = at;
    if (!name.test(text)) refuse(start, `a form of \`${word}\` that it does not know`);
    at = name.lastIndex;
    for (let deep = 1; deep > 0; at++) {
      if (at >= text.length) refuse(start, `\`${word}\` that does not end`);
      if (text[at] === '"' || text.startsWith('--', at) || text.startsWith('{-', at) || text.startsWith('//', at)) refuse(at, 'text or a comment in a clause: a brace in it would end the clause elsewhere');
      deep += text[at] === '{' ? 1 : text[at] === '}' ? -1 : 0;
    }
    cut.push([start, at]);
    if (!/(?:\s|\/\/[^\n]*\n)*(?:\{|(?:requires|ensures)\b)/y.test(text.slice(at))) refuse(start, `\`${word}\` that ends in the wrong place: neither a clause nor the body comes after it`);
    continue;
  }
  if (word !== null) {
    if (tokens.at(-1)?.is === 'fn') header = 0;
    tokens.push({ at: start, to: at, kind: 'word', is: word });
    continue;
  }
  if (take(NUMBER) !== null) { tokens.push({ at: start, to: at, kind: 'number', is: text.slice(start, at) }); continue; }
  const sign = take(SIGN);
  if (sign === null) refuse(at, `\`${String.fromCodePoint(text.codePointAt(at))}\` in the code`);
  tokens.push({ at: start, to: at, kind: 'sign', is: sign });
  if (header !== null) {
    if (sign === '(' || sign === '[') header++;
    else if (sign === ')' || sign === ']') header--;
    else if (header === 0 && (sign === '{' || sign === ';')) header = null;
  }
}
const is = (i, ...words) => words.every((w, k) => tokens[i + k]?.is === w);
const close = (i, open, shut) => { for (let deep = 0, k = i; k < tokens.length; k++) { deep += is(k, open) ? 1 : is(k, shut) ? -1 : 0; if (deep === 0) return k; } return refuse(tokens[i].at, `\`${open}\` that does not end`); };
// Rust's words that another word may follow. Two words side by side are else a construct of Rattle's: `ghost x`, `proof fn`.
const LEADS = new Set('as break const else enum fn for if impl in let loop match mod move mut pub ref return static struct trait type unsafe use where while dyn'.split(' '));
const NOT_HERE = new Set('unsafe extern mod macro_rules async await static union'.split(' ')), MACROS = new Set(['vec', 'matches']), DERIVES = new Set(['Clone', 'Copy']);
const main = [], unconfined = [];
for (let i = 0; i < tokens.length; i++) {
  const t = tokens[i];
  if (is(i, '#')) {
    const inner = is(i + 1, '!'), open = i + (inner ? 2 : 1), end = is(open, '[') ? close(open, '[', ']') : refuse(t.at, '`#` that opens no attribute');
    const said = tokens.slice(open + 1, end).map((x) => x.is).join('');
    const names = !inner && /^derive\((\w+(?:,\w+)*),?\)$/.exec(said)?.[1].split(',');
    if (names) {
      const other = names.find((n) => n !== 'Drop' && !DERIVES.has(n));
      if (other) refuse(t.at, `#[derive(${other})]: whether Rattle's says what Rust's says, nobody has looked`);
      const stay = names.filter((n) => n !== 'Drop'); // in Rattle it says "may be dropped", which in Rust everything may
      if (stay.length < names.length) cut.push([t.at, tokens[end].to, stay.length ? `#[derive(${stay.join(', ')})]` : '']);
    } else if (inner ? /^targets\("[a-z0-9_-]+"(,"[a-z0-9_-]+")*\)$/.test(said) : said === 'total' || said === 'unconfined') {
      if (said === 'unconfined') unconfined.push(end + 1);
      cut.push([t.at, tokens[end].to]);
    } else refuse(t.at, `the attribute #${inner ? '!' : ''}[${said}]`);
    i = end;
    continue;
  }
  if (is(i, 'fn', 'main')) {
    const end = close(tokens.findIndex((x, k) => k > i && x.is === '{'), '{', '}');
    main.push([t.at, tokens[end].to]);
    cut.push(main.at(-1));
    // What is said above `main` is said of `main`.
    const above = text.slice(0, text.lastIndexOf('\n', unconfined.includes(i) ? cut.at(-2)[0] : t.at) + 1), doc = /(?:[ \t]*\/\/[^\n]*\n)+$/.exec(above);
    if (doc) cut.push([doc.index, above.length]);
    i = end;
    continue;
  }
  if (is(i, 'use', 'std', ':', ':', 'io', ':', ':', 'Read', ';')) { main.unshift([t.at, tokens[i + 8].to]); cut.push(main[0]); i += 8; continue; }
  if (t.kind !== 'word') continue;
  if (NOT_HERE.has(t.is)) refuse(t.at, `\`${t.is}\``);
  if (t.is === 'Drop') {
    if (!is(i - 1, ':') || is(i - 2, ':') || !(is(i + 1, '>') || is(i + 1, ','))) refuse(t.at, '`Drop` that is not the one bound of a type: Rust means something else by it');
    cut.push([tokens[i - 1].at, t.to]);
    continue;
  }
  if (is(i + 1, '!') && !(is(i + 2, '=') && tokens[i + 1].to === tokens[i + 2].at) && !LEADS.has(t.is) && !MACROS.has(t.is)) refuse(t.at, `the macro ${t.is}!`);
  if (['word', 'text', 'number'].includes(tokens[i + 1]?.kind) && !LEADS.has(t.is)
    && !['as', 'else', 'for', 'in', 'where', 'if'].includes(tokens[i + 1].is)) refuse(t.at, `\`${t.is} ${tokens[i + 1].is}\`: no Rust that it knows`);
}
if (main.length !== 2) refuse(0, 'not one `use std::io::Read;` and one `fn main`');
const fn = tokens.findIndex((x) => x.at === main[1][0]);
if (unconfined.some((k) => k !== fn)) refuse(tokens[unconfined.find((k) => k !== fn)].at, '#[unconfined] on a function that is not `main`: what it does outside is not proved');
// A line that holds nothing else goes with what was on it.
let out = '', last = 0;
for (let [a, b, now = ''] of cut.sort((x, y) => x[0] - y[0])) {
  if (a < last) refuse(a, 'two things to take away in one place');
  const line = text.lastIndexOf('\n', a - 1) + 1, end = /[ \t]*(\n|$)/y; end.lastIndex = b;
  if (now === '' && text.slice(Math.max(line, last), a).trim() === '' && end.test(text)) { a = Math.max(line, last); b = end.lastIndex; }
  out += text.slice(last, a) + now; last = b;
}
out = (out + text.slice(last)).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
fs.writeFileSync(to, `// Made from src/main.rt by rust-core.sh. Do not edit it: change main.rt, prove it, and make this again.\n#![forbid(unsafe_code)]\n#![allow(dead_code, unused_labels)] // what \`main\` alone used, and the names of loops, which the proof uses\n\n${out}`);
if (rest) fs.writeFileSync(rest, '\n' + main.map(([a, b]) => text.slice(a, b)).join('\n\n') + '\n');
JS
}
compare() { node - "$@" <<'JS'
const fs = require('fs'), { join } = require('path'), { spawnSync } = require('child_process'), [ours, proved, folder, many = '1000'] = process.argv.slice(2);
const asked = fs.readdirSync(folder).sort().map((f) => fs.readFileSync(join(folder, f)));
if (asked.length === 0) { console.error('no question to compare on: does the test ask the program that PROGRAM names?'); process.exit(1); }
let seed = 1;
const next = (n) => { seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return ((seed ^ (seed >>> 13)) >>> 0) % n; };
const TIMEOUT_MS = Math.min(120_000, 20_000 * Math.max(1, Number(process.env['SISO_TIME_SCALE'] ?? '1') || 1));
const say = (program, input) => { const { status, signal, stdout, error } = spawnSync(program, { input, maxBuffer: 1 << 28, timeout: TIMEOUT_MS }); if (error && error.code !== 'EPIPE') throw error; return `${status ?? signal} ${stdout.toString('base64')}`; };
// Where a question in a file ends, only the program knows: at each length that gets an answer which no shorter one got. A core may answer nothing
// to a question that is cut short, and then pieces that end anywhere compare nothing.
const ends = asked.slice(0, 8).map((q) => {
  const got = new Set([say(proved, '')]);
  return [0, ...Array.from({ length: Math.min(q.length, 400) }, (_, k) => k + 1).filter((n) => got.size < got.add(say(proved, q.subarray(0, n))).size)];
});
// Pieces of the test's own questions, whole ones and cut ones, with some bytes changed, so that most are nearly right; and bytes that mean nothing.
const others = Array.from({ length: Number(many) }, (_, i) => {
  if (i % 10 === 0) return Buffer.from(Array.from({ length: next(200) }, () => next(256)));
  const whole = i % 2 === 0, k = next(whole ? ends.length : asked.length), q = asked[k], cuts = ends[k] ?? [0];
  const first = next(Math.max(1, cuts.length - 1)), from = whole ? cuts[first] : i % 3 === 0 ? 0 : next(q.length + 1);
  const piece = Buffer.from(q.subarray(from, whole ? cuts[first + 1 + next(cuts.length - first - 1)] : from + 1 + next(400)));
  for (let k = next(4); k > 0 && piece.length > 0; k--) piece[next(piece.length)] = next(4) === 0 ? next(256) : next(6);
  return piece;
});
const told = new Set(), all = [...asked, ...others];
for (const [i, q] of all.entries()) {
  const a = say(ours, q), b = say(proved, q);
  if (a !== b) { console.error(`they differ on question ${i}, ${q.length} bytes in base64: ${q.toString('base64').slice(0, 600)}\n  the library: ${a.slice(0, 300)}\n  the proved program: ${b.slice(0, 300)}`); process.exit(1); }
  told.add(a);
}
if (told.size < 50) { console.error(`${all.length} questions got only ${told.size} different answers: that compares nothing`); process.exit(1); }
console.log(`the library answers as the proved program does: ${asked.length} questions of the test and ${others.length} others, ${told.size} different answers`);
JS
}
case ${1:-} in
  --strip) at=$(mktemp); trap 'rm -f "$at"' EXIT; strip "$2" "$at"; cat "$at"; exit ;;
  --compare) compare "${@:2}"; exit ;;
  ''|-*) sed -n '2,/^set /p' "$0" | sed '$d'; exit 2 ;;
esac
home=$(cd "${CORES:-$(dirname "$0")}" && pwd); core="$home/$1-core"; rust=1.92.0; at=$(mktemp -d); trap 'rm -rf "$at"' EXIT
mkdir -p "$at/rust/src" "$at/asked"
strip "$core/src/main.rt" "$at/rust/src/lib.rs" "$at/main.part"
printf '# Made by rust-core.sh, as src/lib.rs is.\n[package]\nname = "%s-core"\nversion = "0.0.0"\nedition = "2021"\npublish = false\n\n[lib]\ndoctest = false\n\n[workspace]\n' "$1" > "$at/rust/Cargo.toml"
command -v rustup > /dev/null || { echo "no rustup on the PATH: https://rustup.rs"; exit 2; }
rustup toolchain install "$rust" --profile minimal > /dev/null 2>&1
rustc "+$rust" --edition 2021 --crate-type lib --crate-name core_rule -O -D warnings --emit metadata -o "$at/lib.rmeta" "$at/rust/src/lib.rs"
cat "$at/rust/src/lib.rs" "$at/main.part" > "$at/main.rs"
rustc "+$rust" --edition 2021 --crate-name core_rule -O -o "$at/ours" "$at/main.rs"
if [ -n "${KEEP:-}" ]; then mkdir -p "$core/rust/src"; cp "$at/rust/Cargo.toml" "$core/rust/"; cp "$at/rust/src/lib.rs" "$core/rust/src/"; fi
diff -r -x target -x Cargo.lock "$at/rust" "$core/rust" || { echo "the kept library is not this source's: KEEP=1 $0 $1"; exit 1; }
echo "$1-core/rust is this source's: $(wc -l < "$core/rust/src/lib.rs" | xargs) lines"
# The core's test asks this program, which keeps each question and has the library answer it.
printf '#!/bin/bash\nq=$(mktemp "%s/asked/XXXXXXXX"); cat > "$q"; exec "%s/ours" < "$q"\n' "$at" "$at" > "$at/asks"; chmod +x "$at/asks"
export PROGRAM="$at/asks"; ${TEST:-node --test "$home/$1-proof.test.ts"} || { echo "the library does not pass the core's own test"; exit 1; }
[ "$(uname -sm)" = 'Linux x86_64' ] || { echo "NOT COMPARED: the proved program runs on Linux x64 only"; [ -n "${KEEP:-}" ]; exit; }
compare "$at/ours" "$core/$1-linux-x64" "$at/asked"
