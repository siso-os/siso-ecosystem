//! What oxlint says about a worktree, ready before it is asked.
//!
//! oxlint judges most of a file alone, but its import rules follow the
//! imports: a file can be at fault for what another one says. So after a save
//! these are judged again, each with all the rules (`Ox::spread`):
//!
//! 1. the files that changed or are new;
//! 2. those whose default or `* as` import may lead to one of them, also by
//!    way of files that pass it on: they see what it exports. When it may
//!    export a whole module as one name, everyone who imports it does;
//! 3. those that import, in any way, a file that is new or gone: their import
//!    may lead elsewhere now;
//! 4. when an import changed, those that can be on a ring with it, and those
//!    that were on one, also when a comment hides it: only a changed import
//!    opens or closes a ring.
//!
//! "May lead to" is wide on purpose (`Index::leading_to`): too many are
//! judged, never too few.
//!
//! When all of it would have to be judged, the tool is run as the old way
//! runs it, over the folders, and what it says is the answer (`Ox::whole`).
//! So it is for the first question, after a change of a config, a package or
//! an installed package, and for a tree or a config with something that is
//! not known here. Nobody does that ahead of a question.
//!
//! The order is that of `lint.rs`: stamps, then bytes, then the tool, which
//! opens the files itself, then the stamps of everything once more. What the
//! tool said counts only when nothing at all moved meanwhile. A run over
//! everything begins without stamps, and they are taken after it: whatever is
//! older than the run was read as it is (`Ox::keep`).
//!
//! One thing is not seen: a file inside an installed package that somebody
//! writes to by hand. A package that is installed, moved or gone is.

