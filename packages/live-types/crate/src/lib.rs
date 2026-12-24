//! The live checker: TypeScript's checker (the ts-rust port) kept in memory.
//! After an edit it says the errors of the whole project again, and checks
//! only the files that can see what changed (`graph`).
//!
//! A program version is cheap to replace (one file is parsed), and a checker
//! resolves only what it is asked. So each edit gets new checkers over the
//! new version, and nothing old has to be found and thrown away.

mod graph;
mod scan;
mod serve;

use graph::{Diff, FileGraph, FileId, Graph, Ref};
use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Instant;
use ts_goport::execute::execute_tsc::new_frontend_program;
use ts_goport::execute::watcher::WatchCompilerHost;
use ts_goport::frontend::compiler::{CompilerHost, NewProgram, ProgramOptions};
use ts_goport::frontend::tspath::{self, Path};
use ts_goport::gostd::context;
use ts_goport::prelude::*;
use ts_goport::program;

type Version = &'static GoProgram;

/// The errors of a file as tsc prints them, with what sorts them.
#[derive(Clone, Default, PartialEq, Debug)]
struct Errors(Vec<(i32, i32, i32, String)>);

fn errors_of(diagnostics: Vec<Diagnostic>) -> Errors {
    Errors(
        program::sort_and_deduplicate_diagnostics(diagnostics)
            .iter()
            .map(|d| (d.pos, d.end, d.code, program::format_diagnostic(d)))
            .collect(),
    )
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

/// A name and the hash of its printed type, or `None` when the text does not
/// tell the type.
type Prints = Vec<(Name, Option<u64>)>;

struct Engine {
    options: ProgramOptions,
    config: String,
    edit_options: fn(&mut CompilerOptions, &[String]),
    args: Vec<String>,
    /// The config cannot be read: tsc says only that.
    config_error: Option<String>,
    cache: Rc<RefCell<FxHashMap<Path, Rc<ts_goport::execute::watcher::CachedSourceFile>>>>,
    np: Rc<NewProgram>,
    version: Version,
    ids: FxHashMap<Path, FileId>,
    paths: Vec<Path>,
    graph: Graph,
    /// Errors of the parse, by file. When there are any, tsc says only them.
    syntax: FxHashMap<FileId, Errors>,
    semantic: FxHashMap<FileId, Errors>,
    program_errors: Errors,
    global_errors: Errors,
    prints: FxHashMap<(FileId, Name), Option<u64>>,
    threads: usize,
    /// For tests: always check whole files.
    whole_files: bool,
}

pub struct Answer {
    pub checked: usize,
    pub units: usize,
    pub reused: bool,
    pub steps: Vec<(&'static str, f64)>,
}

/// The files that the graph follows: no libs and no packages.
fn is_own(info: &SourceFileInfo) -> bool {
    !info.is_declaration_file || !info.file_name().contains("/node_modules/")
        && !info.file_name().starts_with("bundled:")
}

/// The types that the checker finds where the code does not say them.
fn print_types(c: &mut Checker, file: Node, names: &[Name]) -> Prints {
    let mut parts: FxHashMap<&str, Vec<Node>> = FxHashMap::default();
    fn bound<'a>(name: Node, names: &'a [Name], out: &mut FxHashMap<&'a str, Vec<Node>>) {
        if name.is_nil() {
            return;
        }
        if name.kind() == SyntaxKind::Identifier {
            if let Some(n) = names.iter().find(|n| **n == name.text_name()) {
                out.entry(n).or_default().push(name.parent());
            }
            return;
        }
        name.for_each_child(|c| {
            if c.kind() == SyntaxKind::BindingElement {
                bound(c.name(), names, out);
            }
            false
        });
    }
    for s in file.statements().iter() {
        match s.kind() {
            SyntaxKind::VariableStatement => {
                for d in s.declaration_list().declarations().nodes().iter() {
                    bound(d.name(), names, &mut parts);
                }
            }
            SyntaxKind::FunctionDeclaration | SyntaxKind::ClassDeclaration => {
                if s.name().is_some() {
                    bound(s.name(), names, &mut parts);
                } else if let Some(n) = names.iter().find(|n| &***n == "default") {
                    parts.entry(n).or_default().push(s);
                }
            }
            _ => {}
        }
    }
    let flags = TypeFormatFlags::NO_TRUNCATION
        | TypeFormatFlags::USE_FULLY_QUALIFIED_TYPE
        | TypeFormatFlags::ALLOW_UNIQUE_ES_SYMBOL_TYPE
        | TypeFormatFlags::USE_ALIAS_DEFINED_OUTSIDE_CURRENT_SCOPE;
    let mut print = |node: Node| {
        let symbol = c.get_symbol_of_declaration(node);
        if symbol.is_nil() {
            return None;
        }
        let t = c.get_type_of_symbol(symbol);
        Some(c.type_to_string_ex(t, Node::NIL, flags, None))
    };
    names
        .iter()
        .map(|name| {
            let mut all = String::new();
            let ok = parts.get(&**name).is_some_and(|nodes| {
                nodes.iter().all(|&node| {
                    if node.kind() == SyntaxKind::ClassDeclaration {
                        return node
                            .members()
                            .iter()
                            .filter(|m| m.type_().is_nil() && m.name().is_some())
                            .all(|m| print(m).map(|t| all.push_str(&(t + "\n"))).is_some());
                    }
                    print(node).map(|t| all.push_str(&(t + "\n"))).is_some()
                })
            });
            let whole = ok && !all.contains("...");
            (name.clone(), whole.then(|| hash(&all)))
        })
        .collect()
}

fn hash(text: &str) -> u64 {
    use std::hash::Hasher;
    let mut h = rustc_hash::FxHasher::default();
    h.write(text.as_bytes());
    h.finish()
}

fn new_checker() -> Checker {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    Checker::new(NEXT.fetch_add(1, Ordering::Relaxed))
}

/// Builds what only the loading thread can build and the checkers read.
fn prime() {
    program::bind_all();
    if let Some(&file) =
        program::source_files().iter().find(|f| !program::skip_type_checking(**f, false))
    {
        program::get_include_processor_diagnostics(file);
    }
}

/// The work on a file: all of it, or the statements that can see the change
/// and the errors that the file had.
#[derive(Clone)]
struct Work {
    id: FileId,
    file: Node,
    units: Option<(Vec<Node>, Errors)>,
}

fn check(c: &mut Checker, work: Work) -> Errors {
    let file = work.file;
    if program::skip_type_checking(file, false) {
        return Errors::default();
    }
    if let Some((units, mut errors)) = work.units {
        let found = c.live_check_units(&context::background(), file, &units);
        let found =
            errors_of(program::filter_no_emit_semantic_diagnostics(found, program::options()));
        errors.0.retain(|e| !units.iter().any(|u| u.pos() <= e.0 && e.0 < u.end()));
        errors.0.extend(found.0);
        errors.0.sort_by(|a, b| (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)));
        return errors;
    }
    errors_of(program::get_semantic_diagnostics_with_checker(&context::background(), c, file))
}

