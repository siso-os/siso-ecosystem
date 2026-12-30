//! Load expectations before the scan. Hash the same bytes the other gates read.
//! A path is read from the repository root, or else from the folder of the lock, where `sha256sum` was run.
use super::{Finding, GateId, GateReport};
use crate::walker::WalkedFile;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

/// The path without `.` and `..`, or None when it leaves the repository.
fn normal(path: &str) -> Option<String> {
    if path.starts_with('/') || path.contains('\\') {
        return None;
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            name => parts.push(name),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

#[derive(Default)]
pub struct Lock {
    targets: HashMap<String, (usize, String)>,
    path: String,
    findings: Vec<Finding>,
}
impl Lock {
    pub fn load(repo: &Path, path: &str, files: &[WalkedFile]) -> Self {
        let mut lock = Self {
            path: path.into(),
            ..Self::default()
        };
        let names: HashSet<_> = files.iter().map(|f| f.rel_path.as_str()).collect();
        let text = names
            .contains(path)
            .then(|| fs::read_to_string(repo.join(path)).ok())
            .flatten();
        let Some(text) = text else {
            lock.record(1, "missing", "lock is missing or unreadable");
            return lock;
        };
        for (idx, line) in text.lines().map(str::trim).enumerate() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((hash, raw)) = line.split_once(' ').filter(|(h, _)| {
                h.len() == 64
                    && h.bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            }) else {
                lock.record(idx + 1, "bad-line", "expected a SHA-256 and path");
                continue;
            };
            let rel = raw.trim_start().trim_start_matches('*');
            let beside = path
                .rsplit_once('/')
                .filter(|_| !rel.starts_with('/'))
                .and_then(|(dir, _)| normal(&format!("{dir}/{rel}")));
            let from_root = normal(rel);
            if from_root.is_none() && beside.is_none() {
                lock.record(
                    idx + 1,
                    "outside-repo",
                    format!("{rel} leaves the repository"),
                );
                continue;
            }
            let Some(target) = [from_root, beside]
                .into_iter()
                .flatten()
                .find(|t| names.contains(t.as_str()))
            else {
                lock.record(
                    idx + 1,
                    "missing-file",
                    format!("{rel} is locked, but missing or excluded"),
                );
                continue;
            };
            if lock
                .targets
                .insert(target, (idx + 1, hash.into()))
                .is_some()
            {
                lock.record(
                    idx + 1,
                    "duplicate",
                    format!("{rel} is listed more than once"),
                );
            }
        }
        if lock.findings.is_empty() && lock.targets.is_empty() {
            lock.record(1, "empty", "lock lists no files");
        }
        lock
    }
    fn record(&mut self, line: usize, rule: &str, message: impl Into<String>) {
        self.findings.push(Finding::new(
            &self.path,
            line,
            format!("conformance-lock/{rule}"),
            message,
        ));
    }
    pub fn contains(&self, path: &str) -> bool {
        self.targets.contains_key(path)
    }
    pub fn check(&self, path: &str, bytes: &[u8], out: &mut Vec<Finding>) {
        let Some((line, want)) = self.targets.get(path) else {
            return;
        };
        let got = sha256_hex(bytes);
        if got != *want {
            out.push(Finding::new(
                &self.path,
                *line,
                "conformance-lock/drifted",
                format!(
                    "{path} changed (lock {:.12}, file {got:.12})",
                    want.as_str()
                ),
            ));
        }
    }
    pub fn report(mut self, drift: Vec<Finding>) -> GateReport {
        self.findings.extend(drift);
        GateReport::from_findings(
            GateId::ConformanceLock,
            self.targets.len(),
            format!("{} locked file(s)", self.targets.len()),
            self.findings,
        )
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}