use super::lint::{Judge, Key, LintLane, MOVED, Said, Stamp, TICK, TRIES, Tree, is_sure, join, key, look, looks, now, output};
use rustc_hash::{FxHashMap, FxHashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

/// So many bytes of names go to the tool at once.
const NAMES: usize = 400_000;
/// More files than this and all of them are judged: that costs no more.
const MANY: usize = 1500;
/// The rules that look at other files, or at how an import is written, and
/// were tried with what is judged again here. Another one could look further.
const KNOWN: [&str; 9] = [
    "default",
    "namespace",
    "no-absolute-path",
    "no-cycle",
    "no-empty-named-blocks",
    "no-named-as-default",
    "no-named-as-default-member",
    "no-self-import",
    "no-unassigned-import",
];

/// How the tool is run, and on what.
#[derive(Clone)]
pub struct OxSetup {
    /// Node, oxlint's script and the library that does the work.
    pub node: PathBuf,
    pub script: PathBuf,
    pub library: PathBuf,
    pub config: PathBuf,
    /// Folders under the root.
    pub roots: Vec<String>,
    /// `**/a/b/**`, or a path under the root.
    pub ignore: Vec<String>,
}

fn is_code(name: &str) -> bool {
    let Some((_, end)) = name.rsplit_once('.') else { return false };
    matches!(end.strip_prefix(['m', 'c']).unwrap_or(end), "ts" | "tsx" | "js" | "jsx")
}

/// Says how names are looked up.
fn is_setting(name: &str) -> bool {
    name == "package.json" || name.ends_with(".json") && (name.starts_with("tsconfig") || name.starts_with("jsconfig"))
}

/// The tool reads these too, and nothing here knows how.
fn is_strange(name: &str) -> bool {
    name.ends_with(".vue") || name.ends_with(".svelte") || name.ends_with(".astro") || name == ".eslintignore"
}

fn is_wanted(name: &str) -> bool {
    is_code(name) || is_setting(name) || is_strange(name)
}

/// It skips these, also by name.
fn is_small(name: &str) -> bool {
    name.contains(".min.")
}

/// A path without what comes after the first dot of its last part, in small
/// letters: some disks see no difference.
fn bare(path: &str) -> String {
    let (dir, name) = path.rsplit_once('/').map_or(("", path), |(d, n)| (d, n));
    let name = name.split(['.', '?', '#']).next().unwrap_or_default();
    join(dir, name).to_lowercase()
}

fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

/// The first part of a name that is no path: the package.
fn package(spec: &str) -> &str {
    let parts = if spec.starts_with('@') { 2 } else { 1 };
    spec.match_indices('/').nth(parts - 1).map_or(spec, |(at, _)| &spec[..at])
}

// ---------- the imports of a file ----------

/// An import or a re-export of another file.
#[derive(Debug, PartialEq)]
struct Edge {
    /// The path under the root that it means, or the name as it is written.
    raw: String,
    /// The same, `bare` or in small letters: what it is found by.
    to: String,
    is_path: bool,
    /// Takes the default or the whole module.
    whole: bool,
    /// Gives on some of what it takes.
    gives: bool,
    /// Gives on the whole module as one name.
    space: bool,
}

/// What a file says of others.
struct Imports {
    edges: Vec<Edge>,
    /// All of it as it is written: `type` or not makes a ring or none.
    way: Key,
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

/// After the blanks and comments that begin at `at`.
fn skip(text: &str, mut at: usize) -> usize {
    loop {
        let rest = &text[at..];
        at += rest.len() - rest.trim_start().len();
        let rest = &text[at..];
        let end = if rest.starts_with("//") {
            rest.find(['\n', '\r', '\u{2028}', '\u{2029}'])
        } else if rest.starts_with("/*") {
            rest.find("*/").map(|e| e + 2)
        } else {
            return at;
        };
        at = end.map_or(text.len(), |e| at + e);
    }
}

/// Can a statement begin at `at`? Only what ends another one, a comment or
/// nothing stands before it in its line.
fn is_free(text: &str, at: usize) -> bool {
    let line = text[..at].trim_end_matches(|c: char| c.is_whitespace() && !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'));
    let after = line.is_empty() || line.ends_with(['\n', '\r', ';', '}', '/', '\u{feff}', '\u{2028}', '\u{2029}']);
    after && !line.ends_with("//")
}

/// What stands between `import` or `export` and `from`, without comments.
/// `None` when no statement has that there: names, commas, a star and braces,
/// and quotes only in the braces.
fn clause(text: &str) -> Option<String> {
    let (mut out, mut at, mut deep) = (String::new(), 0, false);
    loop {
        let next = skip(text, at);
        if next > at {
            out.push(' ');
        }
        at = next;
        let Some(c) = text[at..].chars().next() else { return Some(out.trim().to_string()) };
        match c {
            '{' if !deep => deep = true,
            '}' if deep => deep = false,
            '"' | '\'' if deep => {}
            ',' | '*' | '\\' => {}
            c if !c.is_ascii() || is_word(c as u8) => {}
            _ => return None,
        }
        out.push(c);
        at += c.len_utf8();
    }
}

/// The statement that has its `from` at `at`: is it an export, and what it
/// takes. Looked for backwards: a word in a comment on the way leaves the end
/// of that comment behind, and no statement has that.
fn begins(text: &str, at: usize) -> Option<(bool, String)> {
    let mut before = at;
    loop {
        let head = &text[..before];
        let start = head.rfind("import").max(head.rfind("export"))?;
        if is_free(text, start) && !text.as_bytes().get(start + 6).is_some_and(|b| is_word(*b)) {
            if let Some(clause) = clause(&text[start + 6..at]) {
                return Some((text[start..].starts_with("export"), clause));
            }
        }
        before = start;
    }
}

/// Every statement that takes something from another file. A text that only
/// looks like one counts too: that makes more to judge, never less.
fn imports(file: &str, text: &str) -> Imports {
    let (mut edges, mut said) = (Vec::new(), Vec::new());
    let bytes = text.as_bytes();
    let shown = shown(text);
    for word in ["from", "import"] {
        for (at, _) in text.match_indices(word) {
            let end = at + word.len();
            if at > 0 && is_word(bytes[at - 1]) || bytes.get(end).is_some_and(|b| is_word(*b)) {
                continue;
            }
            let open = skip(text, end);
            let Some(quote) = bytes.get(open).filter(|b| matches!(b, b'"' | b'\'')) else { continue };
            let Some(len) = text[open + 1..].find([char::from(*quote), '\n']) else { continue };
            let spec = &text[open + 1..open + 1 + len];
            let began = if word == "from" { begins(text, at) } else { is_free(text, at).then(|| (false, String::new())) };
            let Some((export, clause)) = began else { continue };
            said.push(key(&[&[u8::from(export)], word.as_bytes(), clause.as_bytes(), spec.as_bytes()]).to_le_bytes());
            let names = clause.strip_prefix("type").unwrap_or(&clause).trim_start();
            let named = names.starts_with('{') && names.ends_with('}') && !names.contains("default");
            let on = export || words(&clause).any(|w| shown.contains(w));
            // An escape: it may lead anywhere.
            let escaped = spec.contains('\\');
            let is_path = spec.starts_with('.') && !escaped;
            let raw = if escaped { "\\".into() } else if is_path { under(parent(file), spec) } else { spec.to_string() };
            edges.push(Edge {
                to: if is_path { bare(&raw) } else { raw.to_lowercase() },
                raw,
                is_path,
                whole: word == "from" && !named,
                gives: on,
                space: names.contains('*') && on && names.contains("as"),
            });
        }
    }
    let parts: Vec<&[u8]> = said.iter().map(<[u8; 16]>::as_slice).collect();
    Imports { edges, way: key(&parts) }
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_ascii() && !is_word(c as u8)).filter(|w| !matches!(*w, "" | "as" | "type" | "default"))
}

/// The names in what a file lists as its exports: `export { a, b as c }`,
/// `export default a`, `export = a`, `export import a = b.c`.
fn shown(text: &str) -> FxHashSet<&str> {
    let mut out = FxHashSet::default();
    for (at, w) in text.match_indices("export") {
        let from = skip(text, at + w.len());
        let from = if text[from..].starts_with("type") { skip(text, from + 4) } else { from };
        let rest = &text[from..];
        let end = if rest.starts_with('{') {
            rest.find('}')
        } else if ["default", "import", "="].iter().any(|w| rest.starts_with(w)) {
            rest.find([';', '\n'])
        } else {
            continue;
        };
        out.extend(words(&rest[..end.unwrap_or(rest.len())]));
    }
    out
}

/// `spec` seen from `dir`, as a path under the root. One that leaves the root
/// keeps its `..`.
fn under(dir: &str, spec: &str) -> String {
    let mut out: Vec<&str> = dir.split('/').filter(|p| !p.is_empty()).collect();
    for part in spec.split('/') {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|p| *p != "..") => {
                out.pop();
            }
            p => out.push(p),
        }
    }
    out.join("/")
}

/// A comment that turns rules off, and names the one for rings or none.
fn hides(text: &str) -> bool {
    text.match_indices("lint-disable").any(|(at, w)| {
        // `eslint` or `oxlint`, and it is the first word of its comment.
        let head = text[..at].trim_end_matches(char::is_alphabetic).trim_end();
        if !head.ends_with(['/', '*']) {
            return false;
        }
        let rest = &text[at + w.len()..];
        let rest = rest.strip_prefix("-next-line").or(rest.strip_prefix("-line")).unwrap_or(rest);
        let line = rest.split(['\n', '\r']).next().unwrap_or_default();
        let list = line.split("*/").next().unwrap_or_default().split("--").next().unwrap_or_default().trim();
        // A list can go on in the next line.
        list.is_empty() || list.ends_with(',') || list.contains("no-cycle")
    })
}

// ---------- what the settings say ----------

/// The folders with a package.json and the names that may be theirs, and how
/// the names begin that can lead to any file.
#[derive(Default)]
struct Homes {
    homes: Vec<(String, Vec<String>)>,
    /// A name that a tsconfig gives to a path.
    given: Vec<(String, String)>,
    loose: Vec<String>,
}

