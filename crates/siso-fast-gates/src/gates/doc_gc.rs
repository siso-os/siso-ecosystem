//! Document lifecycle checks using `DOC-GC-POLICY.json`, `doc-gc.baseline.json`, and
//! `siso-ecosystem/packages/knowledge/docgc/{scope,frontmatter,checks,distill,ratchet}.ts`.
//!
//! Checks:
//! - `over-cap`: permanent allowlist docs exceeding their `maxLines` cap
//! - `orphan`: inbox docs missing required frontmatter (`created`, `owner`, `status`),
//!   invalid `status`, invalid/future `created` date
//! - `expired`: inbox docs with `status: open` older than `inboxTtlDays`
//! - `fake-distill`: inbox docs with `status: distilled` missing `distill_to` or pointing at a
//!   missing target file/id
//! - `ungraded-number`: inbox docs containing unsourced multipliers/bounds/percentages
//! - Shrink-only baseline ratchet (`doc-gc.baseline.json`): fresh findings and stale entries both fail.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::config::{DocGcBaseline, DocGcPolicy};
use crate::gates::unsourced_numbers;
use crate::gates::{Finding, GateId, GateReport};

const DOC_GC_SKIP_SEGS: &[&str] = &[".git", "node_modules", ".out", "fixtures"];

#[derive(Debug, Clone)]
pub enum DocClass {
    Permanent {
        glob: String,
        max_lines: Option<usize>,
    },
    Inbox,
}

#[derive(Debug, Clone)]
pub struct DocGcRawFinding {
    pub code: &'static str,
    pub file: String,
    pub line: usize,
    pub message: String,
}

impl DocGcRawFinding {
    #[must_use]
    pub fn baseline_key(&self) -> String {
        format!("{} {}", self.code, self.file)
    }
}

/// Classifies a repo-relative `.md` path under `DOC-GC-POLICY.json` (parity with `scope.ts`).
#[must_use]
pub fn classify(rel_path: &str, policy: &DocGcPolicy) -> Option<DocClass> {
    if !rel_path.ends_with(".md") || rel_path.starts_with("scratch/") {
        return None;
    }
    if rel_path
        .split('/')
        .any(|seg| DOC_GC_SKIP_SEGS.contains(&seg))
    {
        return None;
    }
    for allow in &policy.permanent_allowlist {
        if allow.glob.is_match(rel_path) {
            return Some(DocClass::Permanent {
                glob: allow.glob.as_str().to_owned(),
                max_lines: allow.max_lines,
            });
        }
    }
    if policy.inbox_globs.iter().any(|g| g.is_match(rel_path)) {
        return Some(DocClass::Inbox);
    }
    None
}

/// Howard Hinnant's civil-from-days algorithm: converts Unix timestamp to UTC `(year, month, day)`.
#[must_use]
pub fn utc_today_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

/// Parses `YYYY-MM-DD` (prefix of `iso`) into days since Unix epoch, validating calendar bounds.
#[must_use]
pub fn parse_iso_days(iso: &str) -> Option<i64> {
    if iso.len() < 10 || !iso.is_char_boundary(10) {
        return None;
    }
    let prefix = &iso.as_bytes()[..10];
    if prefix.iter().enumerate().any(|(i, b)| {
        if i == 4 || i == 7 {
            *b != b'-'
        } else {
            !b.is_ascii_digit()
        }
    }) {
        return None;
    }
    let y: i64 = std::str::from_utf8(&prefix[0..4]).ok()?.parse().ok()?;
    let m: u32 = std::str::from_utf8(&prefix[5..7]).ok()?.parse().ok()?;
    let d: u32 = std::str::from_utf8(&prefix[8..10]).ok()?.parse().ok()?;
    if !(1..=12).contains(&m) || d == 0 {
        return None;
    }
    let is_leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    let max_d = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if d > max_d {
        return None;
    }
    // Howard Hinnant's days-from-civil algorithm.
    let adj_y = if m <= 2 { y - 1 } else { y };
    let era = adj_y.div_euclid(400);
    let yoe = adj_y.rem_euclid(400);
    let adj_m = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * adj_m + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

#[derive(Debug, Clone)]
enum FmValue {
    Scalar(String),
    List(Vec<String>),
}

#[derive(Debug, Clone)]
struct FmField {
    value: FmValue,
    line: usize,
}

type Frontmatter = HashMap<String, FmField>;

fn unquote(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.len() >= 2 {
        let bytes = trimmed.as_bytes();
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return trimmed[1..trimmed.len() - 1].to_owned();
        }
    }
    trimmed.to_owned()
}

