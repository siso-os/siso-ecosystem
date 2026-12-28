//! Parallel batch `test-cas` receipt verifier.
//!
//! Verifies v2 receipt headers, manifests and observed inputs.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::hex::{cmp_js_str, encode_hex_32, is_sha256_hex_lower, sha256_hex};

pub const CAS_VERSION: u32 = 2;
const KEEP: usize = 8;
const MAX_CHECK: usize = KEEP * 2;
const RECEIPT_END: &[u8] = b"}\n";
const INDEX_HEAD: usize = 12;
const ENTRY_HEAD: usize = 62;
const HASH_BYTES: usize = 20;
const EACCES: i32 = 13;

const RUNNER_ENV: &[&str] = &[
    "SISO_TEST_OBS_DIR",
    "SISO_TEST_OBS_FILES",
    "SISO_TEST_OBS_KERNEL",
    "SISO_TEST_OBS_RECORDER",
    "SISO_PG_POOL_SOCK",
    "NODE_TEST_CONTEXT",
    "NODE_COMPILE_CACHE",
    "SISO_TEST_CAS_DIR",
    "SISO_TSBUILDINFO_DIR",
    "SISO_TEST_MAX_CONCURRENCY",
    "SISO_LIVE",
];

const EPHEMERAL_ENV_EXACT: &[&str] = &[
    "INVOCATION_ID",
    "SYSTEMD_EXEC_PID",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "TERM_SESSION_ID",
    "WINDOWID",
    "SSH_CONNECTION",
    "SSH_TTY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_ID",
    "DBUS_SESSION_BUS_ADDRESS",
    "RUNNER_TRACKING_ID",
];

const EPHEMERAL_ENV_PREFIXES: &[&str] = &[
    "ANTIGRAVITY_",
    "T3_",
    "CLAUDE_",
    "CODEX_",
    "MCP_",
    "KITTY_",
    "HYPRLAND_",
    "TMUX",
    "VSCODE_",
    "CURSOR_",
    "GHOSTTY_",
    "ALACRITTY_",
    "ACTIONS_",
];

/// Filesystem roots and runtime inputs used when validating manifests.
#[derive(Debug, Clone)]
pub struct Roots {
    pub repo: PathBuf,
    pub bedrock: Option<PathBuf>,
    pub home: Option<PathBuf>,
    pub pool_key: Option<String>,
}

/// One entry from `--batch-json`.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BatchItem {
    pub file: String,
    pub prekey: String,
}

/// JSON report produced by `verify-cas`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VerifyReport {
    pub hits: BTreeMap<String, String>,
    pub misses: Vec<String>,
    pub fallbacks: Vec<String>,
    pub digests_computed: usize,
}

#[derive(Serialize)]
struct ReceiptHeader<'a> {
    v: u32,
    prekey: &'a str,
    file: &'a str,
    digest: &'a str,
    status: &'a str,
}

/// Exact `receiptHead(prekey, file, digest)`.
pub fn receipt_head(prekey: &str, file: &str, digest: &str) -> Result<String, String> {
    let mut s = serde_json::to_string(&ReceiptHeader {
        v: CAS_VERSION,
        prekey,
        file,
        digest,
        status: "pass",
    })
    .map_err(|e| format!("failed to serialize receipt header: {e}"))?;
    if s.ends_with('}') {
        s.pop();
    }
    s.push_str(",\"manifest\":");
    Ok(s)
}

fn is_ephemeral_env(key: &str) -> bool {
    EPHEMERAL_ENV_EXACT.contains(&key) || EPHEMERAL_ENV_PREFIXES.iter().any(|p| key.starts_with(p))
}

fn is_runner_env(key: &str) -> bool {
    RUNNER_ENV.contains(&key)
}

/// Minimal lexical path resolver matching Node's `path.resolve` for absolute paths.
fn resolve_abs(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Prefix(pref) => out.push(pref.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(c) => out.push(c),
        }
    }
    out
}