/// Every text in quotes, with whether it is the name of something. Comments
/// are left out, and an escape stays as it is written.
fn texts(json: &str) -> Vec<(&str, bool)> {
    let (mut out, mut at) = (Vec::new(), 0);
    loop {
        at = skip(json, at);
        let Some(c) = json[at..].chars().next() else { return out };
        at += c.len_utf8();
        if c != '"' {
            continue;
        }
        let from = at;
        while let Some(b) = json.as_bytes().get(at).filter(|b| **b != b'"') {
            at += if *b == b'\\' { 2 } else { 1 };
        }
        let Some(text) = json.get(from..at) else { return out };
        at = (at + 1).min(json.len());
        out.push((text, json[skip(json, at)..].starts_with(':')));
    }
}

/// Without its comments: they can hold the words that are looked for.
fn plain(json: &str) -> String {
    let (mut out, mut at, mut quoted) = (String::new(), 0, false);
    loop {
        at = if quoted { at } else { skip(json, at) };
        let Some(c) = json[at..].chars().next() else { return out };
        out.push(c);
        at += c.len_utf8();
        if c == '\\' {
            let Some(next) = json[at..].chars().next() else { return out };
            out.push(next);
            at += next.len_utf8();
        }
        quoted ^= c == '"';
    }
}

impl Homes {
    fn add(&mut self, file: &str, json: &str) -> Result<(), String> {
        let json = plain(json);
        let json = json.as_str();
        let all = texts(json);
        if last(file) == "package.json" {
            let names = all.windows(2).filter(|w| w[0] == ("name", true) && !w[1].1).map(|w| w[1].0.to_lowercase()).collect();
            self.homes.push((parent(file).to_lowercase(), names));
            return Ok(());
        }
        if all.iter().any(|(t, _)| *t == "rootDirs") {
            return Err(format!("{file} has rootDirs"));
        }
        let mut of = "";
        for (text, is_name) in &all {
            if *is_name {
                of = text;
            } else if of == "extends" && text.starts_with('.') && !is_setting(last(&format!("{}.json", text.trim_end_matches(".json")))) {
                return Err(format!("{file} extends {text}, which is not read here"));
            } else if of == "baseUrl" && !matches!(*text, "." | "./") {
                return Err(format!("{file} has a baseUrl that is not known here"));
            }
        }
        // Its names lead to lists of paths, so its first end is its own.
        let Some(paths) = json.split_once("\"paths\"").and_then(|(_, r)| r.split_once('}')) else { return Ok(()) };
        for (text, is_name) in texts(paths.0) {
            // `@/*` to `./src/*`: the last part stays. Else it may be any.
            if is_name {
                of = text;
            } else if !of.contains('*') {
                self.given.push((of.to_lowercase(), bare(&under(parent(file), text))));
            } else if !(of.ends_with('*') && text.ends_with('*')) {
                self.loose.push(of.split('*').next().unwrap_or_default().to_lowercase());
            }
        }
        Ok(())
    }
}

/// Who imports a file, by what the import says.
#[derive(Default)]
struct Index<'a> {
    paths: FxHashMap<&'a str, Vec<(&'a str, &'a Edge)>>,
    lasts: FxHashMap<String, Vec<(&'a str, &'a Edge)>>,
    packages: FxHashMap<&'a str, Vec<(&'a str, &'a Edge)>>,
    any: Vec<(&'a str, &'a Edge)>,
}

