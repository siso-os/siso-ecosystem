//! Parallel wire-graph builder: what production loads, import cycles, walls between folders, slices no test loads and
//! imports that resolve to nothing.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Read as _;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::config::{GraphConfig, discover_roots};
use crate::json::{push_json_str, push_str_array};
use crate::lexer::{RefKind, ScanResult, scan_module};
use crate::resolve::{PackageEntry, Resolution, load_packages_from_disk, load_packages_from_memory, resolve_spec};
use crate::walk::{WIRE_SKIP_DIRS, list_disk_files};

const TEST_SEGMENTS: &[&str] = &["test", "tests", "__tests__", "fixtures"];
const CHUNK_SIZE: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub kind: RefKind,
    pub spec: String,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrokenImport {
    pub from: String,
    pub spec: String,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WallViolation {
    pub from: String,
    pub to: String,
    pub spec: String,
    pub line: usize,
    pub rule: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileClass {
    ReachableFromProd,
    TypeOnlyReachable,
    UnwiredOrphan,
}

impl FileClass {
    pub fn as_str(self) -> &'static str {
        match self {
            FileClass::ReachableFromProd => "REACHABLE_FROM_PROD",
            FileClass::TypeOnlyReachable => "TYPE_ONLY_REACHABLE",
            FileClass::UnwiredOrphan => "UNWIRED_ORPHAN",
        }
    }
}

#[derive(Debug, Clone)]
pub struct WireGraph {
    pub files: Vec<String>,
    pub out: BTreeMap<String, Vec<Edge>>,
    pub broken: Vec<BrokenImport>,
    pub opaque_dynamic: Vec<BrokenImport>,
}

#[derive(Debug, Clone)]
pub struct WireReport {
    pub prod_roots: Vec<String>,
    pub missing_roots: Vec<String>,
    pub classes: BTreeMap<String, FileClass>,
    pub reachable_count: usize,
    pub product_count: usize,
    pub reachable_chains: BTreeMap<String, Vec<String>>,
    /// Files that ship and that nothing but tests loads.
    pub test_only: Vec<String>,
    pub cycles: Vec<Vec<String>>,
    pub walls: Vec<WallViolation>,
    pub untested_slices: Vec<String>,
    pub broken_imports: Vec<BrokenImport>,
    pub opaque_dynamic: Vec<BrokenImport>,
    pub max_unused: Option<usize>,
    pub failures: Vec<String>,
    pub total_repo_files: usize,
    pub scanned_files: usize,
}

const SOURCE_EXTS: &[&str] = &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];

#[inline]
pub fn is_source(path: &str) -> bool {
    let Some((stem, ext)) = path.rsplit_once('.') else {
        return false;
    };
    SOURCE_EXTS.contains(&ext) && !stem.ends_with(".d")
}

/// Whether the file is `<name>.<kind>.<source extension>`, such as `a.test.ts`.
fn has_kind(path: &str, kinds: &[&str]) -> bool {
    path.rsplit_once('.').is_some_and(|(stem, ext)| {
        SOURCE_EXTS.contains(&ext) && stem.rsplit_once('.').is_some_and(|(_, kind)| kinds.contains(&kind))
    })
}

#[inline]
pub fn is_test_file(path: &str) -> bool {
    has_kind(path, &["test", "spec"])
}

fn top(path: &str) -> &str {
    path.split('/').next().unwrap_or("")
}

impl GraphConfig {
    pub fn is_test_side(&self, path: &str) -> bool {
        if has_kind(path, &["test", "spec", "test-util", "drill"])
            || self.test_paths.iter().any(|p| path.starts_with(p.as_str()))
        {
            return true;
        }
        let mut parts = path.split('/').peekable();
        while let Some(seg) = parts.next() {
            if parts.peek().is_some() && TEST_SEGMENTS.contains(&seg) {
                return true;
            }
        }
        false
    }

    fn in_scope_dir(&self, path: &str) -> bool {
        self.scope.is_empty() || self.scope.iter().any(|d| d == top(path))
    }