/// Exact parity with `packages/knowledge/docgc/frontmatter.ts`.
fn parse_frontmatter(text: &str) -> Option<Frontmatter> {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.first()?.trim() != "---" {
        return None;
    }
    let end = lines
        .iter()
        .enumerate()
        .skip(1)
        .find_map(|(i, l)| if l.trim() == "---" { Some(i) } else { None })?;

    let mut out: Frontmatter = HashMap::new();
    let mut open: Option<(String, usize, Vec<String>)> = None;

    for (idx, &raw_line) in lines.iter().enumerate().take(end).skip(1) {
        let l = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        // Check indented list item `^\s+-\s*(.*)$`
        if let Some((key, line_no, mut items)) = open.take() {
            let trimmed_start = l.trim_start();
            let has_leading_ws = trimmed_start.len() < l.len();
            if has_leading_ws && let Some(rest) = trimmed_start.strip_prefix('-') {
                items.push(unquote(rest));
                open = Some((key, line_no, items));
                continue;
            }
            out.insert(
                key,
                FmField {
                    value: FmValue::List(items),
                    line: line_no,
                },
            );
        }

        // Check `^([A-Za-z_][\w-]*)\s*:\s*(.*)$`
        let Some((raw_key, raw_val)) = l.split_once(':') else {
            continue;
        };
        let key = raw_key.trim_end();
        let kb = key.as_bytes();
        if kb.is_empty()
            || !(kb[0].is_ascii_alphabetic() || kb[0] == b'_')
            || !kb[1..]
                .iter()
                .all(|&b| (b.is_ascii_alphabetic() || b.is_ascii_digit()) || b == b'_' || b == b'-')
        {
            continue;
        }
        let val = raw_val.trim();
        let line_no = idx + 1;
        if val.is_empty() {
            open = Some((key.to_owned(), line_no, Vec::new()));
        } else if val.starts_with('[') && val.ends_with(']') {
            let items: Vec<String> = val[1..val.len() - 1]
                .split(',')
                .map(unquote)
                .filter(|s| !s.is_empty())
                .collect();
            out.insert(
                key.to_owned(),
                FmField {
                    value: FmValue::List(items),
                    line: line_no,
                },
            );
        } else {
            out.insert(
                key.to_owned(),
                FmField {
                    value: FmValue::Scalar(unquote(val)),
                    line: line_no,
                },
            );
        }
    }

    if let Some((key, line_no, items)) = open {
        out.insert(
            key,
            FmField {
                value: FmValue::List(items),
                line: line_no,
            },
        );
    }

    Some(out)
}

fn fm_scalar<'a>(fm: &'a Frontmatter, key: &str) -> &'a str {
    match fm.get(key) {
        Some(FmField {
            value: FmValue::Scalar(s),
            ..
        }) => s.as_str(),
        _ => "",
    }
}

fn fm_list(fm: &Frontmatter, key: &str) -> Vec<String> {
    match fm.get(key) {
        Some(FmField {
            value: FmValue::Scalar(s),
            ..
        }) if !s.is_empty() => vec![s.clone()],
        Some(FmField {
            value: FmValue::List(v),
            ..
        }) => v.clone(),
        _ => Vec::new(),
    }
}

fn json_holds_id(v: &serde_json::Value, id: &str) -> bool {
    match v {
        serde_json::Value::Array(arr) => arr.iter().any(|x| json_holds_id(x, id)),
        serde_json::Value::Object(map) => {
            map.get("id").and_then(serde_json::Value::as_str) == Some(id)
                || map.get("key").and_then(serde_json::Value::as_str) == Some(id)
                || map.values().any(|x| json_holds_id(x, id))
        }
        _ => false,
    }
}