impl<'a> Index<'a> {
    fn new(files: &'a FxHashMap<String, Seen>, homes: &'a Homes) -> Index<'a> {
        let mut ix = Index::default();
        for (f, seen) in files {
            for e in seen.edges() {
                let one = (f.as_str(), e);
                if e.to.starts_with("node:") {
                    continue;
                }
                if e.is_path {
                    ix.paths.entry(&e.to).or_default().push(one);
                } else if e.to.starts_with(['#', '\\']) || homes.loose.iter().any(|l| e.to.starts_with(l.as_str())) {
                    ix.any.push(one);
                } else {
                    for (_, path) in homes.given.iter().filter(|(name, _)| *name == e.to) {
                        ix.paths.entry(path).or_default().push(one);
                    }
                    ix.lasts.entry(last(&bare(&e.to)).to_string()).or_default().push(one);
                    ix.packages.entry(package(&e.to)).or_default().push(one);
                }
            }
        }
        ix
    }

    /// Files that may be on one ring with one of these: each ring lies in a
    /// group whose files all lead to each other.
    fn on_a_ring(&self, with: &[&'a str], homes: &Homes) -> FxHashSet<&'a str> {
        let mut from: FxHashMap<&str, Vec<&'a str>> = FxHashMap::default();
        let mut to: FxHashMap<&str, Vec<&'a str>> = FxHashMap::default();
        let mut todo = with.to_vec();
        while let Some(f) = todo.pop() {
            if !from.contains_key(f) {
                let who: Vec<&str> = self.leading_to(f, homes).into_iter().map(|(who, _)| who).collect();
                who.iter().for_each(|w| to.entry(w).or_default().push(f));
                todo.extend(&who);
                from.insert(f, who);
            }
        }
        // Each file after all that it leads to, but for those on its ring.
        let (mut seen, mut order) = (FxHashSet::default(), Vec::new());
        for f in from.keys() {
            let mut path = vec![(*f, 0)];
            while let Some((f, n)) = path.pop() {
                if n == 0 && !seen.insert(f) {
                    continue;
                }
                match to.get(f).and_then(|t| t.get(n)) {
                    Some(next) => path.extend([(f, n + 1), (*next, 0)]),
                    None => order.push(f),
                }
            }
        }
        let with: FxHashSet<&str> = with.iter().copied().collect();
        let mut out = FxHashSet::default();
        for f in order.into_iter().rev() {
            let (mut group, mut todo) = (Vec::new(), vec![f]);
            while let Some(f) = todo.pop() {
                if seen.remove(f) {
                    group.push(f);
                    todo.extend(&from[f]);
                }
            }
            if group.len() > 1 && group.iter().any(|f| with.contains(f)) {
                out.extend(group);
            }
        }
        out
    }

    /// Every import that may lead to `file`.
    fn leading_to(&self, file: &str, homes: &Homes) -> Vec<(&'a str, &'a Edge)> {
        let at = bare(file);
        let mut out = self.any.clone();
        let mut path = |p: &str| {
            out.extend(self.paths.get(p).into_iter().flatten());
            out.extend(self.lasts.get(last(p)).into_iter().flatten());
        };
        path(&at);
        if last(&at) == "index" {
            path(&bare(parent(&at)));
        }
        for (home, names) in &homes.homes {
            if home.is_empty() || at.starts_with(&format!("{home}/")) {
                // The folder by its path: its package.json says which file.
                out.extend(self.paths.get(bare(home).as_str()).into_iter().flatten());
                out.extend(names.iter().filter_map(|n| self.packages.get(n.as_str())).flatten());
            }
        }
        out
    }
}

// ---------- the lane ----------

struct Seen {
    stamp: Stamp,
    /// `None`: the tool read it, and nobody here did yet.
    text: Option<Text>,
}

struct Text {
    id: Key,
    says: Imports,
    hides: bool,
}

impl Seen {
    fn edges(&self) -> &[Edge] {
        self.text.as_ref().map_or(&[], |t| &t.says.edges)
    }
}

/// What a look found.
#[derive(Default)]
struct Change {
    edited: Vec<String>,
    new: Vec<String>,
    gone: Vec<String>,
    /// Those whose imports are others now, or may be.
    rewired: Vec<String>,
    /// Nobody here knows what these said before.
    unread: FxHashSet<String>,
}

/// These files, and what they import. `None` for one that went.
fn read(files: &[(String, PathBuf, Stamp)]) -> Vec<Result<Option<Text>, String>> {
    let one = |(name, path, _): &(String, PathBuf, Stamp)| {
        let Ok(bytes) = std::fs::read(path) else {
            return if look(path).is_some() { Err(format!("{name} cannot be read")) } else { Ok(None) };
        };
        let id = key(&[&bytes]);
        let text = String::from_utf8(bytes).map_err(|_| format!("{name} is no text"))?;
        Ok(Some(Text { id, says: imports(name, &text), hides: hides(&text) }))
    };
    std::thread::scope(|s| {
        let all: Vec<_> = files.chunks(files.len().div_ceil(8).max(16)).map(|c| s.spawn(move || c.iter().map(one).collect::<Vec<_>>())).collect();
        all.into_iter().flat_map(|t| t.join().expect("a reader")).collect()
    })
}

/// All that is no code and can change a finding, each with its stamp.
#[derive(Default)]
struct Context {
    parts: Vec<(PathBuf, Option<Stamp>)>,
    sure: bool,
    key: Key,
    homes: Homes,
    /// Folders that packages are installed in.
    places: Vec<String>,
}

type Parts = Vec<(PathBuf, Option<Stamp>)>;

fn same(parts: &Parts) -> bool {
    parts.iter().all(|(p, s)| look(p) == *s)
}

/// Was all of this so before `at`? For what is not there, and for a folder
/// that was moved here, the one that it would be in tells.
fn is_old(parts: &Parts, at: i128) -> bool {
    let mut known: FxHashMap<&Path, bool> = FxHashMap::default();
    parts.iter().all(|(p, s)| {
        let above = p.ancestors().skip(1).find_map(|d| look(d).map(|s| (d, s)));
        s.is_none_or(|s| is_sure(s, at)) && above.is_some_and(|(d, s)| *known.entry(d).or_insert_with(|| is_sure(s, at)))
    })
}

/// Everything has to be judged.
const ALL: &str = "all of it had to be judged";

pub struct Ox {
    root: PathBuf,
    setup: OxSetup,
    tree: Tree,
    /// The root and its ignore file when git said which folders it ignores.
    top: Option<[Option<Stamp>; 2]>,
    context: Option<Context>,
    /// Installed packages, and files that the walk does not come to.
    outside: Parts,
    files: FxHashMap<String, Seen>,
    /// What the tool said, for each file with a finding.
    found: FxHashMap<String, Vec<String>>,
    /// Files that may export a whole module as one name.
    spaces: FxHashSet<String>,
    /// Still to be judged, and whether that is everything.
    stale: FxHashSet<String>,
    all: bool,
    /// A run over everything: when it began, how many files it read, and
    /// what it said.
    ran: Option<(i128, usize, Vec<(String, String)>)>,
    /// When the run began whose words are held here, until the next look.
    since: Option<i128>,
    /// What is in the tree that is not known here.
    strange: Option<String>,
    /// The last config, and why it is not known here.
    tried: Option<(Key, Option<String>)>,
    stop: Arc<AtomicBool>,
    judged: usize,
}

impl Ox {
    pub fn start(root: &Path, setup: OxSetup) -> LintLane {
        let stop: Arc<AtomicBool> = Arc::default();
        let ox = Ox {
            root: root.to_path_buf(),
            tree: Tree::new(root, &[String::new()], &[], is_wanted, &stop),
            setup,
            top: None,
            context: None,
            outside: Vec::new(),
            files: FxHashMap::default(),
            found: FxHashMap::default(),
            spaces: FxHashSet::default(),
            stale: FxHashSet::default(),
            ran: None,
            all: true,
            since: None,
            strange: None,
            tried: None,
            stop: stop.clone(),
            judged: 0,
        };
        LintLane::of(ox, stop)
    }

    fn say(&self) -> Said {
        let mut all: Vec<(&String, Key)> = self.files.iter().map(|(f, s)| (f, s.text.as_ref().map_or(0, |t| t.id))).collect();
        all.sort();
        let mut parts = vec![self.context.as_ref().map_or(0, |c| c.key)];
        parts.extend(all.iter().map(|(f, text)| key(&[f.as_bytes(), &text.to_le_bytes()])));
        let state = key(&parts.iter().map(|k| k.to_le_bytes()).collect::<Vec<_>>().iter().map(<[u8; 16]>::as_slice).collect::<Vec<_>>());
        let mine: Vec<&String> = all.iter().map(|(f, _)| *f).filter(|f| self.is_asked(f)).collect();
        let lines = mine.iter().filter_map(|f| self.found.get(*f)).flatten().cloned().collect();
        Said::Listed { state: Ok(state), files: mine.len(), lines }
    }

    /// Is it one of the files that the old way would judge?
    fn is_asked(&self, file: &str) -> bool {
        let inside = |dir: &str| file.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'));
        let left_out = self.setup.ignore.iter().any(|i| match i.strip_prefix("**/").and_then(|i| i.strip_suffix("/**")) {
            Some(dirs) => format!("/{file}").contains(&format!("/{dirs}/")),
            None => inside(i),
        });
        !is_small(last(file)) && !left_out && self.setup.roots.iter().any(|r| inside(r))
    }

    /// The patterns that are known here, and no other.
    fn knows_patterns(&self) -> bool {
        self.setup.ignore.iter().all(|i| {
            let plain = i.strip_prefix("**/").and_then(|i| i.strip_suffix("/**"));
            let words = plain.unwrap_or(i);
            !words.is_empty() && !words.contains(['*', '?', '[', ']', '{', '}', '!', '\\']) && (plain.is_some() || words.contains('/')) && !words.starts_with('/') && !words.ends_with('/')
        })
    }

    /// Which folders at the top git ignores: the walk leaves them out.
    fn top(&mut self) -> Result<bool, String> {
        let seen = [look(&self.root), look(&self.root.join(".gitignore"))];
        if self.top == Some(seen) {
            return Ok(true);
        }
        let list = std::fs::read_dir(&self.root).map_err(|e| format!("the worktree: {e}"))?;
        let names: Vec<String> = list.flatten().filter(|e| e.path().is_dir()).filter_map(|e| e.file_name().into_string().ok()).collect();
        let mut c = Command::new("git");
        c.arg("-C").arg(&self.root).args(["-c", "core.quotepath=false", "check-ignore", "--no-index", "--"]).args(&names);
        let (code, out, _) = output(c, &self.stop).filter(|o| o.0 < 2).ok_or("git could not say what it ignores")?;
        let asked = |d: &str| self.setup.roots.iter().any(|r| r == d || r.starts_with(&format!("{d}/")));
        let ignore: Vec<String> = out.lines().filter(|l| code == 0 && !asked(l)).map(str::to_string).collect();
        if self.tree.skip != ignore {
            self.tree.skip = ignore;
            self.tree.dirs.clear();
        }
        self.top = Some(seen);
        Ok(false)
    }

    /// The program, its config and everything that says how names are found.
    fn read_context(&self, settings: &[String]) -> Result<Context, String> {
        let at = now();
        let s = &self.setup;
        let mut paths = vec![s.node.clone(), s.script.clone(), s.library.clone(), s.config.clone()];
        let home = s.script.parent().and_then(Path::parent).ok_or("oxlint's script has no folder")?;
        paths.push(home.join("package.json"));
        paths.push(home.join("dist"));
        for e in std::fs::read_dir(home.join("dist")).map_err(|e| format!("oxlint: {e}"))? {
            paths.push(e.map_err(|e| e.to_string())?.path());
        }
        let own = paths.len();
        paths.extend(settings.iter().map(|f| self.root.join(f)));
        let parts: Parts = paths.iter().map(|p| (p.clone(), look(p))).collect();
        let mut homes = Homes::default();
        let mut keys: Vec<[u8; 16]> = Vec::new();
        for (i, p) in paths.iter().enumerate() {
            let text = if p.is_dir() || *p == s.library { Vec::new() } else { std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))? };
            if *p == s.library {
                // Big, and nobody writes into it: its stamp is enough.
                keys.push(key(&[format!("{:?}", parts[i].1).as_bytes()]).to_le_bytes());
            } else if i < own {
                keys.push(key(&[&text]).to_le_bytes());
            } else {
                let file = &settings[i - own];
                homes.add(file, std::str::from_utf8(&text).map_err(|_| format!("{file} is no text"))?)?;
                keys.push(key(&[file.as_bytes(), &text]).to_le_bytes());
            }
        }
        // Where packages are installed: a new place is looked at before others.
        let places = self.installed();
        for d in &places {
            keys.push(key(&[b"installed", d.as_bytes()]).to_le_bytes());
        }
        keys.push(key(&[s.roots.join("\n").as_bytes(), s.ignore.join("\n").as_bytes()]).to_le_bytes());
        let key = key(&keys.iter().map(<[u8; 16]>::as_slice).collect::<Vec<_>>());
        let sure = parts.iter().all(|(_, s)| s.is_some_and(|s| is_sure(s, at)));
        if same(&parts) { Ok(Context { parts, sure, key, homes, places }) } else { Err(MOVED.to_string()) }
    }

    fn installed(&self) -> Vec<String> {
        let mut all: Vec<String> = self.tree.dirs.iter().filter(|(_, d)| d.skipped.iter().any(|s| s == "node_modules")).map(|(d, _)| d.clone()).collect();
        all.sort();
        all
    }

    /// Every rule that is on is one that was tried here.
    fn knows_config(&self) -> Result<(), String> {
        if !self.knows_patterns() {
            return Err("a pattern of files to leave out that is not known here".into());
        }
        let config = std::fs::read_to_string(&self.setup.config).map_err(|e| format!("oxlint's config: {e}"))?;
        for word in ["\"extends\"", "\"jsPlugins\"", "\"ignorePatterns\"", "\"typeAware\"", "\"typeCheck\""] {
            if config.contains(word) {
                return Err(format!("oxlint's config has {word}"));
            }
        }
        let mut c = self.command();
        c.arg("--print-config");
        let (_, all, _) = output(c, &self.stop).filter(|o| o.0 == 0).ok_or("oxlint does not print its config")?;
        for (name, is_name) in texts(&all) {
            if let Some(rule) = name.strip_prefix("import/").filter(|r| is_name && !KNOWN.contains(r)) {
                return Err(format!("the rule import/{rule} is not known here"));
            }
        }
        Ok(())
    }

    fn command(&self) -> Command {
        let mut c = Command::new(&self.setup.node);
        c.arg(&self.setup.script).arg("-c").arg(&self.setup.config).current_dir(&self.root);
        c
    }

    /// The names of the files as they are now, and everything that is no code.
    fn list(&mut self) -> Result<Vec<String>, String> {
        self.top()?;
        self.tree.look()?;
        // The tool goes into them, and what is in there has two names then.
        for (d, dir) in &self.tree.dirs {
            for l in &dir.links {
                let at = join(d, l);
                if dir.files.contains(l) || self.setup.roots.iter().any(|r| at == *r || at.starts_with(&format!("{r}/"))) {
                    return Err(format!("{at} is a link"));
                }
            }
        }
        let mut settings = Vec::new();
        let mut code = Vec::new();
        for f in self.tree.names() {
            let name = last(&f);
            if is_strange(name) {
                return Err(format!("{f} is not known here"));
            }
            if is_setting(name) { settings.push(f) } else { code.push(f) }
        }
        settings.sort();
        let old = self.context.as_ref();
        let listed = |c: &Context| c.parts.iter().rev().take(settings.len()).map(|p| &p.0).eq(settings.iter().rev().map(|f| self.root.join(f)).collect::<Vec<_>>().iter());
        if !old.is_some_and(|c| c.sure && c.places == self.installed() && listed(c) && same(&c.parts)) {
            let new = self.read_context(&settings)?;
            self.all |= old.is_none_or(|c| c.key != new.key);
            self.context = Some(new);
        }
        Ok(code)
    }

    /// One look at everything, and the tool for a few files. True when what
    /// is held is what the disk held at one moment after the call.
    fn settle(&mut self) -> Result<bool, String> {
        let at = now();
        let code = self.list()?;
        let key = self.context.as_ref().map_or(0, |c| c.key);
        if self.tried.as_ref().is_none_or(|t| t.0 != key) && !self.all {
            self.tried = Some((key, self.knows_config().err()));
        }
        if let Some((_, Some(why))) = self.tried.as_ref().filter(|t| t.0 == key) {
            return Err(why.clone());
        }
        if !same(&self.outside) {
            self.all = true;
        }
        if !self.all {
            self.take_up(code)?;
        }
        if self.all {
            return Err(ALL.into());
        }
        if !self.stale.is_empty() {
            // Nobody is told of the others.
            let run: Vec<String> = self.stale.iter().filter(|f| self.files.contains_key(*f) && self.is_asked(f)).cloned().collect();
            let said = self.run(&run);
            self.judged += run.len();
            if !self.still() {
                return Ok(false);
            }
            let said = said?;
            for f in self.stale.drain() {
                self.found.remove(&f);
            }
            self.find(said);
        }
        Ok(self.is_sure(at))
    }

    fn find(&mut self, said: Vec<(String, String)>) {
        for (f, line) in said {
            self.found.entry(f).or_default().push(line);
        }
    }

    /// Would a change since `at` show?
    fn is_sure(&self, at: i128) -> bool {
        let sure = self.tree.dirs.values().all(|d| d.sure)
            && self.context.as_ref().is_some_and(|c| c.sure)
            && self.outside.iter().all(|(_, s)| s.is_none_or(|s| is_sure(s, at)));
        if !sure {
            std::thread::sleep(TICK);
        }
        sure
    }

    /// Everything, by the tool as the old way runs it. That is the answer,
    /// whatever else is known here, and `rest` sees what can be kept of it.
    fn whole(&mut self, why: String) -> Said {
        // The look before this one can have broken off half way.
        self.all = true;
        let at = now();
        let mut c = self.command();
        c.args(["--format", "json"]).args(self.setup.ignore.iter().flat_map(|i| ["--ignore-pattern", i])).args(&self.setup.roots);
        let Some((said, files)) = output(c, &self.stop).and_then(|(code, text, _)| findings(&text, code)) else {
            return Said::Cannot("oxlint did not say what it read".into());
        };
        self.judged += files;
        let lines = said.iter().map(|l| l.1.clone()).collect();
        self.ran = Some((at, files, said));
        Said::Listed { state: Err(why), files, lines }
    }

    /// Takes what a run over everything said for what is in the tree now.
    /// Whatever was not written since a while before the run began, the tool
    /// read as it is. Of a file that was, nobody knows what it read.
    fn keep(&mut self, at: i128, read: usize) -> Result<(), String> {
        let code = self.list()?;
        let paths: Vec<PathBuf> = code.iter().map(|f| self.root.join(f)).collect();
        let mut old = std::mem::take(&mut self.files);
        for (f, s) in code.into_iter().zip(looks(&paths)) {
            let was = old.remove(&f);
            let seen = match s.filter(|s| is_sure(*s, at)) {
                Some(stamp) => Seen { stamp, text: was.filter(|w| w.stamp == stamp).and_then(|w| w.text) },
                None => Seen { stamp: Stamp::default(), text: None },
            };
            self.files.insert(f, seen);
        }
        let context = self.context.as_ref().is_some_and(|c| c.parts.iter().all(|(_, s)| s.is_some_and(|s| is_sure(s, at))));
        // One that went meanwhile left no name, but its folder tells.
        let dirs = self.tree.dirs.values().all(|d| is_sure(d.stamp, at)) && look(&self.root.join(".gitignore")).is_none_or(|s| is_sure(s, at));
        if !context || !dirs {
            return Err(MOVED.to_string());
        }
        self.stale = self.left_out(read)?;
        self.since = Some(at);
        self.outside.clear();
        Ok(())
    }

    /// Forgets all but the folders, which are looked at anyway.
    fn clear(&mut self) {
        self.files.clear();
        self.context = None;
    }

    /// The files that a run over the folders did not judge although they are
    /// in them: git ignores those. An error when that does not add up.
    fn left_out(&self, read: usize) -> Result<FxHashSet<String>, String> {
        let mine: Vec<&String> = self.files.keys().filter(|f| self.is_asked(f)).collect();
        if mine.len() == read {
            return Ok(FxHashSet::default());
        }
        let mut out = FxHashSet::default();
        for part in mine.chunks(2000) {
            let mut c = Command::new("git");
            c.arg("-C").arg(&self.root).args(["-c", "core.quotepath=false", "check-ignore", "--no-index", "--"]).args(part);
            let (_, text, _) = output(c, &self.stop).filter(|o| o.0 < 2).ok_or("git could not say what it ignores")?;
            out.extend(text.lines().map(str::to_string));
        }
        if mine.len() == read + out.len() { Ok(out) } else { Err(format!("oxlint read {read} files, and here are {}", mine.len())) }
    }

    /// Is everything as it was when it was read?
    fn still(&self) -> bool {
        let dirs: Vec<PathBuf> = self.tree.dirs.keys().map(|d| self.root.join(d)).collect();
        let files: Vec<PathBuf> = self.files.keys().map(|f| self.root.join(f)).collect();
        looks(&dirs).into_iter().zip(self.tree.dirs.values()).all(|(s, d)| s == Some(d.stamp))
            && looks(&files).into_iter().zip(self.files.values()).all(|(s, f)| s == Some(f.stamp))
            && self.context.as_ref().is_some_and(|c| same(&c.parts))
            && same(&self.outside)
    }

    /// Reads the files that changed or that nobody read yet, and says what
    /// has to be judged again.
    fn take_up(&mut self, code: Vec<String>) -> Result<(), String> {
        let mut change = Change::default();
        change.gone = {
            let there: FxHashSet<&String> = code.iter().collect();
            self.files.keys().filter(|f| !there.contains(f)).cloned().collect()
        };
        for f in &change.gone {
            if self.files.remove(f).is_some_and(|s| s.text.is_none()) {
                change.unread.insert(f.clone());
            }
            self.found.remove(f);
        }
        let paths: Vec<PathBuf> = code.iter().map(|n| self.root.join(n)).collect();
        let at = now();
        let stamps = looks(&paths);
        let (mut todo, mut late) = (Vec::new(), false);
        for ((name, path), s) in code.into_iter().zip(paths).zip(stamps) {
            if self.files.get(&name).is_some_and(|h| Some(h.stamp) == s && h.text.is_some()) {
                continue;
            }
            // One that went since is found by the next look.
            match s.filter(|s| is_sure(*s, at)) {
                Some(stamp) => todo.push((name, path, stamp)),
                None => late = true,
            }
        }
        for ((name, path, stamp), text) in todo.iter().zip(read(&todo)) {
            let Some(text) = text? else {
                late = true;
                continue;
            };
            let old = self.files.get(name);
            let is_new = old.is_none();
            let as_it_was = old.is_some_and(|o| o.stamp == *stamp);
            if as_it_was && look(path) != Some(*stamp) {
                // Written after the look: who knows which bytes these are.
                late = true;
                continue;
            }
            let was = old.and_then(|o| o.text.as_ref());
            if was.is_none() && !is_new && !as_it_was {
                change.unread.insert(name.clone());
            }
            if was.is_none_or(|w| w.says.way != text.says.way) && !as_it_was {
                change.rewired.push(name.clone());
            }
            // The same bytes count too: the tool may have read others.
            if was.is_some_and(|w| w.id == text.id) {
                self.stale.insert(name.clone());
            } else if is_new {
                change.new.push(name.clone());
            } else if !as_it_was {
                change.edited.push(name.clone());
            }
            self.files.insert(name.clone(), Seen { stamp: *stamp, text: Some(text) });
        }
        if !todo.is_empty() || !change.gone.is_empty() || self.since.is_some() {
            self.spread(&change);
        }
        if late {
            std::thread::sleep(TICK);
            return Err(MOVED.to_string());
        }
        Ok(())
    }

    /// Who has to be judged again after this, by the rules at the top.
    fn spread(&mut self, change: &Change) {
        let Change { edited, new, gone, rewired, unread } = change;
        let homes = &self.context.as_ref().expect("a context").homes;
        let old = std::mem::take(&mut self.outside);
        self.outside = outside(&self.root, &self.files, &self.tree, &old);
        // The tool read what is there before anybody looked at it.
        self.all |= self.since.take().is_some_and(|at| !is_old(&self.outside, at));
        self.stale.extend(edited.iter().chain(new).cloned());
        let ix = Index::new(&self.files, homes);
        let mut spaces: FxHashSet<String> = FxHashSet::default();
        let mut todo: Vec<&str> = self.files.iter().filter(|(_, s)| s.edges().iter().any(|e| e.space)).map(|(f, _)| f.as_str()).collect();
        while let Some(f) = todo.pop() {
            if spaces.insert(f.to_string()) {
                todo.extend(ix.leading_to(f, homes).into_iter().filter(|(_, e)| e.gives).map(|(who, _)| who));
            }
        }
        // One that did so until now counts too, or may have.
        let before = std::mem::replace(&mut self.spaces, spaces);
        self.all |= edited.iter().chain(new).any(|f| is_small(last(f)));
        if self.all {
            return;
        }
        let mut turned: Vec<&str> = rewired.iter().map(String::as_str).collect();
        for f in new.iter().chain(gone) {
            turned.extend(ix.leading_to(f, homes).into_iter().map(|(who, _)| who));
        }
        self.stale.extend(turned.iter().map(|f| f.to_string()));
        if !turned.is_empty() || !gone.is_empty() {
            self.stale.extend(self.found.iter().filter(|(_, l)| l.iter().any(|l| is_ring(l))).map(|(f, _)| f.clone()));
            // Its comment is one too many when the ring is gone.
            self.stale.extend(self.files.iter().filter(|(_, s)| s.text.as_ref().is_some_and(|t| t.hides)).map(|(f, _)| f.clone()));
            self.stale.extend(ix.on_a_ring(&turned, homes).into_iter().map(str::to_string));
        }
        // Who sees what a file exports. True: also who takes a name from it.
        let mut reached: FxHashMap<&str, bool> = FxHashMap::default();
        let space = |f: &String| before.contains(f) || unread.contains(f) || self.spaces.contains(f);
        let mut todo: Vec<(&str, bool)> = edited.iter().chain(new).chain(gone).map(|f| (f.as_str(), space(f))).collect();
        while let Some((f, space)) = todo.pop() {
            if reached.get(f).is_some_and(|s| *s >= space) {
                continue;
            }
            reached.insert(f, space);
            for (who, e) in ix.leading_to(f, homes) {
                if e.whole || e.gives || space {
                    self.stale.insert(who.to_string());
                }
                if e.gives {
                    todo.push((who, space || e.space));
                }
            }
        }
        self.all = self.stale.len() > MANY;
    }

    /// What the tool says of these files. An error when it did not say that
    /// it read every one of them.
    fn run(&self, files: &[String]) -> Result<Vec<(String, String)>, String> {
        let mut out = Vec::new();
        let mut rest: Vec<&String> = files.iter().filter(|f| !is_small(last(f))).collect();
        rest.sort();
        while !rest.is_empty() {
            let mut size = 0;
            let n = rest.iter().take_while(|f| {
                size += f.len() + 1;
                size < NAMES
            });
            let part: Vec<&String> = rest.drain(..n.count().max(1)).collect();
            let mut c = self.command();
            c.args(["--format", "json", "--"]).args(&part);
            let (code, text, _) = output(c, &self.stop).ok_or("oxlint did not end by itself")?;
            let said = findings(&text, code).filter(|(_, n)| *n == part.len()).ok_or("oxlint did not say that it read every file")?;
            let asked: FxHashSet<&String> = part.into_iter().collect();
            if said.0.iter().any(|(f, _)| !asked.contains(f)) {
                return Err("oxlint spoke of a file that it was not given".into());
            }
            out.extend(said.0);
        }
        Ok(out)
    }
}