    pub fn in_scope(&self, path: &str) -> bool {
        self.in_scope_dir(path) && is_source(path) && !self.is_test_side(path)
    }

    /// The child of an isolated folder that holds the file: ("services", "billing") for services/billing/x.ts.
    pub fn island_of<'a>(&self, path: &'a str) -> Option<(&'a str, &'a str)> {
        let mut it = path.split('/');
        let (first, second, _) = (it.next()?, it.next()?, it.next()?);
        (second != "fixtures" && self.isolated.iter().any(|d| d == first)).then_some((first, second))
    }

    fn product_node(&self, path: &str) -> bool {
        !self.is_test_side(path)
    }
}

fn in_fixtures(path: &str) -> bool {
    path.split('/').any(|s| s == "fixtures")
}

fn scan_files_parallel(root: &Path, files: &[String], threads: usize) -> Result<Vec<ScanResult>, String> {
    let n = files.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let worker_count = threads.max(1).min(n.div_ceil(CHUNK_SIZE).max(1));
    let next_chunk = AtomicUsize::new(0);
    let total_chunks = n.div_ceil(CHUNK_SIZE);

    let per_worker: Result<Vec<Vec<(usize, ScanResult)>>, String> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let idx_ref = &next_chunk;
            handles.push(s.spawn(move || -> Result<Vec<(usize, ScanResult)>, String> {
                let mut local = Vec::new();
                let mut buf: Vec<u8> = Vec::with_capacity(16 * 1024);
                loop {
                    let chunk_id = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if chunk_id >= total_chunks {
                        break;
                    }
                    let start = chunk_id * CHUNK_SIZE;
                    let end = (start + CHUNK_SIZE).min(n);
                    for idx in start..end {
                        let Some(rel) = files.get(idx) else {
                            break;
                        };
                        buf.clear();
                        let full = root.join(rel);
                        let mut f = File::open(&full).map_err(|e| format!("open {rel}: {e}"))?;
                        f.read_to_end(&mut buf).map_err(|e| format!("read {rel}: {e}"))?;
                        let scan = match std::str::from_utf8(&buf) {
                            Ok(text) => scan_module(text),
                            Err(_) => {
                                let lossy = String::from_utf8_lossy(&buf);
                                scan_module(lossy.as_ref())
                            }
                        };
                        local.push((idx, scan));
                    }
                }
                Ok(local)
            }));
        }
        let mut collected = Vec::with_capacity(worker_count);
        for h in handles {
            match h.join() {
                Ok(res) => collected.push(res?),
                Err(_) => return Err("wire-graph lexer worker panicked".to_string()),
            }
        }
        Ok(collected)
    });

    let mut out = vec![ScanResult::default(); n];
    for batch in per_worker? {
        for (idx, scan) in batch {
            if let Some(slot) = out.get_mut(idx) {
                *slot = scan;
            }
        }
    }
    Ok(out)
}

