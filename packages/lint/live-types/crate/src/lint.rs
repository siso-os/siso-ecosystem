//! What ast-grep says about a worktree, ready before it is asked.
//!
//! ast-grep judges each file alone. So a verdict is kept by the rules, the
//! path and the bytes, for all worktrees, and after a save one file is read
//! again. The order below was tried in every order of events (a model in
//! Blood's `pkg/verify`); each step is there because leaving it out let a
//! wrong file through:
//!
//! 1. Take a file up: its stamp first, then its bytes.
//! 2. The verdict that is kept, or the tool, which opens the file itself.
//! 3. Settle only when stamp and rules are still those of step 1.
//! 4. Answer only from a look at the disk in which nothing had to be settled.
//!
//! Nothing here depends on hearing of a change: hearing makes it early. When
//! it cannot tell, it says why, and the asker does the work the old way.
//!
//! It judges every file that the old way can be told to judge, and more: a
//! file that is named is judged although it is hidden or git ignores it. So
//! a clean answer covers any choice of files the old way makes.

use rustc_hash::{FxHashMap, FxHashSet};
use std::fs::Metadata;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use xxhash_rust::xxh3::Xxh3;

/// Inode, size and change time. No program can set the last one.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub(crate) struct Stamp {
    ino: u64,
    size: u64,
    changed: i128,
}

/// A file system can give two writes this near each other the same time.
pub(crate) const TICK: Duration = Duration::from_millis(50);
/// So many files go to the tool at once.
const BATCH: usize = 400;
/// So many verdicts are kept; past that all of them go.
const MOST: usize = 400_000;
/// How long the tool may take for one batch.
const PATIENCE: Duration = Duration::from_secs(60);
/// So often the disk may change under an answer before it says so.
pub(crate) const TRIES: usize = 6;
/// Folders that git ignores and that are too big to judge. That git does
/// ignore them is asked, not believed.
pub(crate) const SKIPPED: [&str; 3] = ["node_modules", ".git", ".out"];

fn stamp(m: &Metadata) -> Stamp {
    let changed = i128::from(m.ctime()) * 1_000_000_000 + i128::from(m.ctime_nsec());
    Stamp { ino: m.ino(), size: m.size(), changed }
}

pub(crate) fn now() -> i128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos() as i128)
}

/// Was it left alone long enough before `at` that a later write must show?
pub(crate) fn is_sure(s: Stamp, at: i128) -> bool {
    s.changed + TICK.as_nanos() as i128 <= at
}

pub(crate) type Key = u128;

pub(crate) fn key(parts: &[&[u8]]) -> Key {
    let mut h = Xxh3::new();
    for p in parts {
        h.update(&(p.len() as u64).to_le_bytes());
        h.update(p);
    }
    h.digest128()
}

/// The verdicts, by rules, path and bytes: does the tool say nothing?
#[derive(Default)]
pub struct Verdicts(Mutex<FxHashMap<Key, bool>>);

impl Verdicts {
    fn get(&self, k: Key) -> Option<bool> {
        self.0.lock().expect("verdicts").get(&k).copied()
    }

    fn keep(&self, k: Key, clean: bool) {
        let mut all = self.0.lock().expect("verdicts");
        if all.len() >= MOST {
            all.clear();
        }
        all.insert(k, clean);
    }
}

