//! Parallel impact-graph builder: who imports whom, and the tests of each slice, so a change runs only the tests it can reach.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read as _;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::config::GraphConfig;
use crate::json::{Json, parse_json, push_json_str, push_str_array};
use crate::lexer::{RefKind, scan_module};
use crate::walk::{list_git_tree_files, posix_basename, posix_dirname, posix_join};
use crate::wire_graph::{is_source, is_test_file};

const MANIFESTS: &[&str] = &["slice.json", "module.json", "package.json"];
const CHUNK_SIZE: usize = 64;

#[derive(Debug, Clone)]
struct WorkspacePackage {
    dir: String,
    exports: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct ImpactGraph {
    pub files: Vec<String>,
    pub imports: BTreeMap<String, Vec<String>>,
    pub importers: BTreeMap<String, Vec<String>>,
    pub tests: Vec<String>,
    pub slices: Vec<String>,
    pub tests_by_slice: BTreeMap<String, Vec<String>>,
    pub edge_count: usize,
    pub dangling: usize,
}

/// Whether the impact graph holds the file. `roots` empty: it holds the whole repository.
pub fn in_graph_roots(path: &str, roots: &[String]) -> bool {
    let top = path.split_once('/').map_or("", |(top, _)| top);
    (roots.is_empty() || roots.iter().any(|r| r == top))
        && !path.split('/').any(|seg| matches!(seg, "node_modules" | ".out" | ".work" | "scratch"))
}

fn has_any_ext(base: &str) -> bool {
    let name = posix_basename(base);
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn package_of(path: &str, text: &str) -> Result<Option<(String, WorkspacePackage)>, String> {
    let val = parse_json(text).map_err(|e| format!("{path}: package.json is not JSON ({e})"))?;
    let Some(obj) = val.as_object() else {
        return Ok(None);
    };
    let Some(name) = obj.get("name").and_then(Json::as_str) else {
        return Ok(None);
    };
    let mut exports = BTreeMap::new();
    if let Some(ex) = obj.get("exports") {
        if let Some(s) = ex.as_str() {
            exports.insert(".".to_string(), s.to_string());
        } else if let Some(ex_obj) = ex.as_object() {
            for (k, target) in ex_obj {
                if let Some(s) = target.as_str() {
                    exports.insert(k.clone(), s.to_string());
                } else if let Some(def) = target.get("default").and_then(Json::as_str) {
                    exports.insert(k.clone(), def.to_string());
                }
            }
        }
    }
    if !exports.contains_key(".")
        && let Some(main) = obj.get("main").and_then(Json::as_str)
    {
        exports.insert(".".to_string(), main.to_string());
    }
    Ok(Some((name.to_string(), WorkspacePackage { dir: posix_dirname(path).to_string(), exports })))
}

fn first_existing(file_set: &HashSet<&str>, base: &str) -> Option<String> {
    if file_set.contains(base) {
        return Some(base.to_string());
    }
    if let Some(stem) = base.strip_suffix(".js") {
        let ts = format!("{stem}.ts");
        if file_set.contains(ts.as_str()) {
            return Some(ts);
        }
    }
    if has_any_ext(base) {
        return None;
    }
    for cand_suffix in [
        ".ts",
        ".tsx",
        "/index.ts",
        "/index.tsx",
        ".js",
        ".jsx",
        ".mts",
        ".cts",
        ".mjs",
        ".cjs",
        "/index.js",
        "/index.jsx",
    ] {
        let mut cand = String::with_capacity(base.len() + cand_suffix.len());
        cand.push_str(base);
        cand.push_str(cand_suffix);
        if file_set.contains(cand.as_str()) {
            return Some(cand);
        }
    }
    None
}

fn resolve_impact_spec(
    from: &str,
    spec: &str,
    file_set: &HashSet<&str>,
    by_name: &HashMap<String, WorkspacePackage>,
) -> Option<String> {
    if spec.starts_with("node:") {
        return None;
    }
    if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
        let full = posix_join(posix_dirname(from), spec);
        if full.starts_with("../") {
            return None;
        }
        return first_existing(file_set, &full)
            .or_else(|| if has_any_ext(&full) { Some(full) } else { Some(format!("{full}.ts")) });
    }
    let want_slash = if spec.starts_with('@') { 2 } else { 1 };
    let mut seen = 0usize;
    let mut slash_pos = None;
    for (i, b) in spec.bytes().enumerate() {
        if b == b'/' {
            seen += 1;
            if seen == want_slash {
                slash_pos = Some(i);
                break;
            }
        }
    }
    let (name, sub) = match slash_pos {
        Some(pos) => (spec.get(..pos).unwrap_or(spec), spec.get(pos + 1..).unwrap_or("")),
        None => (spec, ""),
    };
    let pkg = by_name.get(name)?;
    let key = if sub.is_empty() { ".".to_string() } else { format!("./{sub}") };
    let rel = pkg.exports.get(&key).map(String::as_str).unwrap_or(if sub.is_empty() { "index.ts" } else { sub });
    let full = posix_join(&pkg.dir, rel);
    Some(first_existing(file_set, &full).unwrap_or(full))
}

fn glob_match(glob: &str, path: &str) -> bool {
    let g = glob.as_bytes();
    let p = path.as_bytes();
    fn go(g: &[u8], p: &[u8], gi: usize, pi: usize, memo: &mut [u8], stride: usize) -> bool {
        let key = gi * stride + pi;
        if let Some(&cached) = memo.get(key)
            && cached != 0
        {
            return cached == 2;
        }
        let res = if gi >= g.len() {
            pi >= p.len()
        } else if g.get(gi) == Some(&b'*') && g.get(gi + 1) == Some(&b'*') {
            if g.get(gi + 2) == Some(&b'/') {
                // `**/` matches zero or more directories.
                if go(g, p, gi + 3, pi, memo, stride) {
                    true
                } else {
                    let mut k = pi;
                    let mut hit = false;
                    while k < p.len() {
                        if p.get(k) == Some(&b'/') && go(g, p, gi + 3, k + 1, memo, stride) {
                            hit = true;
                            break;
                        }
                        k += 1;
                    }
                    hit
                }
            } else {
                // trailing `**` (or bare `**`) matches anything.
                let mut k = pi;
                let mut hit = false;
                loop {
                    if go(g, p, gi + 2, k, memo, stride) {
                        hit = true;
                        break;
                    }
                    if k >= p.len() {
                        break;
                    }
                    k += 1;
                }
                hit
            }
        } else if g.get(gi) == Some(&b'*') {
            let mut k = pi;
            let mut hit = false;
            loop {
                if go(g, p, gi + 1, k, memo, stride) {
                    hit = true;
                    break;
                }
                if k >= p.len() || p.get(k) == Some(&b'/') {
                    break;
                }
                k += 1;
            }
            hit
        } else if g.get(gi) == Some(&b'?') {
            pi < p.len() && p.get(pi) != Some(&b'/') && go(g, p, gi + 1, pi + 1, memo, stride)
        } else {
            pi < p.len() && g.get(gi) == p.get(pi) && go(g, p, gi + 1, pi + 1, memo, stride)
        };
        if let Some(slot) = memo.get_mut(key) {
            *slot = if res { 2 } else { 1 };
        }
        res
    }
    let stride = p.len() + 1;
    let mut memo = vec![0u8; (g.len() + 1) * stride];
    go(g, p, 0, 0, &mut memo, stride)
}

fn load_slice_globs(root: &Path) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for name in ["gates.config.json", "gates.local.json"] {
        let p = root.join(name);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = parse_json(&text) else {
            continue;
        };
        if let Some(arr) = val.get("layout").and_then(|l| l.get("slices")).and_then(Json::as_array) {
            for item in arr {
                if let Some(g) = item.as_str()
                    && seen.insert(g.to_string())
                {
                    out.push(g.to_string());
                }
            }
        }
    }
    out
}