fn is_ring(line: &str) -> bool {
    line.contains("\"code\": \"import(no-cycle)\"")
}

/// The findings, one a line, each with its file, and how many files it read.
/// A quote inside a text is escaped, so `"filename": "` is only ever a name.
fn findings(text: &str, code: i32) -> Option<(Vec<(String, String)>, usize)> {
    let (list, tail) = text.strip_prefix("{ \"diagnostics\": [")?.split_once("],\n")?;
    let mut out = Vec::new();
    for line in list.lines() {
        let line = line.strip_suffix(',').unwrap_or(line);
        if !line.starts_with('{') || !line.ends_with('}') {
            return None;
        }
        let name = &line[line.find("\"filename\": \"")? + 13..];
        let name = &name[..name.find('"')?];
        if name.contains('\\') {
            return None;
        }
        out.push((name.to_string(), line.to_string()));
    }
    let read = &tail[tail.find("\"number_of_files\": ")? + 19..];
    let read = read[..read.find(',')?].parse().ok()?;
    let wrong = out.iter().any(|(_, l)| l.contains("\"severity\": \"error\""));
    (code == i32::from(wrong)).then_some((out, read))
}

/// What imports lead to that the walk does not come to: installed packages,
/// and paths into folders that are left out. Those that were there before
/// keep their stamps, so that a change since is seen.
fn outside(root: &Path, files: &FxHashMap<String, Seen>, tree: &Tree, old: &Parts) -> Parts {
    let places: Vec<&String> = tree.dirs.iter().filter(|(_, d)| d.skipped.iter().any(|s| s == "node_modules")).map(|(d, _)| d).collect();
    let dirs: FxHashSet<String> = tree.dirs.keys().map(|d| d.to_lowercase()).collect();
    let mut all: FxHashSet<PathBuf> = FxHashSet::default();
    let mut seen: FxHashSet<(&str, &str)> = FxHashSet::default();
    for (f, s) in files {
        for e in s.edges() {
            if e.is_path {
                // The walk comes to all of what it can lead to, a folder's too.
                if dirs.contains(&parent(&e.raw).to_lowercase()) {
                    continue;
                }
                let end = e.raw.rfind('.').filter(|at| *at > e.raw.rfind('/').unwrap_or(0)).unwrap_or(e.raw.len());
                for at in [&e.raw, &e.raw[..end]] {
                    all.extend(["", ".ts", ".tsx", ".d.ts", ".js", ".mjs", ".cjs", ".json"].iter().map(|x| root.join(format!("{at}{x}"))));
                }
                all.extend(["index.ts", "index.js", "index.d.ts", "package.json"].iter().map(|x| root.join(&e.raw).join(x)));
            } else if !e.to.starts_with("node:") && seen.insert((parent(f), package(&e.raw))) {
                for d in places.iter().filter(|d| d.is_empty() || f.starts_with(&format!("{d}/"))) {
                    let at = root.join(d).join("node_modules").join(package(&e.raw));
                    all.extend([at.join("package.json"), at]);
                }
            }
        }
    }
    let was: FxHashMap<&PathBuf, Option<Stamp>> = old.iter().map(|(p, s)| (p, *s)).collect();
    all.into_iter().map(|p| (was.get(&p).copied().unwrap_or_else(|| look(&p)), p)).map(|(s, p)| (p, s)).collect()
}