/// How the tool is run, and on what.
#[derive(Clone)]
pub struct Setup {
    /// ast-grep's own program, not the script that starts it.
    pub program: PathBuf,
    pub config: PathBuf,
    /// Folders under the root.
    pub roots: Vec<String>,
    /// Names of folders whose files the old way never judges.
    pub ignore: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Said {
    /// Nothing to say about any file, in this state of the tree.
    Clean { state: Key, files: usize },
    /// The files that it has something to say about.
    Found(Vec<String>),
    /// Each finding in the tool's own words, in this state of the tree, or
    /// why the tool was run over all of it and nobody knows the state.
    Listed { state: Result<Key, String>, files: usize, lines: Vec<String> },
    Cannot(String),
}

pub(crate) struct Dir {
    pub stamp: Stamp,
    /// False: written so lately that a change since may not show.
    pub sure: bool,
    pub files: Vec<String>,
    dirs: Vec<String>,
    /// Folders in it that are left out by `SKIPPED`.
    pub skipped: Vec<String>,
    /// Links to files and folders. Nobody goes into those here.
    pub links: Vec<String>,
}

#[derive(Clone, Copy)]
struct Held {
    /// `None`: a link that leads nowhere, which nobody can judge.
    stamp: Option<Stamp>,
    text: Key,
    clean: bool,
}

/// What the rules are made of, each with its stamp, and one hash of it all.
struct Rules {
    parts: Vec<(PathBuf, Option<Stamp>)>,
    sure: bool,
    key: Key,
}

/// The folders of a worktree and the names of the files in them.
pub(crate) struct Tree {
    pub root: PathBuf,
    /// Folders under the root; an empty name is the root itself.
    pub roots: Vec<String>,
    /// Names of folders that are left out.
    pub ignore: Vec<String>,
    /// Folders at the top that are left out.
    pub skip: Vec<String>,
    /// Which names of files are of any use.
    pub wanted: fn(&str) -> bool,
    pub dirs: FxHashMap<String, Dir>,
    /// The index and the root's ignore file when git was asked last.
    pub git: Option<[Option<Stamp>; 3]>,
    pub index: Option<PathBuf>,
    pub stop: Arc<AtomicBool>,
}

pub struct Lint {
    root: PathBuf,
    setup: Setup,
    kept: Arc<Verdicts>,
    tree: Tree,
    files: FxHashMap<String, Held>,
    rules: Option<Rules>,
    /// Nobody wants the answer any more: a tool that runs is ended.
    stop: Arc<AtomicBool>,
    /// Files the tool was run on, for whoever wants to know what it cost.
    judged: usize,
}

/// The endings that the tool can have rules for. A page counts: the script
/// inside it is judged by the rules for its language.
fn is_lintable(name: &str) -> bool {
    let Some((_, end)) = name.rsplit_once('.') else { return false };
    let end = end.strip_prefix(['m', 'c']).unwrap_or(end);
    matches!(end, "ts" | "tsx" | "js" | "jsx") || name.ends_with(".html") || name.ends_with(".htm") || name.ends_with(".xhtml")
}

pub(crate) fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

pub(crate) fn look(path: &Path) -> Option<Stamp> {
    std::fs::metadata(path).ok().as_ref().map(stamp)
}

/// The config's lists of folders. `None` when it says something that is not
/// known here: it could change a verdict.
fn rule_folders(config: &str) -> Option<Vec<String>> {
    let (mut out, mut under) = (Vec::new(), String::new());
    for line in config.lines() {
        let line = line.trim_end();
        if line.trim_start().is_empty() || line.trim_start().starts_with('#') || line == "---" {
            continue;
        }
        if !line.starts_with([' ', '-']) {
            let (name, rest) = line.split_once(':')?;
            if !matches!(name, "ruleDirs" | "utilDirs" | "testConfigs" | "languageGlobs") || !rest.trim().is_empty() {
                return None;
            }
            under = name.to_string();
        } else if under == "languageGlobs" {
            // Another ending that is read as code would be left out here.
            let globs = line.split_once(':').map_or(line, |(_, r)| r);
            let mut each = globs.split([' ', ',', '[', ']', '"', '\'', '-']).filter(|g| !g.is_empty());
            if !each.all(|g| g.strip_prefix('*').is_some_and(|e| !e.contains(['*', '/', '{']) && is_lintable(e))) {
                return None;
            }
        } else if matches!(under.as_str(), "ruleDirs" | "utilDirs") {
            let dir = line.trim_start().strip_prefix('-')?.trim().trim_matches(['"', '\'']);
            if dir.is_empty() || dir.contains([':', '#', '&', '*', '{', '[']) {
                return None;
            }
            out.push(dir.to_string());
        }
    }
    (!out.is_empty()).then_some(out)
}

impl Rules {
    /// Everything that can change a verdict but the file: the program, how it
    /// is run, the config and every file in the folders that it names.
    fn read(root: &Path, setup: &Setup) -> Result<Rules, String> {
        let at = now();
        let mut parts = vec![(setup.program.clone(), look(&setup.program)), (setup.config.clone(), look(&setup.config))];
        let config = std::fs::read_to_string(&setup.config).map_err(|e| format!("the rules' config: {e}"))?;
        let base = setup.config.parent().unwrap_or(Path::new("/"));
        let mut todo: Vec<PathBuf> =
            rule_folders(&config).ok_or("the rules' config has words that are not known here")?.iter().map(|d| base.join(d)).collect();
        while let Some(dir) = todo.pop() {
            parts.push((dir.clone(), look(&dir)));
            let list = std::fs::read_dir(&dir).map_err(|e| format!("the rules in {}: {e}", dir.display()))?;
            for e in list {
                let path = e.map_err(|e| e.to_string())?.path();
                if path.is_dir() { todo.push(path) } else { parts.push((path.clone(), look(&path))) }
            }
        }
        parts.sort_by(|a, b| a.0.cmp(&b.0));
        parts.dedup_by(|a, b| a.0 == b.0);
        let sure = parts.iter().all(|(_, s)| s.is_some_and(|s| is_sure(s, at)));
        let mut h = Xxh3::new();
        for (p, _) in &parts {
            let text = if p.is_dir() { Vec::new() } else { std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))? };
            // Worktrees with the same rules share verdicts, wherever they are.
            let name = if *p == setup.program { Path::new("program") } else { p.strip_prefix(base).unwrap_or(p) };
            h.update(&key(&[name.as_os_str().as_bytes(), &text]).to_le_bytes());
        }
        // A rule's own list of files is read from the config's folder.
        let place = root.strip_prefix(base).map_or("elsewhere".into(), Path::to_string_lossy);
        h.update(&key(&[ARGS.join(" ").as_bytes(), place.as_bytes()]).to_le_bytes());
        let rules = Rules { parts, sure, key: h.digest128() };
        // One that was written while they were read.
        if rules.same() { Ok(rules) } else { Err(MOVED.to_string()) }
    }

    fn same(&self) -> bool {
        self.parts.iter().all(|(p, s)| s.is_some() && look(p) == *s)
    }
}