fn home_of(home: Option<&Path>) -> Option<PathBuf> {
    let h = home?;
    if !h.is_absolute() {
        return None;
    }
    let resolved = resolve_abs(h);
    if resolved == Path::new("/") {
        None
    } else {
        Some(resolved)
    }
}

fn is_observer_node_opt(tok: &str) -> bool {
    tok.ends_with("/test-cas-observer.ts")
        || tok.ends_with("/test-cas-recorder.ts")
        || tok.starts_with("--test-reporter")
}

/// Normalize an environment map identically to `normalizeEnv`.
pub fn normalize_env(
    raw: &BTreeMap<String, String>,
    bedrock: Option<&Path>,
) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    for &k in RUNNER_ENV {
        out.insert(k.to_string(), "<runner>".to_string());
    }
    let home = raw.get("HOME").and_then(|s| home_of(Some(Path::new(s))));
    let home_str = home.as_ref().map(|p| p.to_string_lossy().into_owned());
    let home_prefix = home_str.as_ref().map(|s| {
        if s.ends_with('/') {
            s.clone()
        } else {
            format!("{s}/")
        }
    });
    let bedrock_str = bedrock.map(|p| p.to_string_lossy().into_owned());

    let rel = |v: &str| -> String {
        if let (Some(h), Some(prefix)) = (&home_str, &home_prefix) {
            if v == h {
                return "<home>".to_string();
            }
            if let Some(rest) = v.strip_prefix(prefix.as_str()) {
                return format!("<home>/{rest}");
            }
        }
        v.to_string()
    };

    for (k, v) in raw {
        if is_runner_env(k) || is_ephemeral_env(k) {
            continue;
        }
        if k == "NODE_OPTIONS" {
            let parts: Vec<String> = v
                .split_whitespace()
                .filter(|t| !t.is_empty() && !is_observer_node_opt(t))
                .map(rel)
                .collect();
            if !parts.is_empty() {
                out.insert(k.clone(), parts.join(" "));
            }
        } else if (k == "SISO_BEDROCK" || k == "SISO_KIT")
            && bedrock_str.as_deref() == Some(v.as_str())
        {
            out.insert(k.clone(), "<bedrock>".to_string());
        } else {
            out.insert(k.clone(), rel(v));
        }
    }
    out
}

/// Exact `envDigest`.
pub fn env_digest(env: &BTreeMap<String, String>) -> String {
    let mut entries: Vec<(&str, &str)> =
        env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    entries.sort_by(|(a, _), (b, _)| cmp_js_str(a, b));
    let mut h = Sha256::new();
    for (i, (k, v)) in entries.iter().enumerate() {
        if i > 0 {
            h.update([0u8]);
        }
        h.update(k.as_bytes());
        h.update(b"=");
        h.update(v.as_bytes());
    }
    let digest: [u8; 32] = h.finalize().into();
    encode_hex_32(&digest)
}

/// Resolve a manifest path key (`repo:`, `bedrock:`, `home:`, or absolute) matching `keyPath`.
pub fn key_path(key: &str, roots: &Roots) -> Option<PathBuf> {
    for (prefix, root) in [
        ("repo:", Some(roots.repo.clone())),
        ("bedrock:", roots.bedrock.clone()),
        ("home:", home_of(roots.home.as_deref())),
    ] {
        if let Some(rel) = key.strip_prefix(prefix) {
            if Path::new(rel)
                .components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
            {
                return None;
            }
            return Some(root?.join(rel));
        }
    }
    Path::new(key).is_absolute().then(|| PathBuf::from(key))
}