fn assemble_graph(
    initial_files: Vec<String>,
    scans: Vec<ScanResult>,
    file_set: &HashSet<&str>,
    pkgs: &HashMap<String, PackageEntry>,
    read_extra: &dyn Fn(&str) -> Option<String>,
) -> WireGraph {
    let mut out: BTreeMap<String, Vec<Edge>> = BTreeMap::new();
    let mut broken = Vec::new();
    let mut opaque_dynamic = Vec::new();
    let mut seen: HashSet<String> = initial_files.iter().cloned().collect();
    let mut extra_queue: VecDeque<String> = VecDeque::new();

    for (file, scan) in initial_files.into_iter().zip(scans) {
        for line in scan.opaque_dynamic {
            opaque_dynamic.push(BrokenImport { from: file.clone(), spec: "<non-literal import()>".to_string(), line });
        }
        let mut edges = Vec::with_capacity(scan.refs.len());
        for r in scan.refs {
            match resolve_spec(&file, &r.spec, file_set, pkgs) {
                Resolution::Unresolved => {
                    broken.push(BrokenImport { from: file.clone(), spec: r.spec, line: r.line });
                }
                Resolution::External => {}
                Resolution::File(to) => {
                    if !seen.contains(&to) && is_source(&to) {
                        seen.insert(to.clone());
                        extra_queue.push_back(to.clone());
                    }
                    edges.push(Edge { from: file.clone(), to, kind: r.kind, spec: r.spec, line: r.line });
                }
            }
        }
        out.insert(file, edges);
    }

    while let Some(file) = extra_queue.pop_front() {
        let mut edges = Vec::new();
        if let Some(text) = read_extra(&file) {
            let scan = scan_module(&text);
            for line in scan.opaque_dynamic {
                opaque_dynamic.push(BrokenImport {
                    from: file.clone(),
                    spec: "<non-literal import()>".to_string(),
                    line,
                });
            }
            for r in scan.refs {
                match resolve_spec(&file, &r.spec, file_set, pkgs) {
                    Resolution::Unresolved => {
                        broken.push(BrokenImport { from: file.clone(), spec: r.spec, line: r.line });
                    }
                    Resolution::External => {}
                    Resolution::File(to) => {
                        if !seen.contains(&to) && is_source(&to) {
                            seen.insert(to.clone());
                            extra_queue.push_back(to.clone());
                        }
                        edges.push(Edge { from: file.clone(), to, kind: r.kind, spec: r.spec, line: r.line });
                    }
                }
            }
        }
        out.insert(file, edges);
    }

    let files: Vec<String> = out.keys().cloned().collect();
    WireGraph { files, out, broken, opaque_dynamic }
}

pub fn build_wire_graph_disk(root: &Path, threads: usize) -> Result<(Vec<String>, WireGraph), String> {
    let all_files = list_disk_files(root, WIRE_SKIP_DIRS, threads)?;
    let file_set: HashSet<&str> = all_files.iter().map(String::as_str).collect();
    let pkgs = load_packages_from_disk(root, &all_files)?;
    let ts_files: Vec<String> = all_files.iter().filter(|p| is_source(p)).cloned().collect();
    let scans = scan_files_parallel(root, &ts_files, threads)?;
    let graph = assemble_graph(ts_files, scans, &file_set, &pkgs, &|rel| fs::read_to_string(root.join(rel)).ok());
    Ok((all_files, graph))
}

pub fn build_wire_graph_memory(files: &BTreeMap<String, String>) -> Result<WireGraph, String> {
    let file_set: HashSet<&str> = files.keys().map(String::as_str).collect();
    let pkgs = load_packages_from_memory(files)?;
    let ts_files: Vec<String> = files.keys().filter(|p| is_source(p)).cloned().collect();
    let scans: Vec<ScanResult> =
        ts_files.iter().map(|p| files.get(p).map_or_else(ScanResult::default, |s| scan_module(s))).collect();
    Ok(assemble_graph(ts_files, scans, &file_set, &pkgs, &|rel| files.get(rel).cloned()))
}

struct IndexedEdges {
    runtime_all: Vec<Vec<usize>>,
    all: Vec<Vec<usize>>,
    prod: Vec<Vec<usize>>,
    index_of: HashMap<String, usize>,
}

impl IndexedEdges {
    fn build(g: &WireGraph, cfg: &GraphConfig) -> Self {
        let n = g.files.len();
        let mut index_of = HashMap::with_capacity(n);
        for (i, f) in g.files.iter().enumerate() {
            index_of.insert(f.clone(), i);
        }
        let mut runtime_all = Vec::with_capacity(n);
        let mut all = Vec::with_capacity(n);
        let mut prod = Vec::with_capacity(n);

        for f in &g.files {
            let mut ra = Vec::new();
            let mut aa = Vec::new();
            let mut pp = Vec::new();
            if let Some(edges) = g.out.get(f) {
                for e in edges {
                    let Some(&to_id) = index_of.get(&e.to) else {
                        continue;
                    };
                    let is_rt = e.kind.is_runtime();
                    let is_p = !cfg.is_test_side(&e.to);
                    aa.push(to_id);
                    if is_rt {
                        ra.push(to_id);
                    }
                    if is_p {
                        pp.push(to_id);
                    }
                }
            }
            for list in [&mut ra, &mut aa, &mut pp] {
                list.sort_unstable();
                list.dedup();
                // `g.files` is sorted, so the order of the ids is the order of the paths.
            }
            runtime_all.push(ra);
            all.push(aa);
            prod.push(pp);
        }

        Self { runtime_all, all, prod, index_of }
    }