/// The nearest folder above the file with a manifest or a configured slice glob, else its first two folders.
fn slice_of(path: &str, manifest_dirs: &HashSet<String>, slice_globs: &[String]) -> String {
    let mut d = posix_dirname(path);
    while d != "." && !d.is_empty() {
        if manifest_dirs.contains(d) || slice_globs.iter().any(|g| glob_match(g, d)) {
            return d.to_string();
        }
        let next = posix_dirname(d);
        if next == d {
            break;
        }
        d = next;
    }
    let mut dirs: Vec<&str> = path.split('/').collect();
    dirs.pop();
    dirs.truncate(2);
    if dirs.is_empty() { ".".to_string() } else { dirs.join("/") }
}

fn scan_code_specs_parallel(root: &Path, code_files: &[String], threads: usize) -> Result<Vec<Vec<String>>, String> {
    let n = code_files.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let total_chunks = n.div_ceil(CHUNK_SIZE);
    let worker_count = threads.max(1).min(total_chunks.max(1));
    let next_chunk = AtomicUsize::new(0);

    type SpecBatch = Vec<(usize, Vec<String>)>;
    let per_worker: Result<Vec<SpecBatch>, String> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let idx_ref = &next_chunk;
            handles.push(s.spawn(move || -> Result<Vec<(usize, Vec<String>)>, String> {
                let mut local = Vec::new();
                let mut buf = Vec::with_capacity(16 * 1024);
                loop {
                    let chunk_id = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if chunk_id >= total_chunks {
                        break;
                    }
                    let start = chunk_id * CHUNK_SIZE;
                    let end = (start + CHUNK_SIZE).min(n);
                    for idx in start..end {
                        let Some(rel) = code_files.get(idx) else {
                            break;
                        };
                        buf.clear();
                        let mut f = File::open(root.join(rel)).map_err(|e| format!("open {rel}: {e}"))?;
                        f.read_to_end(&mut buf).map_err(|e| format!("read {rel}: {e}"))?;
                        let scan = match std::str::from_utf8(&buf) {
                            Ok(text) => scan_module(text),
                            Err(_) => {
                                let lossy = String::from_utf8_lossy(&buf);
                                scan_module(lossy.as_ref())
                            }
                        };
                        let mut seen = HashSet::new();
                        let mut specs = Vec::new();
                        for r in scan.refs {
                            if r.kind == RefKind::Url {
                                continue;
                            }
                            if seen.insert(r.spec.clone()) {
                                specs.push(r.spec);
                            }
                        }
                        local.push((idx, specs));
                    }
                }
                Ok(local)
            }));
        }
        let mut collected = Vec::with_capacity(worker_count);
        for h in handles {
            match h.join() {
                Ok(res) => collected.push(res?),
                Err(_) => return Err("impact-graph lexer worker panicked".to_string()),
            }
        }
        Ok(collected)
    });

    let mut out = vec![Vec::new(); n];
    for batch in per_worker? {
        for (idx, specs) in batch {
            if let Some(slot) = out.get_mut(idx) {
                *slot = specs;
            }
        }
    }
    Ok(out)
}