/// Exact DIRC v2/v3 git index parser matching `indexSays`.
///
/// Returns `Some(sha256_hex)` over the concatenated semantic bytes (header, modes, hashes/flags/paths)
/// or `None` when the index uses another version or an unskippable/malformed extension.
pub fn index_says_digest(b: &[u8]) -> Option<String> {
    if b.len() < INDEX_HEAD + HASH_BYTES || &b[0..4] != b"DIRC" {
        return None;
    }
    let version = u32::from_be_bytes([b[4], b[5], b[6], b[7]]);
    if version != 2 && version != 3 {
        return None;
    }
    let end = b.len() - HASH_BYTES;
    let count = u32::from_be_bytes([b[8], b[9], b[10], b[11]]);

    let mut hasher = Sha256::new();
    hasher.update(&b[0..INDEX_HEAD]);

    let mut at = INDEX_HEAD;
    for _ in 0..count {
        if at + ENTRY_HEAD > end {
            return None;
        }
        let more = ((b[at + 60] / 64) % 2) as usize;
        let path_start = at + ENTRY_HEAD + more * 2;
        if path_start >= end {
            return None;
        }
        let rel_nul = b[path_start..end].iter().position(|&x| x == 0)?;
        let stop = path_start + rel_nul;
        if stop <= path_start {
            return None;
        }
        hasher.update(&b[at + 24..at + 28]);
        hasher.update(&b[at + 40..stop + 1]);
        let next = (stop + 1 - at).div_ceil(8).checked_mul(8)?;
        at = at.checked_add(next)?;
    }

    while at < end {
        if at + 8 > end || !b[at].is_ascii_uppercase() {
            return None;
        }
        let ext_len = u32::from_be_bytes([b[at + 4], b[at + 5], b[at + 6], b[at + 7]]) as usize;
        at = at.checked_add(8)?.checked_add(ext_len)?;
    }

    if at == end {
        let digest: [u8; 32] = hasher.finalize().into();
        Some(encode_hex_32(&digest))
    } else {
        None
    }
}

enum Look {
    Present(fs::Metadata),
    Absent,
    Denied,
    Error,
}

fn look_at(abs: &Path) -> Look {
    match fs::metadata(abs) {
        Ok(m) => Look::Present(m),
        Err(e) if e.kind() == ErrorKind::NotFound || e.kind() == ErrorKind::NotADirectory => {
            Look::Absent
        }
        Err(e) if e.raw_os_error() == Some(EACCES) => Look::Denied,
        Err(_) => Look::Error,
    }
}

fn sha256_file(abs: &Path) -> Option<String> {
    let mut file = File::open(abs).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest: [u8; 32] = hasher.finalize().into();
    Some(encode_hex_32(&digest))
}

fn file_digest(abs: &Path) -> String {
    let is_git_index = abs.file_name().and_then(|n| n.to_str()) == Some("index")
        && abs.to_string_lossy().contains("/.git/");
    if is_git_index {
        let Ok(bytes) = fs::read(abs) else {
            return "error".to_string();
        };
        return match index_says_digest(&bytes) {
            Some(hex) => format!("index:{hex}"),
            None => format!("file:{}", sha256_hex(&bytes)),
        };
    }
    match sha256_file(abs) {
        Some(hex) => format!("file:{hex}"),
        None => "error".to_string(),
    }
}

fn content_digest(abs: &Path) -> String {
    match look_at(abs) {
        Look::Denied => "denied".to_string(),
        Look::Absent => "absent".to_string(),
        Look::Error => "error".to_string(),
        Look::Present(meta) => {
            if meta.is_dir() {
                "dir".to_string()
            } else if meta.is_file() {
                file_digest(abs)
            } else {
                let ft = meta.file_type();
                if ft.is_socket() {
                    "other:socket".to_string()
                } else if ft.is_fifo() {
                    "other:fifo".to_string()
                } else {
                    "other:special".to_string()
                }
            }
        }
    }
}

