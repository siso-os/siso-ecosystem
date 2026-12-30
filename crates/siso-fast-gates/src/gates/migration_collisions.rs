//! Checks migration filenames, duplicate prefixes and gaps in the migration directories, and finds the numbers that two open
//! pull requests both take, which no check of one branch can see.
use crate::config::{MigrationDirConfig, MigrationNumbering, Migrations};
use crate::gates::{Finding, GateId, GateReport};
use crate::walker::WalkedFile;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

fn is_slug_first(b: u8) -> bool {
    b.is_ascii_alphabetic() || b.is_ascii_digit()
}

fn is_slug_rest(b: u8) -> bool {
    b.is_ascii_alphabetic() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
}

/// Parses a migration basename under the folder's numbering rule.
/// Returns `(raw_prefix, parsed_number)` if valid.
#[must_use]
pub fn parse_migration_filename(name: &str, numbering: MigrationNumbering) -> Option<(&str, u64)> {
    let stem = name.strip_suffix(".sql")?;
    let (prefix, slug) = stem.split_once('_')?;
    let digits_ok = match numbering {
        MigrationNumbering::Sequence => {
            prefix.len() >= 4 && prefix.bytes().all(|b| b.is_ascii_digit())
        }
        MigrationNumbering::Timestamp => {
            prefix.len() == 14 && prefix.bytes().all(|b| b.is_ascii_digit())
        }
    };
    if !digits_ok {
        return None;
    }
    let slug_bytes = slug.as_bytes();
    let first = *slug_bytes.first()?;
    if !is_slug_first(first) || !slug_bytes[1..].iter().all(|&b| is_slug_rest(b)) {
        return None;
    }
    let number = prefix.parse::<u64>().ok()?;
    Some((prefix, number))
}