pub fn build_impact_graph_disk(root: &Path, threads: usize, cfg: &GraphConfig) -> Result<ImpactGraph, String> {
    let raw_files = list_git_tree_files(root, threads)?;
    let slice_globs = load_slice_globs(root);
    let mut files: Vec<String> = raw_files.into_iter().filter(|f| in_graph_roots(f, &cfg.impact_roots)).collect();
    files.sort();
    files.dedup();
    let file_set: HashSet<&str> = files.iter().map(String::as_str).collect();

    let mut by_name = HashMap::new();
    for f in &files {
        if posix_basename(f) != "package.json" {
            continue;
        }
        let text = fs::read_to_string(root.join(f)).map_err(|e| format!("read {f}: {e}"))?;
        if let Some((name, pkg)) = package_of(f, &text)? {
            by_name.insert(name, pkg);
        }
    }

    let code_files: Vec<String> = files.iter().filter(|f| is_source(f)).cloned().collect();
    let specs_per_file = scan_code_specs_parallel(root, &code_files, threads)?;

    let mut imports: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut importers: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut edge_count = 0usize;
    let mut dangling = 0usize;

    for (from, specs) in code_files.into_iter().zip(specs_per_file) {
        let mut targets = BTreeSet::new();
        for spec in specs {
            let Some(to) = resolve_impact_spec(&from, &spec, &file_set, &by_name) else {
                continue;
            };
            if to == from {
                continue;
            }
            if targets.insert(to.clone()) {
                edge_count += 1;
                if !file_set.contains(to.as_str()) {
                    dangling += 1;
                }
                importers.entry(to).or_default().push(from.clone());
            }
        }
        if !targets.is_empty() {
            imports.insert(from, targets.into_iter().collect());
        }
    }

    for list in importers.values_mut() {
        list.sort();
        list.dedup();
    }

    let mut manifest_dirs = HashSet::new();
    for f in &files {
        if MANIFESTS.contains(&posix_basename(f)) {
            manifest_dirs.insert(posix_dirname(f).to_string());
        }
    }
    let mut slice_set = BTreeSet::new();
    let mut tests = Vec::new();
    let mut tests_by_slice: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for f in &files {
        let s = slice_of(f, &manifest_dirs, &slice_globs);
        slice_set.insert(s.clone());
        if is_test_file(f) {
            tests.push(f.clone());
            tests_by_slice.entry(s).or_default().push(f.clone());
        }
    }
    tests.sort();
    for list in tests_by_slice.values_mut() {
        list.sort();
    }

    Ok(ImpactGraph {
        files,
        imports,
        importers,
        tests,
        slices: slice_set.into_iter().collect(),
        tests_by_slice,
        edge_count,
        dangling,
    })
}

impl ImpactGraph {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(4096);
        out.push_str("{\"schema\":\"siso-fast-graph.impact/1\",\"fileCount\":");
        out.push_str(&self.files.len().to_string());
        out.push_str(",\"sliceCount\":");
        out.push_str(&self.slices.len().to_string());
        out.push_str(",\"edgeCount\":");
        out.push_str(&self.edge_count.to_string());
        out.push_str(",\"dangling\":");
        out.push_str(&self.dangling.to_string());
        out.push_str(",\"testCount\":");
        out.push_str(&self.tests.len().to_string());
        out.push_str(",\"files\":");
        push_str_array(&mut out, &self.files);
        out.push_str(",\"tests\":");
        push_str_array(&mut out, &self.tests);
        out.push_str(",\"slices\":");
        push_str_array(&mut out, &self.slices);
        out.push_str(",\"imports\":{");
        for (i, (k, v)) in self.imports.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, k);
            out.push(':');
            push_str_array(&mut out, v);
        }
        out.push_str("},\"importers\":{");
        for (i, (k, v)) in self.importers.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, k);
            out.push(':');
            push_str_array(&mut out, v);
        }
        out.push_str("}}\n");
        out
    }

    pub fn to_summary_json(&self) -> String {
        format!(
            "{{\"schema\":\"siso-fast-graph.impact/1\",\"files\":{},\"slices\":{},\"edges\":{},\"dangling\":{},\"tests\":{}}}\n",
            self.files.len(),
            self.slices.len(),
            self.edge_count,
            self.dangling,
            self.tests.len()
        )
    }
}