fn listing_digest(abs: &Path) -> String {
    match look_at(abs) {
        Look::Denied => "denied".to_string(),
        Look::Absent => "absent".to_string(),
        Look::Error => "error".to_string(),
        Look::Present(meta) => {
            if !meta.is_dir() {
                return "notdir".to_string();
            }
            let Ok(rd) = fs::read_dir(abs) else {
                return "error".to_string();
            };
            let mut lines = Vec::new();
            for item in rd {
                let Ok(entry) = item else {
                    return "error".to_string();
                };
                let Ok(ft) = entry.file_type() else {
                    return "error".to_string();
                };
                let kind = if ft.is_dir() {
                    'd'
                } else if ft.is_file() {
                    'f'
                } else if ft.is_symlink() {
                    'l'
                } else {
                    'o'
                };
                let name = entry.file_name().to_string_lossy().into_owned();
                lines.push(format!("{kind} {name}"));
            }
            lines.sort_by(|a, b| cmp_js_str(a, b));
            let joined = lines.join("\n");
            format!("list:{}", sha256_hex(joined.as_bytes()))
        }
    }
}

/// Compute `digestOf(io, kind, abs)` for `kind` `'f'` or `'l'`.
pub fn digest_of(kind: char, abs: &Path) -> String {
    match kind {
        'f' => content_digest(abs),
        'l' => listing_digest(abs),
        _ => "error".to_string(),
    }
}

/// Compute `machineFile(abs)`.
pub fn machine_file(abs: &Path) -> String {
    let abs_str = abs.to_string_lossy();
    let is_etc_setting = abs_str.starts_with("/etc/") && !abs_str.ends_with(".cache");
    match look_at(abs) {
        Look::Denied => "denied".to_string(),
        Look::Absent => "absent".to_string(),
        Look::Error => "error".to_string(),
        Look::Present(meta) => {
            if meta.is_file() && is_etc_setting && meta.len() <= 100_000 {
                return match sha256_file(abs) {
                    Some(hex) => format!("file:{hex}"),
                    None => "error".to_string(),
                };
            }
            if meta.is_dir() {
                "dir".to_string()
            } else if meta.is_file() {
                let mtime_sec = meta.mtime();
                format!("size:{}:{mtime_sec}", meta.len())
            } else {
                format!("special:{}", meta.rdev())
            }
        }
    }
}

/// Concurrent deduplicating digest cache: every unique `(kind, abs)` is computed strictly once across all threads.
pub struct DigestCache {
    map: Mutex<HashMap<String, Arc<OnceLock<String>>>>,
    computed: AtomicUsize,
}

impl Default for DigestCache {
    fn default() -> Self {
        Self::new()
    }
}

impl DigestCache {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::with_capacity(1024)),
            computed: AtomicUsize::new(0),
        }
    }

    pub fn get_or_compute(&self, key: &str, kind: char, abs: &Path) -> String {
        let cell = {
            let Ok(mut guard) = self.map.lock() else {
                return "error".to_string();
            };
            if let Some(existing) = guard.get(key) {
                Arc::clone(existing)
            } else {
                let created = Arc::new(OnceLock::new());
                guard.insert(key.to_string(), Arc::clone(&created));
                created
            }
        };
        cell.get_or_init(|| {
            self.computed.fetch_add(1, AtomicOrdering::Relaxed);
            match kind {
                'h' => machine_file(abs),
                'l' => listing_digest(abs),
                _ => content_digest(abs),
            }
        })
        .clone()
    }

    pub fn computed(&self) -> usize {
        self.computed.load(AtomicOrdering::Relaxed)
    }
}

#[derive(Deserialize)]
struct RawManifest {
    file: serde_json::Value,
    inputs: serde_json::Value,
    env: serde_json::Value,
    #[serde(rename = "envAll")]
    env_all: serde_json::Value,
    pool: serde_json::Value,
}

struct ParsedManifest {
    file: String,
    inputs: Vec<(String, Option<String>)>,
    env: Vec<(String, Option<String>)>,
    env_all: Option<String>,
    pool: Option<String>,
}

fn parse_pairs(v: &serde_json::Value) -> Option<Vec<(String, Option<String>)>> {
    let arr = v.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for pair in arr {
        let inner = pair.as_array()?;
        if inner.len() != 2 {
            return None;
        }
        let k = inner[0].as_str()?.to_string();
        let val = if inner[1].is_null() {
            None
        } else {
            Some(inner[1].as_str()?.to_string())
        };
        out.push((k, val));
    }
    Some(out)
}