impl Engine {
    fn load(
        config: &str,
        edit_options: fn(&mut CompilerOptions, &[String]),
        args: Vec<String>,
        threads: usize,
    ) -> Engine {
        ts_goport::ast::set_watch_process();
        let options = program::live_load_config(config, |o| edit_options(o, &args))
            .unwrap_or_else(|e| panic!("{e}"));
        let cache = Rc::new(RefCell::new(FxHashMap::default()));
        let host = Rc::new(WatchCompilerHost {
            compiler_host: options.host.clone(),
            cache: cache.clone(),
            config_parses: RefCell::default(),
        });
        let np = new_frontend_program(&context::background(), host, options.config.clone())
            .expect("load");
        let version = program::new_program_version(&np, None);
        let mut e = Engine {
            options,
            config: config.to_string(),
            edit_options,
            args,
            config_error: None,
            cache,
            np,
            version,
            ids: FxHashMap::default(),
            paths: Vec::new(),
            graph: Graph::default(),
            syntax: FxHashMap::default(),
            semantic: FxHashMap::default(),
            program_errors: Errors::default(),
            global_errors: Errors::default(),
            prints: FxHashMap::default(),
            threads,
            whole_files: std::env::var("LIVE_WHOLE").is_ok(),
        };
        let _scope = ts_goport::core::enter_program(Some(version));
        prime();
        e.name_files();
        e.graph_of_all();
        for file in program::source_files() {
            e.read_syntax(file);
        }
        e.program_errors = errors_of(program::get_program_diagnostics());
        let files: Vec<FileId> = program::source_files().iter().map(|f| e.id_of(*f)).collect();
        let (errors, _) = e.check_files(files, Vec::new(), None);
        e.semantic = errors;
        e
    }