pub(crate) const MOVED: &str = "the files changed all the time";

const ARGS: [&str; 5] = ["scan", "--json=stream", "--inspect", "summary", "--config"];

impl Setup {
    /// Which of `files` the tool has something to say about. `None` when it
    /// did not say that it read every one of them: it exits with 0 for a file
    /// that is gone, that it may not open or that is no text.
    fn run(&self, root: &Path, files: &[String], stop: &AtomicBool) -> Option<FxHashSet<String>> {
        let mut c = Command::new(&self.program);
        c.args(ARGS).arg(&self.config).arg("--").args(files).current_dir(root);
        let (code, out, err) = output(c, stop)?;
        let mut found = FxHashSet::default();
        for line in out.lines().filter(|l| !l.is_empty()) {
            let file = file_of(line)?;
            if !files.contains(&file) {
                return None;
            }
            // A hint or a warning fails no check. Every error has these words,
            // so whatever else a line says, none is taken for less.
            if line.contains("\"severity\":\"error\"") {
                found.insert(file);
            }
        }
        let read = format!("sg: summary|file: scannedFileCount={},skippedFileCount=0", files.len());
        let all = err.lines().any(|l| l == read);
        (all && (code == 0 && found.is_empty() || code == 1 && !found.is_empty())).then_some(found)
    }

    /// The same for as many files as there are. When the tool did not read all
    /// of a batch, halves are asked, down to the one file that it is about.
    /// A tool that fails everywhere is not asked for ever: `left` counts down.
    fn judge(&self, root: &Path, files: &[String], stop: &AtomicBool, left: &mut usize, out: &mut FxHashMap<String, bool>) {
        for batch in files.chunks(BATCH) {
            if let Some(found) = self.run(root, batch, stop) {
                out.extend(batch.iter().map(|f| (f.clone(), !found.contains(f))));
            } else if batch.len() > 1 && *left > 0 {
                *left -= 1;
                let (a, b) = batch.split_at(batch.len() / 2);
                self.judge(root, a, stop, left, out);
                self.judge(root, b, stop, left, out);
            }
        }
    }
}

