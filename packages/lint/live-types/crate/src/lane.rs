//! What several copies of a project (the worktrees of a repo) share. Each is
//! read under one name (`LivePlace`), so a file that is the same in two of
//! them is parsed and bound once. Everything that can differ, which files
//! there are, what they import and what is wrong in them, each lane has alone.

use rustc_hash::FxHashMap;
use std::cell::RefCell;
use std::path::Path as OsPath;
use std::rc::Rc;
use std::sync::{Arc, Weak};
use ts_goport::contentmapper::{Mapper, Project, SourceFiles};
use ts_goport::execute::watcher::CachedSourceFile;
use ts_goport::frontend::bundled::{lib_path, wrap_fs};
use ts_goport::frontend::compiler::{CachedFile, CompilerHost, new_compiler_host};
use ts_goport::frontend::tsoptions::ParsedCommandLine;
use ts_goport::frontend::tspath::{self, Path};
use ts_goport::frontend::vfs::{Fs, LivePlace, live_moved, osvfs_fs};
use ts_goport::gostd::GoError;
use ts_goport::diagnostics::Message;
use ts_goport::frontend::parser::utilities::SourceFileParseOptions;
use ts_goport::prelude::SourceFile;

/// The folder that all lanes beside each other seem to be in.
const SHOWN: &str = "live-lane";

/// The place of a project: its repo, when that has a name of its own to give.
pub fn place_of(cwd: &str, config: &str) -> &'static LivePlace {
    let alone = || LivePlace { real: cwd.into(), shown: cwd.into(), cwd: cwd.into() };
    let found = || {
        let real = OsPath::new(cwd).ancestors().find(|d| d.join(".git").exists())?;
        let shown = real.parent()?.join(SHOWN);
        let (real, shown) = (real.to_str()?, shown.to_str()?);
        let is_plain = real.is_ascii()
            && std::fs::canonicalize(real).ok()? == OsPath::new(real)
            && live_moved(config, real, shown).is_some()
            && !OsPath::new(shown).exists();
        is_plain.then(|| LivePlace {
            real: real.into(),
            shown: shown.into(),
            cwd: live_moved(cwd, real, shown).unwrap_or_default(),
        })
    };
    Box::leak(Box::new(found().unwrap_or_else(alone)))
}

/// `path` as the compiler sees it.
pub fn shown(place: &LivePlace, path: &str) -> String {
    live_moved(path, &place.real, &place.shown).unwrap_or_else(|| path.to_string())
}

pub fn real(place: &LivePlace, path: &str) -> String {
    live_moved(path, &place.shown, &place.real).unwrap_or_else(|| path.to_string())
}

/// The errors with the real names, or `None` when the compiler cut a type off
/// where it would not have with the real name (it counts letters).
pub fn say(place: &LivePlace, text: String) -> Option<String> {
    if place.shown == place.real || !text.contains(&place.shown) {
        return Some(text);
    }
    let longer = place.real.len().saturating_sub(place.shown.len());
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        // From this length on the compiler begins to cut.
        let unsure = |s: &str| s.contains(&place.shown) && (s.contains("...") || s.len() + longer * s.matches(&place.shown).count() > 140);
        if line.split('\'').any(unsure) {
            return None;
        }
        out.push_str(&line.replace(&place.shown, &place.real));
    }
    Some(out)
}

pub type Cache = Rc<RefCell<FxHashMap<Path, Rc<CachedSourceFile>>>>;

/// The parsed files of all lanes, by path. A file lives as long as a lane has it.
#[derive(Default)]
pub struct Pool(RefCell<FxHashMap<Path, Vec<Weak<SourceFile>>>>);

impl Pool {
    fn alive(&self, path: &Path) -> Vec<Arc<SourceFile>> {
        self.0.borrow().get(path).into_iter().flatten().filter_map(Weak::upgrade).collect()
    }

    fn add(&self, file: &Arc<SourceFile>) {
        let mut all = self.0.borrow_mut();
        let same = all.entry(file.path().clone()).or_default();
        same.retain(|f| f.strong_count() > 0);
        same.push(Arc::downgrade(file));
    }

    /// The files that a new lane has with the same text as another one.
    pub fn preload(&self, threads: usize) -> Cache {
        type Known = (Path, Vec<Arc<SourceFile>>);
        let known: Vec<Known> =
            self.0.borrow().keys().map(|p| (p.clone(), self.alive(p))).filter(|k| !k.1.is_empty()).collect();
        let part = known.len().div_ceil(threads).max(1);
        let mut out = FxHashMap::default();
        std::thread::scope(|s| {
            let look = |known: &[Known]| {
                let fs = wrap_fs(osvfs_fs());
                let of = |(path, files): &Known| {
                    let name = files[0].file_name();
                    let mod_time = fs.stat(name).as_ref().and_then(|i| i.mod_time());
                    let (text, ok) = fs.read_file(name);
                    let file = files.iter().find(|f| ok && f.text() == text)?;
                    Some((path.clone(), file.clone(), mod_time))
                };
                known.iter().filter_map(of).collect::<Vec<_>>()
            };
            let threads: Vec<_> = known.chunks(part).map(|k| s.spawn(move || look(k))).collect();
            for t in threads {
                for (path, file, mod_time) in t.join().expect("read") {
                    out.insert(path, Rc::new(CachedSourceFile { file, mod_time }));
                }
            }
        });
        Rc::new(RefCell::new(out))
    }
}