    fn id(&mut self, path: &Path) -> FileId {
        if let Some(&id) = self.ids.get(path) {
            return id;
        }
        let id = self.paths.len() as FileId;
        self.ids.insert(path.clone(), id);
        self.paths.push(path.clone());
        id
    }

    fn id_of(&self, file: Node) -> FileId {
        self.ids[source_file_info(file).path()]
    }

    fn name_files(&mut self) {
        for file in program::source_files() {
            let path = source_file_info(file).path().clone();
            self.id(&path);
        }
    }

    fn read_syntax(&mut self, file: Node) {
        let errors = errors_of(program::get_syntactic_diagnostics(file));
        let id = self.id_of(file);
        if errors.0.is_empty() {
            self.syntax.remove(&id);
        } else {
            self.syntax.insert(id, errors);
        }
    }

    fn graph_of_all(&mut self) {
        let files: Arc<Vec<Node>> = Arc::new(
            program::source_files()
                .into_iter()
                .filter(|f| is_own(&source_file_info(*f)))
                .collect(),
        );
        let ids = Arc::new(self.ids.clone());
        let next = Arc::new(AtomicUsize::new(0));
        let threads: Vec<_> = (0..self.threads)
            .map(|_| {
                let (files, ids, next) = (files.clone(), ids.clone(), next.clone());
                program::spawn_seeded_thread(move || {
                    let mut out = Vec::new();
                    while let Some(&file) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                        out.push((ids[source_file_info(file).path()], graph_of(file, &ids)));
                    }
                    out
                })
            })
            .collect();
        self.graph = Graph::default();
        for t in threads {
            for (id, g) in t.join().expect("graph") {
                self.graph.put(id, g);
            }
        }
    }

    /// Checks `files` with new checkers of the current program. The first
    /// checker prints the types of `asked` in `first` before, and sends them.
    fn start(
        &self,
        queue: Arc<Queue>,
        threads: usize,
    ) -> Vec<std::thread::JoinHandle<(Vec<(FileId, Errors)>, Vec<Diagnosed>)>> {
        (0..threads)
            .map(|_| {
                let queue = queue.clone();
                program::spawn_seeded_thread(move || {
                    let mut c = new_checker();
                    let mut out = Vec::new();
                    while let Some(work) = queue.take() {
                        out.push((work.id, check(&mut c, work)));
                    }
                    (out, vec![Diagnosed(errors_of(c.get_global_diagnostics()))])
                })
            })
            .collect()
    }

    fn whole(&self, id: FileId) -> Work {
        let file = program::get_source_file_by_path(&self.paths[id as usize]);
        Work { id, file, units: None }
    }

    /// The statements of a file that name something in `changed`. `None` when
    /// there are none.
    fn part(&self, id: FileId, changed: &FxHashSet<Ref>) -> Option<Work> {
        let hit = self.graph.units(id, changed);
        if hit.is_empty() {
            return None;
        }
        let mut work = self.whole(id);
        if work.file.is_nil() {
            return None;
        }
        let statements = work.file.statements();
        let units: Vec<Node> = hit.iter().map(|&i| statements.get(i)).collect();
        // The errors of an export or a directive can lie elsewhere.
        let alone = source_file_info(work.file).comment_directives.is_empty()
            && !units.iter().any(|u| u.kind() == SyntaxKind::ExportDeclaration)
            && !self.whole_files;
        if alone && let Some(errors) = self.semantic.get(&id) {
            work.units = Some((units, errors.clone()));
        }
        Some(work)
    }

    fn check_files(
        &mut self,
        files: Vec<FileId>,
        _asked: Vec<Name>,
        limit: Option<usize>,
    ) -> (FxHashMap<FileId, Errors>, usize) {
        let work: Vec<Work> = files
            .iter()
            .map(|&id| self.whole(id))
            .filter(|w| w.file.is_some())
            .collect();
        let threads = limit.unwrap_or(self.threads).min(work.len()).max(1);
        let queue = Queue::new(work, threads);
        let mut errors = FxHashMap::default();
        for t in self.start(queue, threads) {
            let (own, globals) = t.join().expect("check");
            errors.extend(own);
            self.add_globals(globals);
        }
        (errors, threads)
    }

    fn add_globals(&mut self, globals: Vec<Diagnosed>) {
        for g in globals {
            for e in g.0.0 {
                if !self.global_errors.0.contains(&e) {
                    self.global_errors.0.push(e);
                }
            }
        }
    }

    /// The project after `files` changed on disk.
    fn edit(&mut self, files: &[String]) -> Answer {
        let known = |f: &String| {
            let cwd = self.np.host().get_current_directory();
            let path = tspath::to_path(f, &cwd, self.np.use_case_sensitive_file_names());
            self.np.files_by_path().contains_key(&path)
        };
        let config = files.iter().any(|f| f.ends_with(".json") && !known(f));
        self.change(files, config)
    }

    /// `json`: a config or a package.json changed, so all is read again.
    fn change(&mut self, files: &[String], json: bool) -> Answer {
        let start = Instant::now();
        let mut steps = Vec::new();
        let cwd = self.np.host().get_current_directory();
        let case = self.np.use_case_sensitive_file_names();
        let changed: Vec<Path> =
            files.iter().map(|f| tspath::to_path(f, &cwd, case)).collect();
        for path in &changed {
            self.cache.borrow_mut().remove(path);
        }
        let host: Rc<dyn CompilerHost> = Rc::new(WatchCompilerHost {
            compiler_host: ts_goport::frontend::compiler::new_compiler_host(
                &cwd,
                ts_goport::frontend::bundled::wrap_fs(ts_goport::frontend::vfs::osvfs_fs()),
                &ts_goport::frontend::bundled::lib_path(),
                None,
                None,
                None,
            ),
            cache: self.cache.clone(),
            config_parses: RefCell::default(),
        });
        // A file that came or went changes the config's list of files.
        let known = |p: &Path| self.np.files_by_path().contains_key(p);
        let listed = files
            .iter()
            .zip(&changed)
            .any(|(f, p)| !known(p) || !std::path::Path::new(f).exists());
        if json {
            let edit = self.edit_options;
            match program::live_load_config(&self.config, |o| edit(o, &self.args)) {
                Ok(options) => {
                    self.options = options;
                    self.config_error = None;
                }
                Err(e) => self.config_error = Some(e + "\n"),
            }
        } else if listed {
            let fs = ts_goport::frontend::bundled::wrap_fs(ts_goport::frontend::vfs::osvfs_fs());
            self.options.config =
                Rc::new(self.options.config.reload_file_names_of_parsed_command_line(&*fs));
        }
        // 1. The new program version.
        let old_version = self.version;
        let mut np = self.np.clone();
        let mut touched: Vec<Path> = Vec::new();
        // Each file costs a copy of the program's tables.
        let mut reused = !json && files.len() <= 50;
        if reused {
            let _scope = ts_goport::core::enter_program(None);
            let (mut gone, mut came, mut written) = (Vec::new(), Vec::new(), Vec::new());
            for (name, path) in files.iter().zip(&changed) {
                match (np.files_by_path().contains_key(path), std::path::Path::new(name).exists()) {
                    (true, true) => written.push(path),
                    (true, false) => gone.push(path.clone()),
                    (false, true) => came.push(tspath::resolve_path(&cwd, &[name])),
                    (false, false) => {}
                }
            }
            // First the files that move: what was written can import them.
            if !(gone.is_empty() && came.is_empty()) {
                let config = self.options.config.clone();
                match np.live_move_files(&gone, &came, config, host.clone()) {
                    Some((new, others)) => {
                        np = Rc::new(new);
                        touched = others;
                    }
                    None => reused = false,
                }
            }
            for path in written {
                let new = if reused { np.live_reuse_program(path, host.clone()).0 } else { None };
                match new {
                    Some(new) => np = Rc::new(new),
                    None => reused = false,
                }
            }
        }
        if !reused {
            np = new_frontend_program(&context::background(), host, self.options.config.clone())
                .expect("load");
        }
        steps.push(("parse", ms(start)));
        let version = program::new_program_version(&np, Some(old_version));
        self.np = np;
        self.version = version;
        steps.push(("version", ms(start)));
        let _scope = ts_goport::core::enter_program(Some(version));
        prime();
        // 2. What changed in the declarations.
        let gone: Vec<FileId> = if reused {
            let left = changed.iter().filter(|p| !self.np.files_by_path().contains_key(*p));
            left.filter_map(|p| self.ids.get(p)).copied().collect()
        } else {
            let left = self.graph.files.keys().copied();
            left.filter(|id| !self.np.files_by_path().contains_key(&self.paths[*id as usize])).collect()
        };
        for id in gone {
            self.semantic.remove(&id);
            self.syntax.remove(&id);
            self.graph.remove(id);
            self.prints.retain(|k, _| k.0 != id);
        }
        let look: Vec<Node> = if reused {
            for path in &changed {
                if self.np.files_by_path().contains_key(path) {
                    self.id(path);
                }
            }
            let all: FxHashSet<&Path> = changed.iter().chain(&touched).collect();
            let files = all.into_iter().map(program::get_source_file_by_path);
            files.filter(|f| f.is_some()).collect()
        } else {
            self.name_files();
            program::source_files()
        };
        let edited: FxHashSet<FileId> =
            changed.iter().filter_map(|p| self.ids.get(p)).copied().collect();
        let mut diffs: Vec<(FileId, Diff)> = Vec::new();
        for file in look.into_iter().filter(|f| is_own(&source_file_info(*f))) {
            let id = self.id_of(file);
            let known = self.graph.files.get(&id);
            if !edited.contains(&id)
                && known.is_some_and(|k| k.resolved == resolved_of(file, &self.ids))
            {
                continue;
            }
            let new = graph_of(file, &self.ids);
            diffs.push(match known {
                Some(old) => (id, graph::diff(old, &new)),
                None => (
                    id,
                    Diff {
                        exports: vec![graph::ALL.into()],
                        everything: new.global,
                        ..Diff::default()
                    },
                ),
            });
            self.graph.put(id, new);
            self.read_syntax(file);
        }
        if !reused || !touched.is_empty() {
            self.program_errors = errors_of(program::get_program_diagnostics());
        }
        steps.push(("graph", ms(start)));
        // 3. The edited files, and the types that only the checker knows.
        let everything = json || diffs.iter().any(|(_, d)| d.everything);
        let first: Vec<FileId> = diffs.iter().map(|(id, _)| *id).collect();
        let asked: Vec<(FileId, Vec<Name>)> = diffs
            .iter()
            .filter(|(_, d)| !d.doubts.is_empty())
            .map(|(id, d)| (*id, d.doubts.clone()))
            .collect();
        let missing: Vec<(FileId, Vec<Name>)> = asked
            .iter()
            .map(|(id, names)| {
                let names = names
                    .iter()
                    .filter(|n| !self.prints.contains_key(&(*id, (*n).clone())))
                    .cloned();
                (*id, names.collect::<Vec<_>>())
            })
            .filter(|(_, names)| !names.is_empty())
            .collect();
        let old_prints = (!missing.is_empty() && !everything).then(|| {
            let _old = ts_goport::core::enter_program(Some(old_version));
            let work: Vec<_> = missing
                .into_iter()
                .map(|(id, names)| {
                    let file = program::get_source_file_by_path(&self.paths[id as usize]);
                    (id, file, names)
                })
                .collect();
            program::spawn_seeded_thread(move || print_all(&mut new_checker(), &work))
        });
        let work: Vec<_> = asked
            .iter()
            .map(|(id, names)| {
                let file = program::get_source_file_by_path(&self.paths[*id as usize]);
                (*id, file, names.clone())
            })
            .collect();
        let queue = Queue::open();
        for &id in &first {
            queue.add([self.whole(id)]);
        }
        let (send, prints) = mpsc::channel();
        let lead = {
            let queue = queue.clone();
            program::spawn_seeded_thread(move || {
                let t = Instant::now();
                let mut c = new_checker();
                let made = ms(t);
                send.send(print_all(&mut c, &work)).expect("the engine waits");
                let mut out = Vec::new();
                while let Some(work) = queue.take() {
                    out.push((work.id, check(&mut c, work)));
                }
                (out, vec![Diagnosed(errors_of(c.get_global_diagnostics()))], made)
            })
        };
        let new_prints = prints.recv().expect("the types of the edited file");
        if let Some(t) = old_prints {
            self.prints.extend(t.join().expect("the types before the edit"));
        }
        let mut moved: Vec<(FileId, Ref)> = Vec::new();
        for (key, new) in new_prints {
            let old = self.prints.insert(key.clone(), new);
            if new.is_none() || old != Some(new) {
                moved.push((key.0, Ref::Local(key.1)));
            }
        }
        for (id, d) in &diffs {
            moved.extend(d.locals.iter().map(|n| (*id, Ref::Local(*n))));
            moved.extend(d.exports.iter().map(|n| (*id, Ref::Export(*id, *n))));
        }
        steps.push(("types", ms(start)));
        // 4. Who can see it.
        let skip: FxHashSet<FileId> = first.iter().copied().collect();
        let mut rest: Vec<Work> = if everything {
            self.prints.clear();
            let all = program::source_files();
            all.iter().map(|f| self.id_of(*f)).filter(|i| !skip.contains(i)).map(|i| self.whole(i)).collect()
        } else {
            let doubted: FxHashSet<(FileId, Name)> = asked
                .iter()
                .flat_map(|(id, names)| names.iter().map(|n| (*id, *n)))
                .collect();
            let reached = self.graph.affected(moved);
            for (id, refs) in &reached {
                for r in refs {
                    if let Ref::Local(n) = r
                        && !doubted.contains(&(*id, *n))
                    {
                        self.prints.remove(&(*id, *n));
                    }
                }
            }
            reached
                .iter()
                .filter(|(id, _)| !skip.contains(*id))
                .filter_map(|(id, refs)| self.part(*id, refs))
                .collect()
        };
        steps.push(("reach", ms(start)));
        rest.sort_by_key(|w| w.id);
        let checked = first.len() + rest.len();
        let units = rest.iter().map(|w| w.units.as_ref().map_or(0, |u| u.0.len())).sum();
        let helpers = (rest.len() / 4).min(self.threads - 1);
        queue.add(rest);
        queue.close(helpers + 1);
        let helpers = self.start(queue, helpers);
        let (mut errors, mut globals, made) = lead.join().expect("check");
        for t in helpers {
            let (own, g) = t.join().expect("check");
            errors.extend(own);
            globals.extend(g);
        }
        self.semantic.extend(errors);
        self.global_errors = Errors::default();
        self.add_globals(globals);
        steps.push(("check", ms(start)));
        drop(_scope);
        program::release_program_in_background(old_version);
        steps.push(("release", ms(start)));
        steps.push(("(new checker)", made));
        Answer { checked, units, reused, steps }
    }

    /// What the live checker does not do, if the config asks for it: errors in
    /// the config itself, and those that only the emit of declarations finds.
    fn cannot(&self) -> Option<String> {
        if let Some(e) = &self.config_error {
            return Some(format!("the config cannot be read: {}", e.trim_end()));
        }
        let config = &self.options.config;
        if !config.get_config_file_parsing_diagnostics().is_empty() {
            return Some("the config has errors".to_string());
        }
        let o = config.compiler_options();
        (o.declaration.is_true() || o.composite.is_true() || o.isolated_declarations.is_true())
            .then(|| "the config asks for declarations (declaration, composite)".to_string())
    }

    /// The files of the program and the configs it was read with.
    fn inputs(&self) -> (Vec<PathBuf>, Vec<PathBuf>) {
        let files = self.np.files.iter().map(|f| f.file_name());
        let files = files.filter(|f| f.starts_with('/')).map(PathBuf::from).collect();
        let config = &self.options.config;
        let more = config.extended_source_files().iter().map(PathBuf::from);
        (files, std::iter::once(PathBuf::from(config.config_name())).chain(more).collect())
    }

    /// All errors, as `tsc --noEmit --pretty false` prints them.
    fn report(&self) -> String {
        let mut out = String::new();
        let mut by_file: BTreeMap<&str, &Errors> = BTreeMap::new();
        let source = if !self.syntax.is_empty() {
            &self.syntax
        } else if !self.program_errors.0.is_empty() {
            for e in &self.program_errors.0 {
                out.push_str(&e.3);
            }
            return out;
        } else if !self.global_errors.0.is_empty() {
            for e in &self.global_errors.0 {
                out.push_str(&e.3);
            }
            &self.semantic
        } else {
            &self.semantic
        };
        for (id, e) in source {
            if !e.0.is_empty() {
                by_file.insert(&self.paths[*id as usize], e);
            }
        }
        for e in by_file.values() {
            for line in &e.0 {
                out.push_str(&line.3);
            }
        }
        out
    }
}