/// Runs to the end, or is stopped after a while or when nobody wants it any
/// more. `None`: it did not end by itself.
pub(crate) fn output(mut c: Command, stop: &AtomicBool) -> Option<(i32, String, String)> {
    if stop.load(Ordering::Relaxed) {
        return None;
    }
    let mut p = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let read = |mut from: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            from.read_to_end(&mut b).ok()?;
            String::from_utf8(b).ok()
        })
    };
    let (out, err) = (read(Box::new(p.stdout.take()?)), read(Box::new(p.stderr.take()?)));
    let until = Instant::now() + PATIENCE;
    let code = loop {
        match p.try_wait() {
            Ok(Some(s)) => break s.code(),
            Ok(None) if Instant::now() < until && !stop.load(Ordering::Relaxed) => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = p.kill();
                let _ = p.wait();
                break None;
            }
        }
    };
    Some((code?, out.join().ok()??, err.join().ok()??))
}

/// The file that a finding is about. A quote inside a text is escaped, so
/// this name stands only where it is a name.
fn file_of(line: &str) -> Option<String> {
    let rest = &line[line.find("\"file\":\"")? + 8..];
    let name = &rest[..rest.find('"')?];
    (!name.contains('\\')).then(|| name.to_string())
}

/// The stamps of many paths, in the order they came.
pub(crate) fn looks(paths: &[PathBuf]) -> Vec<Option<Stamp>> {
    let part = paths.len().div_ceil(4).max(64);
    std::thread::scope(|s| {
        let all: Vec<_> = paths.chunks(part).map(|c| s.spawn(move || c.iter().map(|p| look(p)).collect::<Vec<_>>())).collect();
        all.into_iter().flat_map(|t| t.join().expect("look")).collect()
    })
}

impl Lint {
    fn new(root: &Path, setup: Setup, kept: &Arc<Verdicts>) -> Lint {
        let stop: Arc<AtomicBool> = Arc::default();
        Lint {
            root: root.to_path_buf(),
            tree: Tree::new(root, &setup.roots, &setup.ignore, is_lintable, &stop),
            setup,
            kept: kept.clone(),
            files: FxHashMap::default(),
            rules: None,
            stop,
            judged: 0,
        }
    }

    /// The answer for the tree as it is now. Whoever hears of a save calls it
    /// too, and drops what it says: then the next one finds the work done.
    fn ask(&mut self) -> Said {
        for _ in 0..TRIES {
            match self.settle() {
                Ok(true) => return self.say(),
                Ok(false) => {}
                Err(why) if why == MOVED => {}
                Err(why) => return Said::Cannot(why),
            }
        }
        Said::Cannot(MOVED.to_string())
    }

    fn say(&self) -> Said {
        let mut found: Vec<String> = self.files.iter().filter(|(_, h)| !h.clean).map(|(f, _)| f.clone()).collect();
        if !found.is_empty() {
            found.sort();
            return Said::Found(found);
        }
        let mut all: Vec<(&String, Key)> = self.files.iter().map(|(f, h)| (f, h.text)).collect();
        all.sort();
        let mut h = Xxh3::new();
        h.update(&self.rules.as_ref().map_or(0, |r| r.key).to_le_bytes());
        for (f, text) in &all {
            h.update(&key(&[f.as_bytes(), &text.to_le_bytes()]).to_le_bytes());
        }
        Said::Clean { state: h.digest128(), files: all.len() }
    }

