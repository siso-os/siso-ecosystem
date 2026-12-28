//! Checks migration filenames, duplicate prefixes and gaps in configured directories.
use crate::config::{MigrationDirConfig, MigrationNumbering};
use crate::gates::{Finding, GateId, GateReport};
use crate::walker::WalkedFile;
use std::collections::BTreeMap;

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

pub fn run(files: &[WalkedFile], configured_dirs: &[MigrationDirConfig]) -> GateReport {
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

    for cfg in configured_dirs {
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