/// The rules of each folder that holds one of `files`: its own row, or a default for one below a `discover` folder. A found
/// folder is numbered by timestamp when any of its files is, for no sequence reaches fourteen digits.
fn directories(files: &[&str], cfg: &Migrations) -> Vec<MigrationDirConfig> {
    let mut found: BTreeMap<&str, MigrationNumbering> = BTreeMap::new();
    for (dir, name) in files.iter().filter_map(|f| f.rsplit_once('/')) {
        let below = |parent: &String| {
            dir.strip_prefix(parent.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        if !name.ends_with(".sql")
            || cfg.dirs.iter().any(|d| d.dir == dir)
            || !cfg.discover.iter().any(below)
        {
            continue;
        }
        let numbering = found.entry(dir).or_default();
        if parse_migration_filename(name, MigrationNumbering::Timestamp).is_some() {
            *numbering = MigrationNumbering::Timestamp;
        }
    }
    let mut out = cfg.dirs.clone();
    out.extend(
        found
            .into_iter()
            .map(|(dir, numbering)| MigrationDirConfig {
                dir: dir.to_owned(),
                numbering,
                pinned_duplicates: HashSet::new(),
                allow_gaps: false,
            }),
    );
    out
}

/// The open pull requests, in the order they will land, each with the files it changes.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Queue {
    /// The files on trunk. Without them the checkout's own files stand for trunk.
    pub trunk: Option<Vec<String>>,
    pub queue: Vec<QueuedPr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueuedPr {
    pub pr: u64,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CollisionKind {
    /// Trunk has the number, or a later one: the migration would run out of order.
    PrVsTrunk,
    /// A pull request ahead of it in the queue takes the number.
    PrVsPr,
    /// The pull request takes the number twice.
    PrInternal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collision {
    pub kind: CollisionKind,
    pub pr: u64,
    pub file: String,
    pub against: String,
    /// The number to take instead, for a sequence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_free: Option<u64>,
}

/// Lands the queue on paper: each pull request takes its numbers in turn, and one that is taken is a collision.
#[must_use]
pub fn queue_collisions(trunk: &[String], queue: &[QueuedPr], cfg: &Migrations) -> Vec<Collision> {
    let every: Vec<&str> = trunk
        .iter()
        .chain(queue.iter().flat_map(|p| &p.files))
        .map(String::as_str)
        .collect();
    let dirs: BTreeMap<String, MigrationNumbering> = directories(&every, cfg)
        .into_iter()
        .map(|d| (d.dir, d.numbering))
        .collect();
    let claim = |file: &str| -> Option<(String, u64)> {
        let (dir, name) = file.rsplit_once('/')?;
        let (_, number) = parse_migration_filename(name, *dirs.get(dir)?)?;
        Some((dir.to_owned(), number))
    };

    let on_trunk: HashSet<&str> = trunk.iter().map(String::as_str).collect();
    let mut taken: BTreeMap<(String, u64), (Option<u64>, &str)> = BTreeMap::new();
    let mut trunk_top: BTreeMap<String, u64> = BTreeMap::new();
    for file in trunk {
        if let Some((dir, number)) = claim(file) {
            let top = trunk_top.entry(dir.clone()).or_default();
            *top = number.max(*top);
            taken.insert((dir, number), (None, file));
        }
    }
    let mut top = trunk_top.clone();
    let mut out = Vec::new();
    for p in queue {
        let mut files: Vec<&str> = p.files.iter().map(String::as_str).collect();
        files.retain(|f| !on_trunk.contains(f));
        files.sort_unstable();
        files.dedup();
        for file in files {
            let Some((dir, number)) = claim(file) else {
                continue;
            };
            let highest = trunk_top.get(&dir).copied();
            let hit = match taken.get(&(dir.clone(), number)) {
                Some(&(None, other)) => Some((CollisionKind::PrVsTrunk, format!("trunk {other}"))),
                Some(&(Some(pr), other)) if pr == p.pr => {
                    Some((CollisionKind::PrInternal, other.to_owned()))
                }
                Some(&(Some(pr), other)) => {
                    Some((CollisionKind::PrVsPr, format!("PR {pr} {other}")))
                }
                None => highest.filter(|h| number < *h).map(|h| {
                    (
                        CollisionKind::PrVsTrunk,
                        format!("trunk {dir} is already at {h:04}"),
                    )
                }),
            };
            match hit {
                Some((kind, against)) => {
                    let sequence = dirs.get(&dir) == Some(&MigrationNumbering::Sequence);
                    let next = top.get(&dir).map_or(1, |n| n.saturating_add(1));
                    out.push(Collision {
                        kind,
                        pr: p.pr,
                        file: file.to_owned(),
                        against,
                        next_free: sequence.then_some(next),
                    });
                }
                None => {
                    let t = top.entry(dir.clone()).or_default();
                    *t = number.max(*t);
                    taken.insert((dir, number), (Some(p.pr), file));
                }
            }
        }
    }
    out
}

pub fn run(files: &[WalkedFile], cfg: &Migrations) -> GateReport {
    let names: Vec<&str> = files.iter().map(|f| f.rel_path.as_str()).collect();
    let configured_dirs = directories(&names, cfg);
    let mut sql_by_dir: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for wf in files {
        if wf.rel_path.ends_with(".sql")
            && let Some((dir, _)) = wf.rel_path.rsplit_once('/')
        {
            sql_by_dir.entry(dir).or_default().push(wf.rel_path.clone());
        }
    }
    let mut findings: Vec<Finding> = Vec::new();
    let mut scanned = 0usize;

    for cfg in &configured_dirs {
        let dir_path = &cfg.dir;
        let mut dir_files = sql_by_dir.remove(dir_path.as_str()).unwrap_or_default();
        dir_files.sort();
        scanned += dir_files.len();

        // Group valid files by parsed number value (catches both `0036`/`0036` and `0036`/`00036`).
        let mut by_num: BTreeMap<u64, Vec<(String, String)>> = BTreeMap::new();
        let mut max_num: u64 = 0;

        for rel in &dir_files {
            let basename = rel.rsplit('/').next().unwrap_or(rel);
            match parse_migration_filename(basename, cfg.numbering) {
                Some((raw_prefix, num)) => {
                    if num > max_num {
                        max_num = num;
                    }
                    by_num
                        .entry(num)
                        .or_default()
                        .push((raw_prefix.to_owned(), rel.clone()));
                }
                None => {
                    let kind = match cfg.numbering {
                        MigrationNumbering::Sequence => "sequence (0001_name.sql)",
                        MigrationNumbering::Timestamp => "timestamp (YYYYMMDDHHMMSS_name.sql)",
                    };
                    findings.push(Finding::new(
                        rel.clone(),
                        1,
                        "migrations/bad-name",
                        format!("filename does not follow {kind} migration numbering"),
                    ));
                }
            }
        }

        let next_free = max_num.saturating_add(1);

        for (num, list) in &by_num {
            if list.len() < 2 {
                continue;
            }
            let padded = format!("{num:04}");
            let is_pinned = cfg.pinned_duplicates.contains(&padded)
                || list
                    .iter()
                    .all(|(raw, _)| cfg.pinned_duplicates.contains(raw));
            if is_pinned {
                continue;
            }
            let first_file = &list[0].1;
            for (raw_prefix, dup_file) in &list[1..] {
                findings.push(Finding::new(
                    dup_file.clone(),
                    1,
                    "migrations/duplicate-number",
                    format!(
                        "duplicate migration prefix {raw_prefix} (also {first_file}); renumber to {next_free:04}"
                    ),
                ));
            }
        }

        if !cfg.allow_gaps && cfg.numbering == MigrationNumbering::Sequence {
            let nums: Vec<u64> = by_num.keys().copied().collect();
            for pair in nums.windows(2) {
                let prev = pair[0];
                let cur = pair[1];
                if cur != prev + 1 {
                    let culprit = by_num
                        .get(&cur)
                        .and_then(|v| v.first())
                        .map_or_else(|| dir_path.clone(), |(_, f)| f.clone());
                    findings.push(Finding::new(
                        culprit,
                        1,
                        "migrations/gap",
                        format!(
                            "non-monotonic sequence numbering jumps from {prev:04} to {cur:04} (expected {:04})",
                            prev + 1
                        ),
                    ));
                }
            }
        }
    }

    GateReport::from_findings(
        GateId::MigrationCollisions,
        scanned,
        format!(
            "{} migration file(s) across {} dir(s)",
            scanned,
            configured_dirs.len()
        ),
        findings,
    )
}