fn parse_opt_str(v: &serde_json::Value) -> Option<Option<String>> {
    if v.is_null() {
        Some(None)
    } else {
        v.as_str().map(|s| Some(s.to_string()))
    }
}

fn parse_manifest(body: &[u8]) -> Option<ParsedManifest> {
    let raw: RawManifest = serde_json::from_slice(body).ok()?;
    let file = raw.file.as_str()?.to_string();
    let inputs = parse_pairs(&raw.inputs)?;
    let env = parse_pairs(&raw.env)?;
    let env_all = parse_opt_str(&raw.env_all)?;
    let pool = parse_opt_str(&raw.pool)?;
    Some(ParsedManifest {
        file,
        inputs,
        env,
        env_all,
        pool,
    })
}

enum ReceiptVerdict {
    Hit(String),
    Fallback,
    Miss,
}

fn mtime_key(path: &Path) -> (i64, u32) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let Ok(mtime) = meta.modified() else {
        return (0, 0);
    };
    match mtime.duration_since(UNIX_EPOCH) {
        Ok(d) => (
            i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
            d.subsec_nanos(),
        ),
        Err(e) => {
            let d = e.duration();
            let secs = i64::try_from(d.as_secs()).unwrap_or(i64::MAX);
            if d.subsec_nanos() == 0 {
                (-secs, 0)
            } else {
                ((-secs).saturating_sub(1), 1_000_000_000 - d.subsec_nanos())
            }
        }
    }
}

/// Evaluate one manifest with zero-I/O checks (`env`, `envAll`, `pool`) first, then deduplicated disk digests.
/// Receipts with `g ` glob inputs fail closed to `Fallback` if all non-glob checks and SHA-256 pass.
fn evaluate_manifest(
    m: &ParsedManifest,
    roots: &Roots,
    env: &BTreeMap<String, String>,
    env_all_digest: &str,
    cache: &DigestCache,
) -> Option<bool> {
    // Zero disk I/O fast rejects first.
    for (k, want) in &m.env {
        let got = env.get(k).map(String::as_str);
        if got != want.as_deref() {
            return None;
        }
    }
    if let Some(want_all) = &m.env_all
        && want_all != env_all_digest
    {
        return None;
    }
    if let Some(want_pool) = &m.pool
        && roots.pool_key.as_deref() != Some(want_pool.as_str())
    {
        return None;
    }

    let mut has_glob = false;
    for (key, want_opt) in &m.inputs {
        let Some(want) = want_opt else { return None };
        if key.len() < 2 || !key.as_bytes()[0].is_ascii() || key.as_bytes()[1] != b' ' {
            return None;
        }
        let kind = key.as_bytes()[0] as char;
        let rest = &key[2..];
        let pk = rest.split('\0').next().unwrap_or("");
        let abs = key_path(pk, roots)?;
        if kind == 'g' {
            has_glob = true;
            continue;
        }
        if !matches!(kind, 'h' | 'l' | 'f') || rest.contains('\0') {
            return None;
        }
        let got = cache.get_or_compute(key, kind, &abs);
        if got == "error" || got != *want {
            return None;
        }
    }
    Some(has_glob)
}