    fn bfs(&self, adj: &[Vec<usize>], roots: &[String]) -> Vec<Option<Option<usize>>> {
        let n = adj.len();
        // None = unvisited, Some(None) = root, Some(Some(parent)) = reached from parent.
        let mut parent: Vec<Option<Option<usize>>> = vec![None; n];
        let mut queue: VecDeque<usize> = VecDeque::new();
        for r in roots {
            if let Some(&id) = self.index_of.get(r.as_str())
                && let Some(slot) = parent.get_mut(id)
                && slot.is_none()
            {
                *slot = Some(None);
                queue.push_back(id);
            }
        }
        while let Some(u) = queue.pop_front() {
            let Some(neigh) = adj.get(u) else {
                continue;
            };
            for &v in neigh {
                if let Some(slot) = parent.get_mut(v)
                    && slot.is_none()
                {
                    *slot = Some(Some(u));
                    queue.push_back(v);
                }
            }
        }
        parent
    }

    fn bfs_ids(&self, adj: &[Vec<usize>], roots: &[usize]) -> Vec<bool> {
        let n = adj.len();
        let mut seen = vec![false; n];
        let mut queue: VecDeque<usize> = VecDeque::new();
        for &id in roots {
            if let Some(slot) = seen.get_mut(id)
                && !*slot
            {
                *slot = true;
                queue.push_back(id);
            }
        }
        while let Some(u) = queue.pop_front() {
            let Some(neigh) = adj.get(u) else {
                continue;
            };
            for &v in neigh {
                if let Some(slot) = seen.get_mut(v)
                    && !*slot
                {
                    *slot = true;
                    queue.push_back(v);
                }
            }
        }
        seen
    }
}

fn chain_to_indexed(files: &[String], parent: &[Option<Option<usize>>], start_id: usize) -> Vec<String> {
    if !matches!(parent.get(start_id), Some(Some(_))) {
        return Vec::new();
    }
    let mut chain = Vec::new();
    let mut cur = Some(start_id);
    while let Some(id) = cur {
        if chain.len() > parent.len() {
            break;
        }
        if let Some(name) = files.get(id) {
            chain.push(name.clone());
        }
        cur = parent.get(id).and_then(|entry| *entry).flatten();
    }
    chain.reverse();
    chain
}

struct WorkFrame<'a> {
    node: &'a str,
    adj: Vec<&'a str>,
    at: usize,
}

