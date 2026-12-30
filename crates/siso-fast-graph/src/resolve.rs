//! In-memory HashSet-backed module resolver with the rules of Node and TypeScript.
//! Zero per-probe `stat()` syscalls.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::json::{Json, parse_json};
use crate::walk::{posix_basename, posix_dirname, posix_join};
use crate::wire_graph::is_source;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    File(String),
    External,
    Unresolved,
}

#[derive(Debug, Clone)]
pub struct PackageEntry {
    pub dir: String,
    pub exports: BTreeMap<String, String>,
}

fn export_target(v: &Json) -> Option<&str> {
    if let Some(s) = v.as_str() {
        return Some(s);
    }
    let obj = v.as_object()?;
    for cond in ["import", "node", "default"] {
        if let Some(val) = obj.get(cond)
            && let Some(t) = export_target(val)
        {
            return Some(t);
        }
    }
    None
}

pub fn load_packages_from_disk(root: &Path, files: &[String]) -> Result<HashMap<String, PackageEntry>, String> {
    let mut out = HashMap::new();
    for p in files {
        if posix_basename(p) != "package.json" || p.split('/').any(|seg| seg == "fixtures") {
            continue;
        }
        let content = fs::read_to_string(root.join(p)).map_err(|e| format!("wire-graph: read {p}: {e}"))?;
        if let Some((name, entry)) = parse_package_json(p, &content)? {
            out.insert(name, entry);
        }
    }
    Ok(out)
}

pub fn load_packages_from_memory(files: &BTreeMap<String, String>) -> Result<HashMap<String, PackageEntry>, String> {
    let mut out = HashMap::new();
    for (p, content) in files {
        if posix_basename(p) != "package.json" || p.split('/').any(|seg| seg == "fixtures") {
            continue;
        }
        if let Some((name, entry)) = parse_package_json(p, content)? {
            out.insert(name, entry);
        }
    }
    Ok(out)
}

pub fn parse_package_json(path: &str, text: &str) -> Result<Option<(String, PackageEntry)>, String> {
    let json = parse_json(text).map_err(|err| format!("wire-graph: {path} is not valid JSON ({err})"))?;
    if path == "package.json" {
        return Ok(None);
    }
    let Some(obj) = json.as_object() else {
        return Ok(None);
    };
    let Some(name) = obj.get("name").and_then(Json::as_str) else {
        return Ok(None);
    };
    let mut exports = BTreeMap::new();
    if let Some(ex) = obj.get("exports") {
        if let Some(ex_obj) = ex.as_object()
            && ex_obj.keys().any(|k| k.starts_with('.'))
        {
            for (k, v) in ex_obj {
                if let Some(t) = export_target(v) {
                    exports.insert(k.clone(), t.to_string());
                }
            }
        } else if let Some(t) = export_target(ex) {
            exports.insert(".".to_string(), t.to_string());
        }
    }
    if !exports.contains_key(".")
        && let Some(main) = obj.get("main").and_then(Json::as_str)
    {
        exports.insert(".".to_string(), main.to_string());
    }
    Ok(Some((name.to_string(), PackageEntry { dir: posix_dirname(path).to_string(), exports })))
}

#[inline]
pub fn is_wire_resolvable_ext(path: &str) -> bool {
    path.ends_with(".json") || is_source(path)
}

#[inline]
fn js_swap_stem(base: &str) -> Option<&str> {
    [".mjs", ".cjs", ".js", ".jsx"].iter().find_map(|ext| base.strip_suffix(ext))
}