fn lookup_one_dir(
    store_root: &Path,
    prekey: &str,
    file: &str,
    roots: &Roots,
    env: &BTreeMap<String, String>,
    env_all_digest: &str,
    cache: &DigestCache,
) -> ReceiptVerdict {
    if !is_sha256_hex_lower(prekey) {
        return ReceiptVerdict::Miss;
    }
    let dir = store_root.join(format!("v{CAS_VERSION}")).join(prekey);
    let Ok(rd) = fs::read_dir(&dir) else {
        return ReceiptVerdict::Miss;
    };
    let mut entries: Vec<(String, (i64, u32))> = Vec::new();
    for item in rd.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if item.file_type().is_ok_and(|kind| kind.is_file())
            && let Some(stem) = name.strip_suffix(".json")
            && is_sha256_hex_lower(stem)
        {
            let full = dir.join(&name);
            entries.push((name, mtime_key(&full)));
        }
    }
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut saw_fallback = false;
    for (name, _) in entries.into_iter().take(MAX_CHECK) {
        let Some(digest) = name.strip_suffix(".json") else {
            continue;
        };
        let full = dir.join(&name);
        let Ok(bytes) = fs::read(&full) else { continue };
        let Ok(head) = receipt_head(prekey, file, digest) else {
            continue;
        };
        let head_bytes = head.as_bytes();
        if bytes.len() < head_bytes.len() + RECEIPT_END.len() {
            continue;
        }
        if !bytes.starts_with(head_bytes) || !bytes.ends_with(RECEIPT_END) {
            continue;
        }
        let body = &bytes[head_bytes.len()..bytes.len() - RECEIPT_END.len()];
        if sha256_hex(body) != digest {
            continue;
        }
        let Some(manifest) = parse_manifest(body) else {
            continue;
        };
        if manifest.file != file {
            continue;
        }
        let Some(has_glob) = evaluate_manifest(&manifest, roots, env, env_all_digest, cache) else {
            continue;
        };
        if has_glob {
            saw_fallback = true;
            continue;
        }
        return ReceiptVerdict::Hit(digest.to_string());
    }
    if saw_fallback {
        ReceiptVerdict::Fallback
    } else {
        ReceiptVerdict::Miss
    }
}

