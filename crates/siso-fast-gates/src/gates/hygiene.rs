use super::Finding;
use percent_encoding::percent_decode_str;
use pulldown_cmark::{Event, Parser, Tag};
use regex::bytes::RegexSet;
use std::{collections::BTreeMap, path::Path};

#[derive(Clone)]
pub struct Patterns {
    names: Vec<String>,
    regex: RegexSet,
}

impl Patterns {
    pub fn new(extra: &BTreeMap<String, String>) -> Result<Self, String> {
        let mut rules = BTreeMap::from([
            ("private-key".to_owned(), r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----".to_owned()),
            ("credential".to_owned(), r#"(?i-u)\b(?:api[_-]?key|password|secret|access[_-]?token)["']?\s*[:=]\s*["']?[a-z0-9_+/.=-]{12,}"#.to_owned()),
        ]);
        for (id, pattern) in extra {
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                || rules.insert(id.clone(), pattern.clone()).is_some()
            {
                return Err("invalid or reserved forbiddenPatterns rule name".into());
            }
        }
        let regex = regex::bytes::RegexSetBuilder::new(rules.values())
            .multi_line(true)
            .build()
            .map_err(|_| "invalid forbiddenPatterns regex")?;
        if regex.is_match(b"") {
            return Err("forbiddenPatterns may not match empty input".into());
        }
        Ok(Self {
            names: rules.into_keys().collect(),
            regex,
        })
    }

    pub fn scan(&self, path: &str, bytes: &[u8], out: &mut Vec<Finding>) {
        if !self.regex.is_match(bytes) {
            return;
        }
        for (index, line) in bytes.split(|&b| b == b'\n').enumerate() {
            for rule in self.regex.matches(line) {
                if path == "gates.config.json"
                    && !matches!(self.names[rule].as_str(), "credential" | "private-key")
                {
                    continue;
                }
                out.push(Finding::new(
                    path,
                    index + 1,
                    format!("secrets/{}", self.names[rule]),
                    "forbidden content (redacted)",
                ));
            }
        }
    }
}

pub fn links(repo: &Path, path: &str, bytes: &[u8], out: &mut Vec<Finding>) {
    let text = String::from_utf8_lossy(bytes);
    let mut last = 0;
    let mut line = 1;
    for (event, range) in Parser::new(&text).into_offset_iter() {
        let Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) = event else {
            continue;
        };
        let url = dest_url.split(['#', '?']).next().unwrap_or_default();
        if url.is_empty()
            || url.starts_with("//")
            || url.split('/').next().is_some_and(|s| s.contains(':'))
        {
            continue;
        }
        let target = percent_decode_str(url).decode_utf8_lossy();
        let base = if target.starts_with('/') {
            repo.to_path_buf()
        } else {
            repo.join(path).parent().unwrap_or(repo).to_path_buf()
        };
        if !base
            .join(target.trim_start_matches('/'))
            .canonicalize()
            .is_ok_and(|p| p.starts_with(repo))
        {
            line += memchr::memchr_iter(b'\n', &text.as_bytes()[last..range.start]).count();
            last = range.start;
            out.push(Finding::new(
                path,
                line,
                "doc-links/broken",
                "local link has no target inside the repository",
            ));
        }
    }
}