    /// One look at everything. True when all of it was settled already.
    fn settle(&mut self) -> Result<bool, String> {
        let mut quiet = true;
        if !self.rules.as_ref().is_some_and(|r| r.sure && r.same()) {
            let new = Rules::read(&self.root, &self.setup)?;
            if self.rules.as_ref().is_none_or(|r| r.key != new.key) {
                self.files.clear();
            }
            quiet = false;
            if !new.sure {
                std::thread::sleep(TICK);
            }
            self.rules = Some(new);
        }
        quiet &= self.tree.look()?;
        let names = self.tree.names();
        {
            let there: FxHashSet<&String> = names.iter().collect();
            self.files.retain(|f, _| there.contains(f));
        }
        let paths: Vec<PathBuf> = names.iter().map(|n| self.root.join(n)).collect();
        let at = now();
        let stamps = looks(&paths);
        let mut todo: Vec<(String, Option<Stamp>)> = Vec::new();
        for (name, s) in names.into_iter().zip(stamps) {
            if self.files.get(&name).is_none_or(|h| h.stamp != s) {
                todo.push((name, s));
            }
        }
        if !todo.is_empty() {
            self.take_up(todo, at)?;
            quiet = false;
        }
        Ok(quiet)
    }

    /// Steps 1 to 3 for these files, whose stamps were taken at `at`.
    fn take_up(&mut self, todo: Vec<(String, Option<Stamp>)>, at: i128) -> Result<(), String> {
        let rules = self.rules.as_ref().map_or(0, |r| r.key);
        let mut late = false;
        let mut ask: Vec<String> = Vec::new();
        let mut taken: Vec<(String, Option<Stamp>, Key, Option<bool>)> = Vec::new();
        for (name, s) in todo {
            let path = self.root.join(&name);
            let Some(stamp) = s else {
                taken.push((name, None, 0, Some(true)));
                continue;
            };
            if !is_sure(stamp, at) {
                late = true;
                continue;
            }
            if path.is_dir() {
                return Err(format!("{name} is a folder with the name of a file"));
            }
            // One that went since is found by the next look.
            let Ok(text) = std::fs::read(&path) else {
                if look(&path).is_some() {
                    return Err(format!("{name} cannot be read"));
                }
                continue;
            };
            let text = key(&[&rules.to_le_bytes(), name.as_bytes(), &text]);
            // The tool says of an empty file that it left it out.
            let known = if stamp.size == 0 { Some(true) } else { self.kept.get(text) };
            if known.is_none() {
                ask.push(name.clone());
            }
            taken.push((name, s, text, known));
        }
        let mut said = FxHashMap::default();
        self.setup.judge(&self.root, &ask, &self.stop, &mut 30, &mut said);
        self.judged += ask.len();
        let paths: Vec<PathBuf> = taken.iter().map(|t| self.root.join(&t.0)).collect();
        let after = looks(&paths);
        if !self.rules.as_ref().is_some_and(Rules::same) {
            return Err(MOVED.to_string());
        }
        let mut mute = None;
        for ((name, s, text, known), now) in taken.into_iter().zip(after) {
            if s != now {
                continue;
            }
            let clean = match known.or_else(|| said.get(&name).copied()) {
                Some(clean) => clean,
                None => {
                    mute = Some(name);
                    continue;
                }
            };
            if known.is_none() {
                self.kept.keep(text, clean);
            }
            self.files.insert(name, Held { stamp: s, text, clean });
        }
        if late {
            std::thread::sleep(TICK);
        }
        mute.map_or(Ok(()), |f| Err(format!("ast-grep did not say that it read {f}")))
    }
}

impl Tree {
    pub fn new(root: &Path, roots: &[String], ignore: &[String], wanted: fn(&str) -> bool, stop: &Arc<AtomicBool>) -> Tree {
        Tree {
            root: root.to_path_buf(),
            roots: roots.to_vec(),
            ignore: ignore.to_vec(),
            skip: Vec::new(),
            wanted,
            dirs: FxHashMap::default(),
            git: None,
            index: None,
            stop: stop.clone(),
        }
    }

    /// One look at the folders, and what git says of the ones that are
    /// skipped. True when nothing moved.
    pub fn look(&mut self) -> Result<bool, String> {
        let quiet = self.folders().inspect_err(|_| {
            // Half a list would leave files out for good.
            self.dirs.clear();
        })?;
        Ok(self.git_agrees()? && quiet)
    }