/// Verify a batch of `{ file, prekey }` entries across `<cas_dir>` and read-only `<cas_dir>/more`.
pub fn verify_batch(
    cas_dir: &Path,
    roots: &Roots,
    env: &BTreeMap<String, String>,
    batch: &[BatchItem],
) -> VerifyReport {
    let cache = DigestCache::new();
    let env_all_digest = env_digest(env);
    let more_dir = cas_dir.join("more");

    let results: Vec<(String, ReceiptVerdict)> = batch
        .par_iter()
        .map(|item| {
            let mut verdict = lookup_one_dir(
                cas_dir,
                &item.prekey,
                &item.file,
                roots,
                env,
                &env_all_digest,
                &cache,
            );
            if matches!(verdict, ReceiptVerdict::Miss) {
                verdict = lookup_one_dir(
                    &more_dir,
                    &item.prekey,
                    &item.file,
                    roots,
                    env,
                    &env_all_digest,
                    &cache,
                );
            } else if matches!(verdict, ReceiptVerdict::Fallback) {
                let secondary = lookup_one_dir(
                    &more_dir,
                    &item.prekey,
                    &item.file,
                    roots,
                    env,
                    &env_all_digest,
                    &cache,
                );
                if matches!(secondary, ReceiptVerdict::Hit(_)) {
                    verdict = secondary;
                }
            }
            (item.file.clone(), verdict)
        })
        .collect();

    let mut hits = BTreeMap::new();
    let mut misses = Vec::new();
    let mut fallbacks = Vec::new();
    for (file, verdict) in results {
        match verdict {
            ReceiptVerdict::Hit(digest) => {
                hits.insert(file, digest);
            }
            ReceiptVerdict::Fallback => fallbacks.push(file),
            ReceiptVerdict::Miss => misses.push(file),
        }
    }
    misses.sort();
    fallbacks.sort();
    VerifyReport {
        hits,
        misses,
        fallbacks,
        digests_computed: cache.computed(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_receipt(
        store: &Path,
        prekey: &str,
        file: &str,
        manifest: serde_json::Value,
    ) -> Result<String, String> {
        let body = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
        let digest = sha256_hex(&body);
        let head = receipt_head(prekey, file, &digest)?;
        let dir = store.join(format!("v{CAS_VERSION}")).join(prekey);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut content = head.into_bytes();
        content.extend_from_slice(&body);
        content.extend_from_slice(RECEIPT_END);
        fs::write(dir.join(format!("{digest}.json")), content).map_err(|e| e.to_string())?;
        Ok(digest)
    }

    #[test]
    fn rooted_inputs_reject_parent_and_absolute_paths() {
        let roots = Roots {
            repo: "root".into(),
            bedrock: None,
            home: None,
            pool_key: None,
        };
        for key in ["repo:../file", "repo:/outside", "bedrock:missing", "file"] {
            assert_eq!(key_path(key, &roots), None);
        }
    }

    #[test]
    fn normalize_env_strips_ephemeral_and_relativizes_home_and_bedrock() {
        let mut raw = BTreeMap::new();
        raw.insert("HOME".to_string(), "/tmp/fake-home".to_string());
        raw.insert(
            "XDG_CONFIG_HOME".to_string(),
            "/tmp/fake-home/.config".to_string(),
        );
        raw.insert("SISO_KIT".to_string(), "/opt/kit-abc".to_string());
        raw.insert("ANTIGRAVITY_TOKEN".to_string(), "drop-me".to_string());
        raw.insert(
            "NODE_OPTIONS".to_string(),
            "--import /tmp/test-cas-observer.ts --max-old-space-size=4096 --test-reporter=spec"
                .to_string(),
        );
        let norm = normalize_env(&raw, Some(Path::new("/opt/kit-abc")));
        assert_eq!(norm.get("HOME").map(String::as_str), Some("<home>"));
        assert_eq!(
            norm.get("XDG_CONFIG_HOME").map(String::as_str),
            Some("<home>/.config")
        );
        assert_eq!(norm.get("SISO_KIT").map(String::as_str), Some("<bedrock>"));
        assert_eq!(
            norm.get("SISO_TEST_CAS_DIR").map(String::as_str),
            Some("<runner>")
        );
        assert!(!norm.contains_key("ANTIGRAVITY_TOKEN"));
        assert_eq!(
            norm.get("NODE_OPTIONS").map(String::as_str),
            Some("--import --max-old-space-size=4096")
        );
    }

    #[test]
    fn verify_batch_hits_misses_more_store_tamper_and_glob_fallback() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let base = temp.path();
        let repo = base.join("repo");
        let cas = base.join("cas");
        let more = cas.join("more");
        fs::create_dir_all(repo.join("src")).map_err(|e| e.to_string())?;
        fs::create_dir_all(&more).map_err(|e| e.to_string())?;

        let f_ok = repo.join("src/ok.ts");
        fs::write(&f_ok, b"export const x = 1;\n").map_err(|e| e.to_string())?;
        let d_ok = digest_of('f', &f_ok);
        let d_dir = digest_of('l', &repo.join("src"));

        let roots = Roots {
            repo: repo.clone(),
            bedrock: None,
            home: None,
            pool_key: Some("pool-v1".to_string()),
        };
        let mut raw_env = BTreeMap::new();
        raw_env.insert("FOO".to_string(), "bar".to_string());
        let env = normalize_env(&raw_env, None);
        let ea = env_digest(&env);

        let pk_hit = "1".repeat(64);
        let hit_digest = write_receipt(
            &cas,
            &pk_hit,
            "src/ok.test.ts",
            serde_json::json!({
                "file": "src/ok.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok], ["l repo:src", d_dir]],
                "env": [["FOO", "bar"]],
                "envAll": ea,
                "pool": "pool-v1"
            }),
        )?;

        let pk_more = "2".repeat(64);
        let more_digest = write_receipt(
            &more,
            &pk_more,
            "src/more.test.ts",
            serde_json::json!({
                "file": "src/more.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok]],
                "env": [],
                "envAll": null,
                "pool": null
            }),
        )?;

        let pk_mut_file = "3".repeat(64);
        write_receipt(
            &cas,
            &pk_mut_file,
            "src/mut.test.ts",
            serde_json::json!({
                "file": "src/mut.test.ts",
                "inputs": [["f repo:src/ok.ts", "file:0000"]],
                "env": [],
                "envAll": null,
                "pool": null
            }),
        )?;

        let pk_mut_env = "4".repeat(64);
        write_receipt(
            &cas,
            &pk_mut_env,
            "src/env.test.ts",
            serde_json::json!({
                "file": "src/env.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok]],
                "env": [["FOO", "baz"]],
                "envAll": null,
                "pool": null
            }),
        )?;

        let pk_mut_pool = "5".repeat(64);
        write_receipt(
            &cas,
            &pk_mut_pool,
            "src/pool.test.ts",
            serde_json::json!({
                "file": "src/pool.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok]],
                "env": [],
                "envAll": null,
                "pool": "pool-v2"
            }),
        )?;

        let pk_tamper = "6".repeat(64);
        let tamper_digest = write_receipt(
            &cas,
            &pk_tamper,
            "src/tamper.test.ts",
            serde_json::json!({
                "file": "src/tamper.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok]],
                "env": [],
                "envAll": null,
                "pool": null
            }),
        )?;
        let tamper_path = cas
            .join(format!("v{CAS_VERSION}"))
            .join(&pk_tamper)
            .join(format!("{tamper_digest}.json"));
        let mut tampered = fs::read_to_string(&tamper_path).map_err(|e| e.to_string())?;
        tampered = tampered.replace("\"env\":[]", "\"env\": []");
        fs::write(&tamper_path, tampered).map_err(|e| e.to_string())?;

        let pk_glob = "7".repeat(64);
        write_receipt(
            &cas,
            &pk_glob,
            "src/glob.test.ts",
            serde_json::json!({
                "file": "src/glob.test.ts",
                "inputs": [["f repo:src/ok.ts", d_ok], ["g repo:src\0\"*.ts\"", "glob:deadbeef"]],
                "env": [],
                "envAll": null,
                "pool": null
            }),
        )?;

        let batch = vec![
            BatchItem {
                file: "src/ok.test.ts".to_string(),
                prekey: pk_hit,
            },
            BatchItem {
                file: "src/more.test.ts".to_string(),
                prekey: pk_more,
            },
            BatchItem {
                file: "src/mut.test.ts".to_string(),
                prekey: pk_mut_file,
            },
            BatchItem {
                file: "src/env.test.ts".to_string(),
                prekey: pk_mut_env,
            },
            BatchItem {
                file: "src/pool.test.ts".to_string(),
                prekey: pk_mut_pool,
            },
            BatchItem {
                file: "src/tamper.test.ts".to_string(),
                prekey: pk_tamper,
            },
            BatchItem {
                file: "src/glob.test.ts".to_string(),
                prekey: pk_glob,
            },
        ];

        let report = verify_batch(&cas, &roots, &env, &batch);

        assert_eq!(
            report.hits.get("src/ok.test.ts").map(String::as_str),
            Some(hit_digest.as_str())
        );
        assert_eq!(
            report.hits.get("src/more.test.ts").map(String::as_str),
            Some(more_digest.as_str())
        );
        assert_eq!(report.hits.len(), 2);
        assert_eq!(report.fallbacks, vec!["src/glob.test.ts"]);
        assert_eq!(
            report.misses,
            vec![
                "src/env.test.ts",
                "src/mut.test.ts",
                "src/pool.test.ts",
                "src/tamper.test.ts"
            ]
        );
        // Only f repo:src/ok.ts and l repo:src should have been hashed across all 7 receipts!
        assert_eq!(report.digests_computed, 2);
        Ok(())
    }

    #[test]
    fn machine_file_hashes_small_etc_and_stats_others() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
        let base = temp.path();
        let f = base.join("bin.so");
        fs::write(&f, b"abcdef").map_err(|e| e.to_string())?;
        let d = machine_file(&f);
        assert!(
            d.starts_with("size:6:"),
            "unexpected machine_file digest: {d}"
        );
        Ok(())
    }
}
