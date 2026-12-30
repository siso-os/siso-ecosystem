//! Repo configuration loaders for `gates.config.json`,
//! `DOC-GC-POLICY.json`, `doc-gc.baseline.json`, and `wildcard-barrel-baseline.json`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use serde::Deserialize;

use crate::glob::Glob;

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GatesConfig {
    pub live_hosts: Vec<String>,
    pub exclude: Vec<String>,
    pub production: Vec<String>,
    pub migrations: Migrations,
    pub conformance_lock: Option<String>,
    pub forbidden_patterns: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct Migrations {
    #[serde(default)]
    pub dirs: Vec<MigrationDirConfig>,
    /// Folders under which every folder with SQL files is a migration folder, without a row of its own in `dirs`.
    #[serde(default)]
    pub discover: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum MigrationNumbering {
    #[default]
    Sequence,
    Timestamp,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationDirConfig {
    pub dir: String,
    #[serde(default)]
    pub numbering: MigrationNumbering,
    #[serde(default)]
    pub pinned_duplicates: HashSet<String>,
    #[serde(default)]
    pub allow_gaps: bool,
}

pub fn load_gates_config(repo: &Path, extra: Option<&str>) -> Result<GatesConfig, String> {
    let mut cfg: GatesConfig = match fs::read(repo.join("gates.config.json")) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("invalid gates.config.json: {e}"))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => GatesConfig::default(),
        Err(e) => return Err(format!("cannot read gates.config.json: {e}")),
    };
    if let Some(values) = extra {
        cfg.live_hosts.extend(
            values
                .split(|c: char| c == ',' || c.is_ascii_whitespace())
                .map(str::to_owned),
        );
    }
    cfg.live_hosts = cfg
        .live_hosts
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    cfg.live_hosts.sort();
    cfg.live_hosts.dedup();
    for migration in &mut cfg.migrations.dirs {
        migration.dir = migration.dir.trim_end_matches('/').to_owned();
        if !valid_relative(&migration.dir) {
            return Err("invalid migration directory".into());
        }
    }
    for parent in &mut cfg.migrations.discover {
        *parent = parent.trim_end_matches('/').to_owned();
        if !valid_relative(parent) {
            return Err("invalid migration discover folder".into());
        }
    }
    if cfg
        .conformance_lock
        .as_deref()
        .is_some_and(|path| !valid_relative(path))
    {
        return Err("invalid conformanceLock path".into());
    }
    Ok(cfg)
}

pub fn valid_relative(path: &str) -> bool {
    !path.is_empty()
        && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
        && !path.contains('\\')
}

#[derive(Debug, Clone)]
pub struct PermanentAllow {
    pub glob: Glob,
    pub max_lines: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct DocGcPolicy {
    pub inbox_globs: Vec<Glob>,
    pub permanent_allowlist: Vec<PermanentAllow>,
    pub inbox_ttl_days: i64,
}

#[derive(Debug, Deserialize)]
struct RawDocGcPolicy {
    scope: RawDocGcScope,
    lifecycle: RawDocGcLifecycle,
}

#[derive(Debug, Deserialize)]
struct RawDocGcScope {
    #[serde(rename = "inboxGlobs")]
    inbox_globs: Vec<String>,
    #[serde(rename = "permanentAllowlist")]
    permanent_allowlist: Vec<RawPermanentAllow>,
}

#[derive(Debug, Deserialize)]
struct RawPermanentAllow {
    glob: String,
    #[serde(rename = "maxLines")]
    max_lines: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct RawDocGcLifecycle {
    #[serde(rename = "inboxTtlDays")]
    inbox_ttl_days: i64,
}

#[derive(Debug, Deserialize)]
struct RawDocGcBaseline {
    schema: String,
    entries: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct DocGcBaseline {
    pub entries: Vec<String>,
    pub raw_lines: Vec<String>,
}

/// Loads `wildcard-barrel-baseline.json` if present.
pub fn load_wildcard_baseline(repo: &Path) -> Result<HashMap<String, usize>, String> {
    let path = repo.join("wildcard-barrel-baseline.json");
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let text = fs::read_to_string(&path)
        .map_err(|err| format!("failed to read wildcard-barrel-baseline.json: {err}"))?;
    let parsed: HashMap<String, serde_json::Value> = serde_json::from_str(&text)
        .map_err(|err| format!("invalid wildcard-barrel-baseline.json: {err}"))?;
    let mut out = HashMap::with_capacity(parsed.len());
    for (k, v) in parsed {
        let Some(n) = v.as_u64() else {
            return Err(format!("invalid count for {k}"));
        };
        let Ok(count) = usize::try_from(n) else {
            return Err(format!("count overflow for {k}"));
        };
        if count < 1 {
            return Err(format!("invalid count for {k}"));
        }
        out.insert(k, count);
    }
    Ok(out)
}

/// Loads `DOC-GC-POLICY.json`.
pub fn load_doc_gc_policy(repo: &Path) -> Result<DocGcPolicy, String> {
    let path = repo.join("DOC-GC-POLICY.json");
    let text = fs::read_to_string(&path)
        .map_err(|err| format!("DOC-GC-POLICY.json could not be read: {err}"))?;
    let raw: RawDocGcPolicy = serde_json::from_str(&text)
        .map_err(|err| format!("DOC-GC-POLICY.json is invalid: {err}"))?;
    Ok(DocGcPolicy {
        inbox_globs: raw
            .scope
            .inbox_globs
            .into_iter()
            .map(|g| Glob::new(&g))
            .collect(),
        permanent_allowlist: raw
            .scope
            .permanent_allowlist
            .into_iter()
            .map(|a| PermanentAllow {
                glob: Glob::new(&a.glob),
                max_lines: a.max_lines,
            })
            .collect(),
        inbox_ttl_days: raw.lifecycle.inbox_ttl_days,
    })
}

/// Loads `doc-gc.baseline.json` if it exists.
pub fn load_doc_gc_baseline(repo: &Path) -> Result<Option<DocGcBaseline>, String> {
    let path = repo.join("doc-gc.baseline.json");
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)
        .map_err(|err| format!("doc-gc.baseline.json could not be read: {err}"))?;
    let raw: RawDocGcBaseline = serde_json::from_str(&text)
        .map_err(|err| format!("doc-gc.baseline.json is invalid JSON: {err}"))?;
    if raw.schema != "siso.doc-gc-baseline.v1" {
        return Err(format!(
            "doc-gc.baseline.json has unsupported schema {}",
            raw.schema
        ));
    }
    let raw_lines = text.lines().map(ToOwned::to_owned).collect();
    Ok(Some(DocGcBaseline {
        entries: raw.entries,
        raw_lines,
    }))
}