fn id_in_target(path: &Path, id: &str) -> bool {
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    let name = path.to_string_lossy();
    if name.ends_with(".json") {
        serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|v| json_holds_id(&v, id))
    } else if name.ends_with(".jsonl") {
        text.lines().any(|l| {
            !l.trim().is_empty()
                && serde_json::from_str::<serde_json::Value>(l).is_ok_and(|v| json_holds_id(&v, id))
        })
    } else if name.ends_with(".md") {
        text.lines().any(|l| {
            let hashes = l.bytes().take_while(|&b| b == b'#').count();
            (1..=6).contains(&hashes)
                && l.as_bytes()
                    .get(hashes)
                    .is_some_and(u8::is_ascii_whitespace)
                && l.contains(id)
        })
    } else {
        text.contains(id)
    }
}

fn check_distill_ref(repo: &Path, target_ref: &str) -> Option<String> {
    let (path_part, id_part) = match target_ref.split_once('#') {
        Some((p, i)) => (p, Some(i)),
        None => (target_ref, None),
    };
    if path_part.is_empty() {
        return Some(format!("distill_to {target_ref}: (empty) does not exist"));
    }
    let full = repo.join(path_part);
    if !crate::config::valid_relative(path_part)
        || !full
            .canonicalize()
            .is_ok_and(|p| p.starts_with(repo) && p.is_file())
    {
        return Some(format!(
            "distill_to {target_ref}: {path_part} does not exist"
        ));
    }
    if let Some(id) = id_part
        && (id.is_empty() || !id_in_target(&full, id))
    {
        return Some(format!(
            "distill_to {target_ref}: id \"{id}\" is not in {path_part}"
        ));
    }
    None
}

/// Shared read-only scan context for `doc-gc` worker threads.
pub struct DocGcScanCtx<'a> {
    pub repo: &'a Path,
    pub now_iso: &'a str,
    pub now_days: i64,
    pub ttl_days: i64,
}

/// Scans one classified `.md` file for `doc-gc` violations (runs inside worker threads).
pub fn scan_classified_file(
    ctx: &DocGcScanCtx<'_>,
    rel_path: &str,
    bytes: &[u8],
    class: &DocClass,
    out: &mut Vec<DocGcRawFinding>,
) {
    let repo = ctx.repo;
    let now_iso = ctx.now_iso;
    let now_days = ctx.now_days;
    let ttl_days = ctx.ttl_days;
    let text = String::from_utf8_lossy(bytes);
    match class {
        DocClass::Permanent { glob, max_lines } => {
            if let Some(cap) = max_lines {
                let trimmed = text.strip_suffix('\n').unwrap_or(&text);
                let line_count = memchr::memchr_iter(b'\n', trimmed.as_bytes()).count() + 1;
                if line_count > *cap {
                    out.push(DocGcRawFinding {
                        code: "over-cap",
                        file: rel_path.to_owned(),
                        line: cap + 1,
                        message: format!("{line_count} lines over the {cap}-line cap ({glob})"),
                    });
                }
            }
        }
        DocClass::Inbox => {
            // Check ungraded numbers on inbox docs (parity with `packages/knowledge/docgc/numbers.ts`).
            for hit in unsourced_numbers::lint_markdown(&text) {
                out.push(DocGcRawFinding {
                    code: "ungraded-number",
                    file: rel_path.to_owned(),
                    line: hit.line,
                    message: hit.message,
                });
            }

            let Some(fm) = parse_frontmatter(&text) else {
                out.push(DocGcRawFinding {
                    code: "orphan",
                    file: rel_path.to_owned(),
                    line: 1,
                    message: "no frontmatter and not in permanentAllowlist".to_owned(),
                });
                return;
            };

            let missing: Vec<&str> = ["created", "owner", "status"]
                .into_iter()
                .filter(|k| fm_scalar(&fm, k).is_empty())
                .collect();
            if !missing.is_empty() {
                out.push(DocGcRawFinding {
                    code: "orphan",
                    file: rel_path.to_owned(),
                    line: 1,
                    message: format!("frontmatter lacks {}", missing.join(", ")),
                });
                return;
            }

            let status = fm_scalar(&fm, "status");
            if !matches!(status, "open" | "distilled" | "retired") {
                let line = fm.get("status").map_or(1, |f| f.line);
                out.push(DocGcRawFinding {
                    code: "orphan",
                    file: rel_path.to_owned(),
                    line,
                    message: format!("status \"{status}\" is not open|distilled|retired"),
                });
                return;
            }

            let created = fm_scalar(&fm, "created");
            let created_line = fm.get("created").map_or(1, |f| f.line);
            let Some(created_days) = parse_iso_days(created) else {
                out.push(DocGcRawFinding {
                    code: "orphan",
                    file: rel_path.to_owned(),
                    line: created_line,
                    message: format!("created \"{created}\" is not YYYY-MM-DD"),
                });
                return;
            };

            if created_days > now_days {
                out.push(DocGcRawFinding {
                    code: "orphan",
                    file: rel_path.to_owned(),
                    line: created_line,
                    message: format!("created {created} is after --now {now_iso}"),
                });
                return;
            }

            if status == "open" {
                let age = now_days - created_days;
                if age > ttl_days {
                    let born = &created[..10];
                    out.push(DocGcRawFinding {
                        code: "expired",
                        file: rel_path.to_owned(),
                        line: created_line,
                        message: format!("open for {age} days (TTL {ttl_days}), created {born}"),
                    });
                }
            } else if status == "distilled" {
                let refs = fm_list(&fm, "distill_to");
                let line = fm
                    .get("distill_to")
                    .or_else(|| fm.get("status"))
                    .map_or(1, |f| f.line);
                if refs.is_empty() {
                    out.push(DocGcRawFinding {
                        code: "fake-distill",
                        file: rel_path.to_owned(),
                        line,
                        message: "status distilled with no distill_to refs".to_owned(),
                    });
                } else {
                    for target_ref in refs {
                        if let Some(problem) = check_distill_ref(repo, &target_ref) {
                            out.push(DocGcRawFinding {
                                code: "fake-distill",
                                file: rel_path.to_owned(),
                                line,
                                message: problem,
                            });
                        }
                    }
                }
            }
        }
    }
}