    pub fn names(&self) -> Vec<String> {
        self.dirs.iter().flat_map(|(d, dir)| dir.files.iter().map(move |f| join(d, f))).collect()
    }

    /// Lists the folders whose stamp moved. True when none did.
    fn folders(&mut self) -> Result<bool, String> {
        let mut quiet = true;
        let known: Vec<String> = self.dirs.keys().cloned().collect();
        let paths: Vec<PathBuf> = known.iter().map(|d| self.root.join(d)).collect();
        let mut todo: Vec<String> = Vec::new();
        for (d, s) in known.into_iter().zip(looks(&paths)) {
            let dir = &self.dirs[&d];
            if s != Some(dir.stamp) || !dir.sure {
                todo.push(d);
            }
        }
        for r in &self.roots {
            if !self.dirs.contains_key(r) && self.root.join(r).is_dir() {
                todo.push(r.clone());
            }
        }
        let mut late = false;
        while let Some(d) = todo.pop() {
            quiet = false;
            let path = self.root.join(&d);
            let at = now();
            let old = self.dirs.remove(&d);
            // A folder that went, or whose place a file or a link took.
            let Some(stamp) = std::fs::symlink_metadata(&path).ok().filter(Metadata::is_dir).as_ref().map(stamp) else {
                self.forget(old, &d);
                continue;
            };
            let Ok(list) = std::fs::read_dir(&path) else {
                return if path.is_dir() { Err(format!("{d} cannot be read")) } else { Err(MOVED.to_string()) };
            };
            let (mut files, mut dirs, mut skipped, mut links) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
            for e in list {
                let e = e.map_err(|e| e.to_string())?;
                let kind = e.file_type().map_err(|_| MOVED.to_string())?;
                let raw = e.file_name();
                let name = raw.to_string_lossy();
                if kind.is_dir() {
                    if SKIPPED.contains(&&*name) || self.ignore.iter().any(|i| *i == name) || d.is_empty() && self.skip.iter().any(|i| *i == name) {
                        skipped.push(name.into_owned());
                        continue;
                    }
                    if raw.to_str().is_none() {
                        return Err(format!("a name in {d} is no text"));
                    }
                    dirs.push(name.into_owned());
                } else if (self.wanted)(&name) && !(kind.is_symlink() && !name.contains('.') && e.path().is_dir()) {
                    if raw.to_str().is_none() || name.contains(['"', '\\']) || name.chars().any(char::is_control) {
                        return Err(format!("a name in {d} is no plain text"));
                    }
                    if kind.is_symlink() {
                        links.push(name.to_string());
                    }
                    files.push(name.into_owned());
                } else if kind.is_symlink() && e.path().is_dir() {
                    let list = if SKIPPED.iter().any(|s| *s == name) { &mut skipped } else { &mut links };
                    list.push(name.into_owned());
                }
            }
            for sub in &dirs {
                let sub = join(&d, sub);
                if !self.dirs.contains_key(&sub) {
                    todo.push(sub);
                }
            }
            if let Some(old) = old {
                let gone: Vec<String> = old.dirs.iter().filter(|s| !dirs.contains(s)).map(|s| join(&d, s)).collect();
                for g in gone {
                    let was = self.dirs.remove(&g);
                    self.forget(was, &g);
                }
            }
            let sure = is_sure(stamp, at);
            late |= !sure;
            self.dirs.insert(d, Dir { stamp, sure, files, dirs, skipped, links });
        }
        if late {
            std::thread::sleep(TICK);
        }
        Ok(quiet)
    }

    fn forget(&mut self, was: Option<Dir>, at: &str) {
        for sub in was.map(|d| d.dirs).unwrap_or_default() {
            let sub = join(at, &sub);
            let was = self.dirs.remove(&sub);
            self.forget(was, &sub);
        }
    }