struct Diagnosed(Errors);

fn print_all(
    c: &mut Checker,
    work: &[(FileId, Node, Vec<Name>)],
) -> Vec<((FileId, Name), Option<u64>)> {
    let mut out = Vec::new();
    for (id, file, names) in work {
        out.extend(print_types(c, *file, names).into_iter().map(|(n, p)| ((*id, n), p)));
    }
    out
}

/// Files to check. A thread takes a few that stand together, because they
/// need the same types.
struct Queue {
    state: Mutex<QueueState>,
    wake: std::sync::Condvar,
}

struct QueueState {
    files: std::collections::VecDeque<Work>,
    closed: bool,
}

impl Queue {
    fn open() -> Arc<Queue> {
        Arc::new(Queue {
            state: Mutex::new(QueueState { files: Default::default(), closed: false }),
            wake: std::sync::Condvar::new(),
        })
    }

    fn new(files: Vec<Work>, threads: usize) -> Arc<Queue> {
        let q = Queue::open();
        q.add(files);
        q.close(threads);
        q
    }

    fn add(&self, files: impl IntoIterator<Item = Work>) {
        self.state.lock().expect("queue").files.extend(files);
        self.wake.notify_all();
    }

    fn close(&self, _threads: usize) {
        self.state.lock().expect("queue").closed = true;
        self.wake.notify_all();
    }