fn find_cycles(
    g: &WireGraph,
    nodes: &BTreeSet<&str>,
    follow: &dyn Fn(&Edge) -> bool,
    held: &HashSet<&str>,
) -> Vec<Vec<String>> {
    let adj_of = |file: &str| -> Vec<&str> {
        let Some(edges) = g.out.get(file) else {
            return Vec::new();
        };
        let mut set: BTreeSet<&str> = BTreeSet::new();
        for e in edges {
            if follow(e) && nodes.contains(e.to.as_str()) {
                set.insert(e.to.as_str());
            }
        }
        set.into_iter().collect()
    };

    let mut index: HashMap<&str, usize> = HashMap::new();
    let mut low: HashMap<&str, usize> = HashMap::new();
    let mut on_stack: HashSet<&str> = HashSet::new();
    let mut tarjan_stack: Vec<&str> = Vec::new();
    let mut comps: Vec<Vec<&str>> = Vec::new();
    let mut next_idx = 0usize;

    for &start in nodes {
        if index.contains_key(start) {
            continue;
        }
        let mut work: Vec<WorkFrame<'_>> = Vec::new();
        index.insert(start, next_idx);
        low.insert(start, next_idx);
        next_idx += 1;
        tarjan_stack.push(start);
        on_stack.insert(start);
        work.push(WorkFrame { node: start, adj: adj_of(start), at: 0 });

        while let Some(top) = work.last_mut() {
            if let Some(&w) = top.adj.get(top.at) {
                top.at += 1;
                if !index.contains_key(w) {
                    index.insert(w, next_idx);
                    low.insert(w, next_idx);
                    next_idx += 1;
                    tarjan_stack.push(w);
                    on_stack.insert(w);
                    work.push(WorkFrame { node: w, adj: adj_of(w), at: 0 });
                } else if on_stack.contains(w) {
                    let cur_low = low.get(top.node).copied().unwrap_or(0);
                    let w_idx = index.get(w).copied().unwrap_or(0);
                    if w_idx < cur_low {
                        low.insert(top.node, w_idx);
                    }
                }
                continue;
            }
            let finished = match work.pop() {
                Some(f) => f.node,
                None => break,
            };
            let fin_low = low.get(finished).copied().unwrap_or(0);
            if let Some(parent) = work.last() {
                let p_low = low.get(parent.node).copied().unwrap_or(0);
                if fin_low < p_low {
                    low.insert(parent.node, fin_low);
                }
            }
            if fin_low != index.get(finished).copied().unwrap_or(0) {
                continue;
            }
            let mut comp = Vec::new();
            while let Some(n) = tarjan_stack.pop() {
                on_stack.remove(n);
                comp.push(n);
                if n == finished {
                    break;
                }
            }
            comp.sort_unstable();
            comps.push(comp);
        }
    }

    let mut cycles = Vec::new();
    for comp in comps {
        let Some(&first) = comp.iter().find(|&&f| !held.contains(f)) else {
            continue;
        };
        if comp.len() == 1 {
            let self_loop = g.out.get(first).is_some_and(|edges| edges.iter().any(|e| follow(e) && e.to == first));
            if !self_loop {
                continue;
            }
        }
        let comp_set: HashSet<&str> = comp.iter().copied().collect();
        let mut parent: HashMap<&str, &str> = HashMap::new();
        let mut queue: VecDeque<&str> = VecDeque::new();
        queue.push_back(first);
        let mut found: Vec<String> = Vec::new();
        'bfs: while let Some(cur) = queue.pop_front() {
            let mut neigh: BTreeSet<&str> = BTreeSet::new();
            if let Some(edges) = g.out.get(cur) {
                for e in edges {
                    if follow(e) && comp_set.contains(e.to.as_str()) {
                        neigh.insert(e.to.as_str());
                    }
                }
            }
            for n in neigh {
                if n == first {
                    let mut path = vec![first.to_string()];
                    let mut rev = Vec::new();
                    let mut p = cur;
                    while p != first {
                        rev.push(p.to_string());
                        match parent.get(p) {
                            Some(&prev) => p = prev,
                            None => break,
                        }
                    }
                    rev.reverse();
                    path.extend(rev);
                    path.push(first.to_string());
                    found = path;
                    break 'bfs;
                }
                if parent.contains_key(n) {
                    continue;
                }
                parent.insert(n, cur);
                queue.push_back(n);
            }
        }
        if !found.is_empty() {
            cycles.push(found);
        }
    }
    cycles.sort_by_key(|c| c.join(">"));
    cycles
}

fn wall_between(cfg: &GraphConfig, from: &str, to: &str) -> Option<&'static str> {
    if let (Some(a), Some(b)) = (cfg.island_of(from), cfg.island_of(to))
        && a.0 == b.0
        && a.1 != b.1
    {
        return Some("ISOLATION_VIOLATION");
    }
    let (a, b) = (top(from), top(to));
    cfg.layers.iter().any(|l| l.lower == a && l.upper.iter().any(|u| u == b)).then_some("LAYER_VIOLATION")
}