fn baseline_entry_line(raw_lines: &[String], entry: &str) -> usize {
    let needle = serde_json::to_string(entry).unwrap_or_else(|_| format!("\"{entry}\""));
    raw_lines
        .iter()
        .position(|l| l.contains(&needle))
        .map_or(1, |idx| idx + 1)
}

/// Applies the shrink-only `doc-gc.baseline.json` ratchet (exact parity with `ratchet.ts`).
#[must_use]
pub fn evaluate(
    inbox_count: usize,
    permanent_count: usize,
    raw_findings: Vec<DocGcRawFinding>,
    baseline: Option<&DocGcBaseline>,
) -> GateReport {
    let mut budget: HashMap<String, usize> = HashMap::new();
    if let Some(base) = baseline {
        for entry in &base.entries {
            *budget.entry(entry.clone()).or_insert(0) += 1;
        }
    }

    let mut fresh_findings: Vec<Finding> = Vec::new();
    let mut tolerated = 0usize;

    for raw in raw_findings {
        let key = raw.baseline_key();
        let left = budget.get_mut(&key);
        if let Some(rem) = left
            && *rem > 0
        {
            *rem -= 1;
            tolerated += 1;
        } else {
            fresh_findings.push(Finding::new(
                raw.file,
                raw.line,
                format!("doc-gc/{}", raw.code),
                raw.message,
            ));
        }
    }

    if let Some(base) = baseline {
        let mut stale_entries: Vec<String> = Vec::new();
        for (entry, count) in budget {
            for _ in 0..count {
                stale_entries.push(entry.clone());
            }
        }
        stale_entries.sort();
        for entry in stale_entries {
            let line = baseline_entry_line(&base.raw_lines, &entry);
            fresh_findings.push(Finding::new(
                "doc-gc.baseline.json",
                line,
                "doc-gc/stale-baseline",
                format!("stale baseline entry \"{entry}\": delete it (baseline only shrinks)"),
            ));
        }
    }

    GateReport::from_findings(
        GateId::DocGc,
        inbox_count + permanent_count,
        format!(
            "{inbox_count} inbox, {permanent_count} permanent doc(s) scanned ({tolerated} baselined)"
        ),
        fresh_findings,
    )
}
