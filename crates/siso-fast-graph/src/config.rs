//! What the graph is told about a repository: the code that ships, where it starts, and which folders may not import which.
//! Everything has a neutral default, so a repository without a config file still gets a graph.

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::Path;

use crate::json::{Json, parse_json};
use crate::walk::{posix_basename, posix_dirname, posix_join};
use crate::wire_graph::is_source;

pub const DEFAULT_CONFIG: &str = "fast-graph.json";

/// Code in `lower` may not import code in any of `upper`. Both are top-level folders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layer {
    pub lower: String,
    pub upper: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GraphConfig {
    /// Top-level folders that hold the code that ships. Empty: every folder.
    pub scope: Vec<String>,
    /// Top-level folders whose direct children may not import each other.
    pub isolated: Vec<String>,
    pub layers: Vec<Layer>,
    /// Path prefixes that hold test code, on top of `test/`, `tests/`, `__tests__/`, `fixtures/` and `*.test.*`.
    pub test_paths: Vec<String>,
    /// Top-level folders of the impact graph. Empty: every folder.
    pub impact_roots: Vec<String>,
    /// Files that production starts. Empty: the `main`, `bin` and `exports` of every package.json.
    pub roots: Vec<String>,
    /// Files whose import cycle is known and excused.
    pub held_cycles: Vec<String>,
    /// How many files may be used by nothing but tests. None: any number.
    pub max_unused: Option<usize>,
}

fn strings(key: &str, v: &Json) -> Result<Vec<String>, String> {
    let bad = || format!("\"{key}\" must be a list of strings");
    v.as_array().ok_or_else(bad)?.iter().map(|x| x.as_str().map(str::to_string).ok_or_else(bad)).collect()
}

fn layers(v: &Json) -> Result<Vec<Layer>, String> {
    let bad = || "\"layers\" must be a list of {\"lower\": folder, \"upper\": [folders]}".to_string();
    v.as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|x| {
            let lower = x.get("lower").and_then(Json::as_str).ok_or_else(bad)?.to_string();
            let upper = strings("upper", x.get("upper").ok_or_else(bad)?)?;
            Ok(Layer { lower, upper })
        })
        .collect()
}

impl GraphConfig {
    pub fn from_roots(roots: Vec<String>) -> Self {
        Self { roots, ..Self::default() }
    }

    /// An unknown key is an error: a misspelt wall must not pass for one that holds.
    pub fn parse(text: &str) -> Result<Self, String> {
        let json = parse_json(text)?;
        let obj = json.as_object().ok_or("the config must be a JSON object")?;
        let mut cfg = Self::default();
        for (key, v) in obj {
            match key.as_str() {
                "scope" => cfg.scope = strings(key, v)?,
                "isolated" => cfg.isolated = strings(key, v)?,
                "layers" => cfg.layers = layers(v)?,
                "testPaths" => cfg.test_paths = strings(key, v)?,
                "impactRoots" => cfg.impact_roots = strings(key, v)?,
                "roots" => cfg.roots = strings(key, v)?,
                "heldCycles" => cfg.held_cycles = strings(key, v)?,
                "maxUnused" => {
                    let n = v.as_usize().ok_or("\"maxUnused\" must be a whole number")?;
                    cfg.max_unused = Some(n);
                }
                other => return Err(format!("unknown key \"{other}\"")),
            }
        }
        Ok(cfg)
    }

    /// Reads `named`, which must exist, or else `fast-graph.json` in the repository when there is one.
    pub fn load(repo: &Path, named: Option<&Path>) -> Result<Self, String> {
        let path = named.map_or_else(|| repo.join(DEFAULT_CONFIG), Path::to_path_buf);
        if named.is_none() && !path.exists() {
            return Ok(Self::default());
        }
        let text = fs::read_to_string(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
        Self::parse(&text).map_err(|e| format!("{}: {e}", path.display()))
    }
}

/// Every path a `main`, `bin` or `exports` value names. A pattern (`./*`) names no one file.
fn targets<'a>(v: &'a Json, out: &mut Vec<&'a str>) {
    if let Some(s) = v.as_str() {
        if !s.contains('*') {
            out.push(s);
        }
    } else if let Some(obj) = v.as_object() {
        for x in obj.values() {
            targets(x, out);
        }
    } else if let Some(list) = v.as_array() {
        for x in list {
            targets(x, out);
        }
    }
}

/// The source files that the package.json files start. One that names built output (`dist/`) adds no root.
pub fn discover_roots(repo: &Path, files: &[String], file_set: &HashSet<&str>) -> Result<Vec<String>, String> {
    let mut out = BTreeSet::new();
    for p in files {
        if posix_basename(p) != "package.json" || p.split('/').any(|s| s == "fixtures") {
            continue;
        }
        let text = fs::read_to_string(repo.join(p)).map_err(|e| format!("read {p}: {e}"))?;
        let json = parse_json(&text).map_err(|e| format!("{p} is not valid JSON ({e})"))?;
        let mut named = Vec::new();
        for key in ["main", "bin", "exports"] {
            if let Some(v) = json.get(key) {
                targets(v, &mut named);
            }
        }
        for t in named {
            let file = posix_join(posix_dirname(p), t);
            if is_source(&file) && file_set.contains(file.as_str()) {
                out.insert(file);
            }
        }
    }
    Ok(out.into_iter().collect())
}
