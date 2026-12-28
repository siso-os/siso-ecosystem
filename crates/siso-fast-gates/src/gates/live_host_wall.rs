//! Case-insensitive matching with a shared substring prefilter.
use memchr::memmem;

use crate::gates::Finding;
#[must_use]
pub fn has_live_scan_ext(rel_path: &str) -> bool {
    let Some((_prefix, ext)) = rel_path.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext,
        "ts" | "tsx"
            | "mts"
            | "cts"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "json"
            | "yml"
            | "yaml"
            | "sh"
            | "bash"
            | "html"
            | "toml"
            | "env"
            | "ini"
            | "conf"
    )
}

#[inline]
fn host_byte(c: u8) -> bool {
    (c.is_ascii_alphabetic() || c.is_ascii_digit()) || c == b'-'
}

/// Precompiled SIMD searcher set for `liveHosts` (shared read-only across worker threads).
pub struct LiveHostMatcher {
    hosts: Vec<String>,
    host_finders: Vec<memmem::Finder<'static>>,
    /// Minimal substring cover: every host in `hosts` contains at least one needle in
    /// `cover_finders`, so if none of `cover_finders` matches `lower_buf`, no host can match.
    cover_finders: Vec<memmem::Finder<'static>>,
}

impl LiveHostMatcher {
    #[must_use]
    pub fn new(hosts: Vec<String>) -> Self {
        // Compute minimal substring cover (any host that contains another host in `hosts` as a
        // substring is covered by that shorter host).
        let mut cover: Vec<String> = Vec::new();
        for (i, candidate) in hosts.iter().enumerate() {
            let covered_by_other = hosts.iter().enumerate().any(|(j, other)| {
                i != j
                    && other.len() <= candidate.len()
                    && candidate.contains(other.as_str())
                    && (other.len() < candidate.len() || j < i)
            });
            if !covered_by_other {
                cover.push(candidate.clone());
            }
        }

        let host_finders = hosts
            .iter()
            .map(|h| memmem::Finder::new(h.as_bytes()).into_owned())
            .collect();
        let cover_finders = cover
            .iter()
            .map(|h| memmem::Finder::new(h.as_bytes()).into_owned())
            .collect();

        Self {
            hosts,
            host_finders,
            cover_finders,
        }
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.hosts.is_empty()
    }

    #[must_use]
    pub fn host_count(&self) -> usize {
        self.hosts.len()
    }

    /// Scans `bytes` using the worker's reusable `lower_buf` (zero allocation on steady state).
    pub fn scan_file(
        &self,
        rel_path: &str,
        bytes: &[u8],
        lower_buf: &mut Vec<u8>,
        out: &mut Vec<Finding>,
    ) {
        if self.hosts.is_empty() || bytes.is_empty() {
            return;
        }

        lower_buf.clear();
        lower_buf.reserve(bytes.len());
        lower_buf.extend(bytes.iter().map(u8::to_ascii_lowercase));

        if !self
            .cover_finders
            .iter()
            .any(|finder| finder.find(lower_buf).is_some())
        {
            return;
        }

        // For each host h in order, find occurrences bounded by
        //   (i == 0 || !host_byte(t[i - 1]) && t[i - 1] != '.') && (e == t.len() || !host_byte(t[e]))
        // keeping the first host matched per 1-based line, then sorted by line.
        let mut hits: Vec<(usize, usize)> = Vec::new();
        let mut line_starts: Option<Vec<usize>> = None;

        for (h_idx, (host, finder)) in self.hosts.iter().zip(&self.host_finders).enumerate() {
            let w_len = host.len();
            let mut pos = 0usize;
            while pos < lower_buf.len() {
                let Some(rel) = finder.find(&lower_buf[pos..]) else {
                    break;
                };
                let i = pos + rel;
                let e = i + w_len;
                let left_ok = i == 0 || (!host_byte(lower_buf[i - 1]) && lower_buf[i - 1] != b'.');
                let right_ok = e == lower_buf.len() || !host_byte(lower_buf[e]);
                if left_ok && right_ok {
                    let starts = line_starts.get_or_insert_with(|| compute_line_starts(bytes));
                    let line = line_of_offset(starts, i);
                    if !hits.iter().any(|&(l, _)| l == line) {
                        hits.push((line, h_idx));
                    }
                }
                pos = i + 1;
            }
        }

        hits.sort_unstable();
        for (line, _) in hits {
            out.push(Finding::new(
                rel_path,
                line,
                "live/host-literal",
                "use a local test host",
            ));
        }
    }
}

fn compute_line_starts(bytes: &[u8]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for pos in memchr::memchr_iter(b'\n', bytes) {
        starts.push(pos + 1);
    }
    starts
}

fn line_of_offset(starts: &[usize], offset: usize) -> usize {
    match starts.binary_search(&offset) {
        Ok(idx) => idx + 1,
        Err(idx) => idx,
    }
}