fn find_wall_violations(g: &WireGraph, cfg: &GraphConfig) -> Vec<WallViolation> {
    let mut out = Vec::new();
    for e in g.files.iter().filter(|f| !in_fixtures(f)).filter_map(|f| g.out.get(f)).flatten() {
        if !in_fixtures(&e.to)
            && let Some(rule) = wall_between(cfg, &e.from, &e.to)
        {
            out.push(WallViolation {
                from: e.from.clone(),
                to: e.to.clone(),
                spec: e.spec.clone(),
                line: e.line,
                rule,
            });
        }
    }
    out
}

/// The nearest folder above the file that has a slice.json or package.json of its own, else its first two folders.
fn wire_slice_of(file_set: &HashSet<&str>, file: &str) -> String {
    let mut dir = file;
    while let Some((up, _)) = dir.rsplit_once('/') {
        dir = up;
        if ["slice.json", "package.json"].iter().any(|m| file_set.contains(format!("{dir}/{m}").as_str())) {
            return dir.to_string();
        }
    }
    let mut dirs: Vec<&str> = file.split('/').collect();
    dirs.pop();
    dirs.truncate(2);
    if dirs.is_empty() { ".".to_string() } else { dirs.join("/") }
}

fn untested_slices(
    file_set: &HashSet<&str>,
    running: &[&str],
    files: &[String],
    tested: &[Option<Option<usize>>],
    cfg: &GraphConfig,
) -> Vec<String> {
    let mut covered: HashSet<String> = HashSet::new();
    for (id, slot) in tested.iter().enumerate() {
        if slot.is_some()
            && let Some(f) = files.get(id)
            && !cfg.is_test_side(f)
        {
            covered.insert(wire_slice_of(file_set, f));
        }
    }
    let mut missing: BTreeSet<String> = BTreeSet::new();
    for &f in running {
        let s = wire_slice_of(file_set, f);
        if !covered.contains(&s) {
            missing.insert(s);
        }
    }
    missing.into_iter().collect()
}

pub fn run_wire_graph(repo_root: &Path, threads: usize, cfg: &GraphConfig) -> Result<WireReport, String> {
    let (all_files, graph) = build_wire_graph_disk(repo_root, threads)?;
    let file_set: HashSet<&str> = all_files.iter().map(String::as_str).collect();
    let mut cfg = cfg.clone();
    if cfg.roots.is_empty() {
        cfg.roots = discover_roots(repo_root, &all_files, &file_set)?;
        if cfg.roots.is_empty() {
            return Err("no production root: no package.json names a source file in main, bin or exports. \
                Pass --roots, or list them under \"roots\" in fast-graph.json"
                .to_string());
        }
    }
    let root_pkg_json = fs::read_to_string(repo_root.join("package.json")).unwrap_or_default();
    Ok(check_wiring(&file_set, &graph, &cfg, &root_pkg_json, all_files.len()))
}