fn try_file(file_set: &HashSet<&str>, base: &str) -> Option<String> {
    if is_wire_resolvable_ext(base) && file_set.contains(base) {
        return Some(base.to_string());
    }
    let mut cand = String::with_capacity(base.len() + 10);
    for ext in [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] {
        cand.clear();
        cand.push_str(base);
        cand.push_str(ext);
        if file_set.contains(cand.as_str()) {
            return Some(cand);
        }
    }
    if let Some(stem) = js_swap_stem(base) {
        for ext in [".ts", ".tsx", ".mts", ".cts"] {
            cand.clear();
            cand.push_str(stem);
            cand.push_str(ext);
            if file_set.contains(cand.as_str()) {
                return Some(cand);
            }
        }
    }
    for idx in ["/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs", "/index.cjs"] {
        cand.clear();
        cand.push_str(base);
        cand.push_str(idx);
        if file_set.contains(cand.as_str()) {
            return Some(cand);
        }
    }
    None
}

fn resolve_file(file_set: &HashSet<&str>, base: &str) -> Resolution {
    if let Some(hit) = try_file(file_set, base) {
        return Resolution::File(hit);
    }
    let stripped = match base.split_once('?') {
        Some((prefix, _)) => prefix,
        None => base,
    };
    if file_set.contains(stripped) { Resolution::External } else { Resolution::Unresolved }
}

/// Node's exports rule: exact entry wins, then the `*` entry with the longest prefix before `*`.
fn exported(exports: &BTreeMap<String, String>, sub: &str) -> Option<String> {
    if let Some(exact) = exports.get(sub) {
        return Some(exact.clone());
    }
    let mut best: Option<(&str, &str, &str)> = None;
    for (key, target) in exports {
        let Some((head, tail)) = key.split_once('*') else {
            continue;
        };
        if tail.contains('*') {
            // More than one `*`: the text before the first and between the first two decide.
            let mut it = key.split('*');
            let h = it.next().unwrap_or("");
            let t = it.next().unwrap_or("");
            if sub.len() > h.len() + t.len() && sub.starts_with(h) && sub.ends_with(t) {
                let replace = best.is_none_or(|(bh, _, _)| h.len() > bh.len());
                if replace {
                    best = Some((h, t, target.as_str()));
                }
            }
            continue;
        }
        if sub.len() > head.len() + tail.len() && sub.starts_with(head) && sub.ends_with(tail) {
            let replace = best.is_none_or(|(bh, _, _)| head.len() > bh.len());
            if replace {
                best = Some((head, tail, target.as_str()));
            }
        }
    }
    let (head, tail, target) = best?;
    let mid = sub.get(head.len()..sub.len().saturating_sub(tail.len())).unwrap_or("");
    Some(target.replace('*', mid))
}

fn split_bare(spec: &str) -> (&str, String) {
    let mut slash_pos = None;
    let want_slash = if spec.starts_with('@') { 2 } else { 1 };
    let mut seen = 0usize;
    for (i, b) in spec.bytes().enumerate() {
        if b == b'/' {
            seen += 1;
            if seen == want_slash {
                slash_pos = Some(i);
                break;
            }
        }
    }
    match slash_pos {
        Some(pos) => {
            let pkg = spec.get(..pos).unwrap_or(spec);
            let rest = spec.get(pos + 1..).unwrap_or("");
            if rest.is_empty() { (pkg, ".".to_string()) } else { (pkg, format!("./{rest}")) }
        }
        None => (spec, ".".to_string()),
    }
}

pub fn resolve_spec(
    from: &str,
    spec: &str,
    file_set: &HashSet<&str>,
    pkgs: &HashMap<String, PackageEntry>,
) -> Resolution {
    if spec.starts_with("node:") {
        return Resolution::External;
    }
    if spec.starts_with("./") || spec.starts_with("../") || spec == "." || spec == ".." {
        let base = posix_join(posix_dirname(from), spec);
        if base.starts_with("../") {
            return Resolution::External;
        }
        return resolve_file(file_set, &base);
    }
    if spec.starts_with('/') {
        return Resolution::Unresolved;
    }
    let (name, sub) = split_bare(spec);
    let Some(pkg) = pkgs.get(name) else {
        return Resolution::External;
    };
    let target = exported(&pkg.exports, &sub).unwrap_or_else(|| if sub == "." { "index.ts".to_string() } else { sub });
    let joined = posix_join(&pkg.dir, &target);
    resolve_file(file_set, &joined)
}