    /// The skipped folders are skipped only while git ignores them and holds
    /// nothing in them. Asked again when the index or the ignore file changed.
    fn git_agrees(&mut self) -> Result<bool, String> {
        let git = |args: &[&str]| {
            let mut c = Command::new("git");
            c.arg("-C").arg(&self.root).args(args);
            output(c, &self.stop).filter(|o| o.0 == 0).map(|o| o.1)
        };
        if self.index.is_none() {
            let at = git(&["rev-parse", "--git-path", "index"]).ok_or("git does not know this folder")?;
            self.index = Some(self.root.join(at.trim_end()));
        }
        let index = self.index.clone().unwrap_or_default();
        let seen = [look(&index), look(&self.root.join(".gitignore")), look(&self.root.join("node_modules"))];
        if self.git == Some(seen) {
            return Ok(true);
        }
        let inside: Vec<String> = SKIPPED.iter().flat_map(|s| self.roots.iter().map(move |r| format!(":(glob){}", join(r, &format!("**/{s}/**"))))).collect();
        let mut args = vec!["ls-files", "-z", "--"];
        args.extend(inside.iter().map(String::as_str));
        let held = git(&args).ok_or("git could not say what it holds")?;
        if let Some(f) = held.split('\0').find(|f| (self.wanted)(f) && !self.ignore.iter().any(|i| f.split('/').any(|p| p == i))) {
            return Err(format!("git holds {f}, in a folder that is not judged"));
        }
        for s in SKIPPED.iter().filter(|s| **s != ".git") {
            for r in &self.roots {
                // Nobody judges what lies at the top beside the folders, and git does not look behind a link.
                if r.is_empty() && *s == "node_modules" && self.root.join(s).is_symlink() {
                    continue;
                }
                if git(&["check-ignore", "-q", &join(r, &format!("{s}/a.ts"))]).is_none() {
                    return Err(format!("git does not ignore {r}/{s}"));
                }
            }
        }
        self.git = Some(seen);
        Ok(false)
    }
}

/// Told what a worktree's answer is, and on how many files the tool was run.
type Tell = Box<dyn FnOnce(Said, usize) + Send>;

/// A worktree's own thread. It looks for itself and answers for itself, so
/// whoever asks never waits here and nothing has to be handed over. Dropped,
/// it ends, and the tool that it runs with it.
pub struct LintLane {
    /// `None`: a save was heard.
    send: mpsc::Sender<Option<Tell>>,
    stop: Arc<AtomicBool>,
}

/// Whoever can say what a tool says of a worktree as it is now.
pub(crate) trait Judge: Send + 'static {
    fn ask(&mut self) -> Said;
    /// Something was saved, and nobody asks yet.
    fn hear(&mut self) {
        self.ask();
    }
    /// What can wait until whoever asked has the answer.
    fn rest(&mut self) {}
    /// On how many files the tool was run up to now.
    fn judged(&self) -> usize;
}

impl Judge for Lint {
    fn ask(&mut self) -> Said {
        Lint::ask(self)
    }

    fn judged(&self) -> usize {
        self.judged
    }
}

impl LintLane {
    pub fn start(root: &Path, setup: Setup, kept: &Arc<Verdicts>) -> LintLane {
        let lint = Lint::new(root, setup, kept);
        let stop = lint.stop.clone();
        LintLane::of(lint, stop)
    }

    pub(crate) fn of(mut lint: impl Judge, stop: Arc<AtomicBool>) -> LintLane {
        let (send, events) = mpsc::channel::<Option<Tell>>();
        std::thread::spawn(move || {
            while let Ok(first) = events.recv() {
                // Those that wait by now are all served by one look, which
                // begins after the last of them came.
                let asks: Vec<Tell> = std::iter::once(first).chain(events.try_iter()).flatten().collect();
                if asks.is_empty() {
                    lint.hear();
                    continue;
                }
                let was = lint.judged();
                let said = lint.ask();
                for tell in asks {
                    tell(said.clone(), lint.judged() - was);
                }
                lint.rest();
            }
        });
        LintLane { send, stop }
    }

    /// A save was heard: the work is done now, so that the next question
    /// finds it done.
    pub fn hear(&self) {
        let _ = self.send.send(None);
    }

    pub fn ask(&self, tell: Tell) {
        let _ = self.send.send(Some(tell));
    }
}

impl Drop for LintLane {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}