pub fn check_wiring(
    file_set: &HashSet<&str>,
    g: &WireGraph,
    cfg: &GraphConfig,
    root_pkg_json: &str,
    total_repo_files: usize,
) -> WireReport {
    let held: HashSet<&str> = cfg.held_cycles.iter().map(String::as_str).collect();
    let imported = |e: &Edge| e.kind.is_runtime() && e.kind != RefKind::Url;
    let idx = IndexedEdges::build(g, cfg);

    let missing_roots: Vec<String> = cfg
        .roots
        .iter()
        .filter(|r| !g.out.contains_key(r.as_str()) || !file_set.contains(r.as_str()))
        .cloned()
        .collect();

    let live = idx.bfs(&idx.runtime_all, &cfg.roots);
    let typed = idx.bfs(&idx.all, &cfg.roots);
    let test_files: Vec<String> = g.files.iter().filter(|f| is_test_file(f)).cloned().collect();
    let by_tests = idx.bfs(&idx.runtime_all, &test_files);

    let mut classes = BTreeMap::new();
    let mut reachable_chains = BTreeMap::new();
    let mut reachable_files: Vec<&str> = Vec::new();
    let mut live_flags: Vec<bool> = vec![false; g.files.len()];
    for (id, file) in g.files.iter().enumerate() {
        let is_live = live.get(id).is_some_and(Option::is_some);
        if let Some(slot) = live_flags.get_mut(id) {
            *slot = is_live;
        }
        if !cfg.in_scope(file) {
            continue;
        }
        if is_live {
            classes.insert(file.clone(), FileClass::ReachableFromProd);
            reachable_chains.insert(file.clone(), chain_to_indexed(&g.files, &live, id));
            reachable_files.push(file.as_str());
        } else if typed.get(id).is_some_and(Option::is_some) {
            classes.insert(file.clone(), FileClass::TypeOnlyReachable);
        } else {
            classes.insert(file.clone(), FileClass::UnwiredOrphan);
        }
    }

    let prod_nodes: BTreeSet<&str> = g.files.iter().filter(|f| cfg.product_node(f)).map(String::as_str).collect();
    let cycles = find_cycles(g, &prod_nodes, &imported, &held);
    let walls: Vec<WallViolation> =
        find_wall_violations(g, cfg).into_iter().filter(|w| cfg.product_node(&w.from)).collect();
    let untested = untested_slices(file_set, &reachable_files, &g.files, &by_tests, cfg);
    let broken_imports: Vec<BrokenImport> = g.broken.iter().filter(|b| cfg.product_node(&b.from)).cloned().collect();
    let opaque_dynamic: Vec<BrokenImport> = g
        .opaque_dynamic
        .iter()
        .filter(|b| idx.index_of.get(b.from.as_str()).is_some_and(|&id| live_flags.get(id).copied().unwrap_or(false)))
        .cloned()
        .collect();

    // A file that neither production nor one of the repository's own tools loads is there for its tests only.
    let mut starts: Vec<usize> = cfg.roots.iter().filter_map(|r| idx.index_of.get(r.as_str()).copied()).collect();
    // package.json scripts name the tools they run: a path right after a space.
    let named: Vec<&str> =
        root_pkg_json.match_indices(' ').filter_map(|(pos, _)| root_pkg_json.get(pos + 1..)).collect();
    for (id, f) in g.files.iter().enumerate() {
        if (!cfg.in_scope_dir(f) && !cfg.is_test_side(f)) || named.iter().any(|t| t.starts_with(f.as_str())) {
            starts.push(id);
        }
    }
    let used = idx.bfs_ids(&idx.prod, &starts);
    let test_only: Vec<String> = g
        .files
        .iter()
        .enumerate()
        .filter(|&(id, f)| cfg.in_scope(f) && !used.get(id).copied().unwrap_or(false))
        .map(|(_, f)| f.clone())
        .collect();

    let mut failures = Vec::new();
    for r in &missing_roots {
        failures.push(format!("MISSING_ROOT {r}: a declared production root is not on disk"));
    }
    for c in &cycles {
        failures.push(format!("CYCLE {}", c.join(" -> ")));
    }
    for w in &walls {
        failures.push(format!("{} {}:{} imports {} ({})", w.rule, w.from, w.line, w.spec, w.to));
    }
    for s in &untested {
        failures.push(format!("UNTESTED_SLICE {s}: production runs it and no test loads it"));
    }
    for b in &broken_imports {
        failures.push(format!("BROKEN_IMPORT {}:{} cannot resolve {}", b.from, b.line, b.spec));
    }
    if let Some(max) = cfg.max_unused
        && test_only.len() > max
    {
        failures.push(format!(
            "UNUSED {} files, {max} allowed: start the new one, delete it, or name it *.test-util.ts if only tests need it",
            test_only.len()
        ));
    }

    WireReport {
        prod_roots: cfg.roots.clone(),
        missing_roots,
        reachable_count: reachable_files.len(),
        product_count: classes.len(),
        classes,
        reachable_chains,
        test_only,
        cycles,
        walls,
        untested_slices: untested,
        broken_imports,
        opaque_dynamic,
        max_unused: cfg.max_unused,
        failures,
        total_repo_files,
        scanned_files: g.files.len(),
    }
}