    fn take(&self) -> Option<Work> {
        let mut s = self.state.lock().expect("queue");
        loop {
            if let Some(f) = s.files.pop_front() {
                return Some(f);
            }
            if s.closed {
                return None;
            }
            s = self.wake.wait(s).expect("queue");
        }
    }
}

fn resolved_of(file: Node, ids: &FxHashMap<Path, FileId>) -> u64 {
    use std::hash::Hasher;
    let mut h = rustc_hash::FxHasher::default();
    for spec in source_file_info(file).imports.iter() {
        let to = program::get_resolved_module_from_module_specifier(file, spec);
        let id = to.and_then(|m| ids.get(&m.resolved_path)).copied();
        h.write_u32(spec.text_name().id());
        h.write_u32(id.map_or(u32::MAX, |i| i));
    }
    h.finish()
}

fn graph_of(file: Node, ids: &FxHashMap<Path, FileId>) -> FileGraph {
    let info = source_file_info(file);
    let mut to: FxHashMap<&str, FileId> = FxHashMap::default();
    for spec in info.imports.iter() {
        if let Some(m) = program::get_resolved_module_from_module_specifier(file, spec)
            && let Some(&id) = ids.get(&m.resolved_path)
        {
            to.insert(spec.text(), id);
        }
    }
    let mut graph = FileGraph::build(file, &|s| to.get(s).copied());
    graph.resolved = resolved_of(file, ids);
    graph
}

