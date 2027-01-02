//! What changed on disk since the last look. A question is answered from this
//! look and never from the events of a watcher, which can come late or not at
//! all: the events only make the program look before it is asked.

use rustc_hash::{FxHashMap, FxHashSet};
use std::fs::Metadata;
use std::hash::Hasher;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Changes with every write, also one that keeps the modification time.
type Stamp = Option<(u64, u64, i64, i64)>;

fn stamp(m: &Metadata) -> Stamp {
    Some((m.ino(), m.size(), m.ctime(), m.ctime_nsec()))
}

fn look(path: &Path) -> Stamp {
    std::fs::metadata(path).ok().as_ref().and_then(stamp)
}

/// Was it written since `began`? Then nobody knows whether that was read. By
/// the time that no program can set, and with a second for coarse clocks.
fn is_late(path: &Path, began: SystemTime) -> bool {
    let limit = began.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    std::fs::metadata(path).is_ok_and(|m| m.ctime() >= limit - 1)
}

pub fn content(path: &Path) -> u64 {
    let mut h = rustc_hash::FxHasher::default();
    h.write(&std::fs::read(path).unwrap_or_default());
    h.finish()
}

#[derive(Default)]
pub struct Changes {
    /// Written, new and deleted files, but no config.
    pub files: Vec<String>,
    /// A config, a package.json or an installed package.
    pub config: bool,
}

#[derive(Default)]
pub struct Tree {
    root: PathBuf,
    /// The files of the program.
    files: FxHashMap<PathBuf, Stamp>,
    /// Configs and package.json files, with their content: many tools write
    /// the same text again.
    configs: FxHashMap<PathBuf, (Stamp, u64)>,
    /// Folders that can get a new file, with the names in them that count.
    dirs: FxHashMap<PathBuf, (Stamp, FxHashSet<String>)>,
}

fn is_source(name: &str) -> bool {
    const ENDS: [&str; 9] =
        [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
    ENDS.iter().any(|e| name.ends_with(e))
}

fn is_config(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    name == "package.json" || name.starts_with("tsconfig") && name.ends_with(".json")
}

/// A folder's sources and folders. A folder ends with a slash.
fn names(dir: &Path) -> FxHashSet<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return FxHashSet::default();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let kind = e.file_type().ok()?;
            let is_dir = kind.is_dir() || kind.is_symlink() && e.path().is_dir();
            if is_dir && name != ".git" {
                return Some(name + "/");
            }
            (!is_dir && is_source(&name)).then_some(name)
        })
        .collect()
}

fn in_modules(path: &Path) -> bool {
    path.components().any(|c| c.as_os_str() == "node_modules")
}

impl Tree {
    /// `began` is when the load began: a file written after that may have
    /// been read before or after the write, so it counts as changed.
    /// `config` is the project's own config, with its content before the load.
    pub fn new(
        root: &Path,
        files: Vec<PathBuf>,
        configs: Vec<PathBuf>,
        config: (&Path, u64),
        began: SystemTime,
    ) -> Tree {
        let mut t = Tree { root: root.to_path_buf(), ..Tree::default() };
        for c in configs {
            // A hash of no text: read again, when it was written meanwhile.
            let seen = match () {
                () if c == config.0 => (None, config.1),
                () if is_late(&c, began) => (None, 0),
                () => (look(&c), content(&c)),
            };
            t.configs.insert(c, seen);
        }
        t.walk(root);
        t.set_files(files, began);
        // A file that came during the load is not in the program, and has to
        // look new.
        for (dir, (at, names)) in &mut t.dirs {
            if is_late(dir, began) {
                *at = None;
                names.retain(|n| n.ends_with('/') || !is_late(&dir.join(n), began));
            }
        }
        t
    }