/// The compiler host of a lane. Like the one of `tsc --watch`, and it takes a
/// file that another lane has with the same text.
pub struct LaneHost {
    inner: Rc<dyn CompilerHost>,
    cache: Cache,
    pool: Rc<Pool>,
    /// The first load of a lane: threads parse ahead.
    first: bool,
}

impl LaneHost {
    pub fn new(cwd: &str, cache: &Cache, pool: &Rc<Pool>, first: bool) -> Rc<dyn CompilerHost> {
        let fs = wrap_fs(osvfs_fs());
        let inner = new_compiler_host(cwd, fs, &lib_path(), None, None, None);
        Rc::new(LaneHost { inner, cache: cache.clone(), pool: pool.clone(), first })
    }
}

impl CompilerHost for LaneHost {
    fn fs(&self) -> Rc<dyn Fs> {
        self.inner.fs()
    }

    fn default_library_path(&self) -> String {
        self.inner.default_library_path()
    }

    fn get_current_directory(&self) -> String {
        self.inner.get_current_directory()
    }

    fn trace(&self, msg: &'static Message, args: Vec<String>) {
        self.inner.trace(msg, args);
    }

    fn get_source_file(&self, opts: &SourceFileParseOptions) -> Option<Arc<SourceFile>> {
        let info = self.inner.fs().stat(&opts.file_name);
        let mod_time = info.as_ref().map(|i| i.mod_time());
        if let Some(cached) = self.cache.borrow().get(&opts.path)
            && mod_time == Some(cached.mod_time)
            && cached.file.is_parse_with(opts)
        {
            return Some(cached.file.clone());
        }
        let others = self.pool.alive(&opts.path);
        let mut file = None;
        if !others.is_empty() {
            let same = |text: &str| {
                others.iter().find(|f| f.is_parse_with(opts) && f.text() == text).cloned()
            };
            let (text, ok) = self.inner.fs().read_file(&opts.file_name);
            file = if ok { same(&text) } else { None };
        }
        let file = file.or_else(|| {
            let file = self.inner.get_source_file(opts)?;
            self.pool.add(&file);
            Some(file)
        });
        match (&file, mod_time) {
            (Some(file), Some(mod_time)) => {
                // The next parse of the path can be freed.
                ts_goport::ast::note_published_path(file.path());
                let cached = CachedSourceFile { file: file.clone(), mod_time };
                self.cache.borrow_mut().insert(opts.path.clone(), Rc::new(cached));
            }
            (None, _) => {
                self.cache.borrow_mut().remove(&opts.path);
            }
            _ => {}
        }
        file
    }

    fn get_content_mapped_source_files(
        &self,
        opts: &SourceFileParseOptions,
        mapper: &Rc<Mapper>,
    ) -> Result<SourceFiles, GoError> {
        self.inner.get_content_mapped_source_files(opts, mapper)
    }

    fn content_mapper_project(&self) -> Option<Rc<dyn Project>> {
        self.inner.content_mapper_project()
    }

    fn prefetch_content_mapped(&self) -> bool {
        self.inner.prefetch_content_mapped()
    }

    fn get_resolved_project_reference(&self, name: &str, path: &Path) -> Option<Rc<ParsedCommandLine>> {
        self.inner.get_resolved_project_reference(name, path)
    }

    fn prefetch_parses(&self) -> bool {
        self.first && self.inner.prefetch_parses()
    }

    fn cached_source_files(&self) -> FxHashMap<String, CachedFile> {
        let cache = self.cache.borrow();
        // For any options: a worker that guesses them wrong would parse the
        // file for nothing, and nobody frees that. The loader asks with the
        // right ones, and then parses the file itself if it must.
        let known = |f: &Arc<SourceFile>| CachedFile { file: Arc::downgrade(f), options: None };
        cache.values().map(|c| (c.file.file_name().to_string(), known(&c.file))).collect()
    }
}

/// The path of `name` in the lane, seen from its current directory.
pub fn path_in(place: &LivePlace, name: &str) -> String {
    let cwd = real(place, &place.cwd);
    shown(place, &tspath::resolve_path(&cwd, &[name]))
}