fn options(o: &mut CompilerOptions, args: &[String]) {
    o.no_emit = Tristate::True;
    o.pretty = Tristate::False;
    if let Some(roots) = args.first() {
        o.type_roots = Some(vec![roots.clone()]);
    }
}

fn threads() -> usize {
    let asked = std::env::var("LIVE_THREADS").ok().and_then(|n| n.parse().ok());
    asked.unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get()).min(8))
}

/// See `serve`. `stdio <tsconfig> [typeRoots]` is for tests: a line for each
/// command on stdin, `edit <file>...`, `errors` or `quit`.
pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_none_or(|a| a != "stdio" && a != "serve") {
        std::process::exit(serve::client(&args));
    }
    let t = std::thread::Builder::new()
        .stack_size(ts_goport::gostd::stack::max_stack_size())
        .spawn(move || if args[0] == "serve" { serve::serve(&args[1..]) } else { stdio(&args[1..]) })
        .expect("a thread");
    std::process::exit(i32::from(t.join().is_err()));
}

fn stdio(args: &[String]) {
    let start = Instant::now();
    let threads = threads();
    let mut e = Engine::load(&args[0], options, args[1..].to_vec(), threads);
    let mut out = std::io::stdout().lock();
    let count = |e: &Engine| e.report().lines().filter(|l| l.contains("error TS")).count();
    writeln!(
        out,
        "ready {:.0} ms, {} files, {} followed, {} errors, {} threads",
        ms(start),
        e.paths.len(),
        e.graph.files.len(),
        count(&e),
        threads
    )
    .expect("stdout");
    out.flush().expect("stdout");
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let mut words = line.split_whitespace();
        match words.next() {
            Some("edit") => {
                let files: Vec<String> = words.map(str::to_string).collect();
                let t = Instant::now();
                let a = e.edit(&files);
                let total = ms(t);
                let steps: Vec<String> =
                    a.steps.iter().map(|(n, t)| format!("{n} {t:.1}")).collect();
                writeln!(
                    out,
                    "done {total:.1} ms, {} errors, checked {} files, {} statements, reused {}, {}",
                    count(&e),
                    a.checked,
                    a.units,
                    a.reused,
                    steps.join(", ")
                )
                .expect("stdout");
            }
            Some("errors") => {
                let text = e.report();
                writeln!(out, "errors {}", text.len()).expect("stdout");
                out.write_all(text.as_bytes()).expect("stdout");
            }
            Some("quit") => break,
            _ => writeln!(out, "unknown").expect("stdout"),
        }
        out.flush().expect("stdout");
    }
    }