impl WireReport {
    pub fn summary_line(&self) -> String {
        format!(
            "wire-graph: {} production roots load {} of {} product files; {} are used by nothing but tests; {} failure(s)",
            self.prod_roots.len(),
            self.reachable_count,
            self.product_count,
            self.test_only.len(),
            self.failures.len()
        )
    }

    pub fn to_text(&self) -> String {
        let mut lines = Vec::with_capacity(1 + self.opaque_dynamic.len() + self.failures.len());
        lines.push(self.summary_line());
        for o in &self.opaque_dynamic {
            lines.push(format!("NOTE {}:{} has an import() the graph cannot follow", o.from, o.line));
        }
        lines.extend(self.failures.iter().cloned());
        let mut out = lines.join("\n");
        out.push('\n');
        out
    }

    pub fn explain(&self, file: &str) -> String {
        if let Some(chain) = self.reachable_chains.get(file) {
            return format!("REACHABLE_FROM_PROD {}\n", chain.join("\n  -> "));
        }
        let verdict = self.classes.get(file).map_or("NOT_IN_SCOPE", |c| c.as_str());
        format!("{verdict} {file}\n")
    }

    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(1024);
        out.push('{');
        out.push_str("\"roots\":");
        out.push_str(&self.prod_roots.len().to_string());
        out.push_str(",\"loaded\":");
        out.push_str(&self.reachable_count.to_string());
        out.push_str(",\"product\":");
        out.push_str(&self.product_count.to_string());
        out.push_str(",\"testOnly\":");
        out.push_str(&self.test_only.len().to_string());
        out.push_str(",\"failureCount\":");
        out.push_str(&self.failures.len().to_string());
        out.push_str(",\"failures\":");
        push_str_array(&mut out, &self.failures);
        out.push_str(",\"missingRoots\":");
        push_str_array(&mut out, &self.missing_roots);
        out.push_str(",\"cycles\":[");
        for (i, c) in self.cycles.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_str_array(&mut out, c);
        }
        out.push_str("],\"walls\":[");
        for (i, w) in self.walls.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"rule\":");
            push_json_str(&mut out, w.rule);
            out.push_str(",\"from\":");
            push_json_str(&mut out, &w.from);
            out.push_str(",\"to\":");
            push_json_str(&mut out, &w.to);
            out.push_str(",\"spec\":");
            push_json_str(&mut out, &w.spec);
            out.push_str(",\"line\":");
            out.push_str(&w.line.to_string());
            out.push('}');
        }
        out.push_str("],\"untestedSlices\":");
        push_str_array(&mut out, &self.untested_slices);
        out.push_str(",\"brokenImports\":[");
        for (i, b) in self.broken_imports.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"from\":");
            push_json_str(&mut out, &b.from);
            out.push_str(",\"spec\":");
            push_json_str(&mut out, &b.spec);
            out.push_str(",\"line\":");
            out.push_str(&b.line.to_string());
            out.push('}');
        }
        out.push_str("],\"opaqueDynamic\":[");
        for (i, o) in self.opaque_dynamic.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"from\":");
            push_json_str(&mut out, &o.from);
            out.push_str(",\"spec\":");
            push_json_str(&mut out, &o.spec);
            out.push_str(",\"line\":");
            out.push_str(&o.line.to_string());
            out.push('}');
        }
        out.push_str("],\"maxUnused\":");
        out.push_str(&self.max_unused.map_or_else(|| "null".to_string(), |n| n.to_string()));
        out.push_str(",\"testOnlyFiles\":");
        push_str_array(&mut out, &self.test_only);
        out.push_str(",\"totalRepoFiles\":");
        out.push_str(&self.total_repo_files.to_string());
        out.push_str(",\"scannedFiles\":");
        out.push_str(&self.scanned_files.to_string());
        out.push_str(",\"summary\":");
        push_json_str(&mut out, &self.summary_line());
        out.push_str("}\n");
        out
    }
}