    fn walk(&mut self, dir: &Path) {
        if self.dirs.contains_key(dir) {
            return;
        }
        let at = look(dir);
        let names = names(dir);
        for name in &names {
            let path = dir.join(name.trim_end_matches('/'));
            if name.ends_with('/') {
                // A link can lead back up; its files come in by `set_files`.
                let link = std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink());
                if name == "node_modules/" {
                    self.packages(&path);
                } else if !link {
                    self.walk(&path);
                }
            } else if is_config(&path) {
                self.add_config(path);
            }
        }
        self.dirs.insert(dir.to_path_buf(), (at, names));
    }

    /// The names of the installed packages: a new one can be what an import
    /// was looking for.
    fn packages(&mut self, dir: &Path) {
        let at = look(dir);
        let names = names(dir);
        for scope in names.iter().filter(|n| n.starts_with('@')) {
            let scope = dir.join(scope.trim_end_matches('/'));
            let at = look(&scope);
            let names = self::names(&scope);
            self.dirs.insert(scope, (at, names));
        }
        self.dirs.insert(dir.to_path_buf(), (at, names));
    }

    fn add_config(&mut self, path: PathBuf) {
        if !self.configs.contains_key(&path) {
            let seen = (look(&path), content(&path));
            self.configs.insert(path, seen);
        }
    }

    /// The files of the program after an edit that began at `began`. Those
    /// that are known keep their stamp.
    pub fn set_files(&mut self, files: Vec<PathBuf>, began: SystemTime) {
        let mut old = std::mem::take(&mut self.files);
        for file in files {
            let stamp = old.remove(&file).unwrap_or_else(|| {
                let stamp = look(&file);
                if is_late(&file, began) { None } else { stamp }
            });
            // Up to the project, or to the package that the file is in.
            let mut dir = file.parent();
            while let Some(d) = dir {
                if d.parent().is_none() || self.dirs.contains_key(d) {
                    break;
                }
                let at = look(d);
                let names = names(d);
                self.dirs.insert(d.to_path_buf(), (at, names));
                let package = d.join("package.json");
                if package.exists() {
                    self.add_config(package);
                }
                if d == self.root || d.ends_with("node_modules") {
                    break;
                }
                dir = d.parent();
            }
            self.files.insert(file, stamp);
        }
    }

    pub fn look(&mut self) -> Changes {
        let mut out = Changes::default();
        let paths: Vec<&PathBuf> =
            self.files.keys().chain(self.configs.keys()).chain(self.dirs.keys()).collect();
        let part = paths.len().div_ceil(4).max(1);
        let mut now: FxHashMap<PathBuf, Stamp> = FxHashMap::default();
        std::thread::scope(|s| {
            let old = &*self;
            let threads: Vec<_> = paths
                .chunks(part)
                .map(|c| {
                    s.spawn(move || {
                        c.iter()
                            .filter_map(|p| {
                                let is = look(p);
                                (is.is_none() || is != old.known(p))
                                    .then(|| (PathBuf::clone(p), is))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            for t in threads {
                now.extend(t.join().expect("look"));
            }
        });
        let mut files: FxHashSet<PathBuf> = FxHashSet::default();
        for (path, is) in now {
            if let Some(at) = self.files.get_mut(&path) {
                *at = is;
                files.insert(path);
            } else if let Some(at) = self.configs.get_mut(&path) {
                let text = content(&path);
                out.config |= text != at.1;
                *at = (is, text);
                if is.is_none() {
                    self.configs.remove(&path);
                    out.config = true;
                }
            } else {
                self.folder(&path, is, &mut files, &mut out.config);
            }
        }
        out.files = files.into_iter().filter_map(|p| p.into_os_string().into_string().ok()).collect();
        out.files.sort();
        out
    }

    fn known(&self, path: &Path) -> Stamp {
        self.files
            .get(path)
            .copied()
            .or_else(|| self.configs.get(path).map(|c| c.0))
            .or_else(|| self.dirs.get(path).map(|d| d.0))
            .flatten()
    }

    /// A folder whose list of names may have changed.
    fn folder(&mut self, dir: &Path, is: Stamp, files: &mut FxHashSet<PathBuf>, config: &mut bool) {
        let Some((_, old)) = self.dirs.remove(dir) else {
            return;
        };
        let new = names(dir);
        let of_package = in_modules(dir);
        for name in old.symmetric_difference(&new) {
            let path = dir.join(name.trim_end_matches('/'));
            if of_package || name == "node_modules/" || is_config(&path) {
                *config = true;
            } else if !name.ends_with('/') {
                // Its stamp is from before it is read.
                self.files.insert(path.clone(), look(&path));
                files.insert(path);
            } else if new.contains(name) {
                let known: FxHashSet<PathBuf> = self.dirs.keys().cloned().collect();
                self.walk(&path);
                for (d, (_, names)) in self.dirs.iter().filter(|(d, _)| !known.contains(*d)) {
                    let of_dir = names.iter().filter(|n| !n.ends_with('/')).map(|n| d.join(n));
                    for file in of_dir {
                        self.files.insert(file.clone(), look(&file));
                        files.insert(file);
                    }
                }
            }
            // The files of a folder that went are known one by one.
        }
        if is.is_some() {
            self.dirs.insert(dir.to_path_buf(), (is, new));
        }
    }
}