impl Judge for Ox {
    fn ask(&mut self) -> Said {
        let mut why = self.strange.clone().unwrap_or_else(|| "the first question".into());
        // Twice at most: whoever waits here would have had the old way's answer.
        for _ in 0..if self.context.is_some() { 2 } else { 0 } {
            match self.settle() {
                Ok(true) => return self.say(),
                Ok(false) => why = MOVED.into(),
                Err(more) => why = more,
            }
            if why != MOVED {
                break;
            }
        }
        self.whole(why)
    }

    fn rest(&mut self) {
        let Some((at, read, said)) = self.ran.take() else { return };
        self.found.clear();
        self.stale.clear();
        self.find(said);
        let kept = self.keep(at, read);
        self.all = kept.is_err();
        self.strange = kept.err().filter(|why| why != MOVED);
        if self.strange.is_some() {
            self.clear();
        }
    }

    /// A few files are judged before somebody asks, and never all of them.
    fn hear(&mut self) {
        for _ in 0..if self.context.is_some() { TRIES } else { 0 } {
            match self.settle() {
                Ok(true) => return,
                Ok(false) => {}
                Err(why) if why == MOVED => {}
                Err(_) => {
                    self.all = true;
                    return;
                }
            }
        }
    }

    fn judged(&self) -> usize {
        self.judged
    }
}
