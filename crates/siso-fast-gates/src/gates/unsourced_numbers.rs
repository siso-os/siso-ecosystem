//! `unsourced-numbers` gate: exact parity with `bin/siso-unsourced-numbers.ts` and
//! `packages/scan/unsourced.ts` (`maskLinkDestinations` + `lintText`).
//!
//! Flags multipliers (`10x`, `4,029x`, `10-30x`, `1.5×`), speed bounds (`<5 ms`, `≤ 2 s`, `&lt;10 ms`),
//! and percentages (`99%`) in Markdown prose unless graded on the same line or the next line with:
//!   `[MEASURED: <receipt>]`, `[PRIMARY: <locator>]`, `[DERIVED: <formula>]`,
//!   `[VENDOR_CLAIM]`, `[VENDOR_CLAIM: <who>]`, or `[UNVERIFIED]`.
//!
//! Skips fenced code blocks (` ``` ` / ` ~~~ `), inline backtick spans, HTML comments,
//! inline/reference link destinations, autolinks, and bare http(s) URLs.

use std::borrow::Cow;

use crate::gates::Finding;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsourcedHit {
    pub line: usize,
    pub claim: String,
    pub kind: &'static str,
    pub message: String,
}

fn blank_non_newlines(s: &str, out: &mut String) {
    for ch in s.chars() {
        if ch == '\n' {
            out.push('\n');
        } else {
            out.push(' ');
        }
    }
}

fn mask_reference_definitions(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if let Some(colon_end) = reference_definition_head_end(line) {
            out.push_str(&line[..colon_end]);
            blank_non_newlines(&line[colon_end..], &mut out);
        } else {
            out.push_str(line);
        }
    }
    out
}

/// Matches `^( {0,3}\[[^\]\n]+\]:)([ \t]*<?\S+>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$`
/// returning the byte index immediately after `]:` when the full line is a reference definition.
fn reference_definition_head_end(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    if bytes.get(i) != Some(&b'[') {
        return None;
    }
    let label_start = i + 1;
    let close_rel = memchr::memchr(b']', &bytes[label_start..])?;
    if close_rel == 0 {
        return None;
    }
    let after_bracket = label_start + close_rel + 1;
    if bytes.get(after_bracket) != Some(&b':') {
        return None;
    }
    let head_end = after_bracket + 1;
    let rest = &line[head_end..];
    let trimmed = rest.trim_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() {
        return None;
    }
    // First token: `<?\S+>?`
    let after_url = match trimmed.find([' ', '\t']) {
        Some(ws) => trimmed[ws..].trim_matches([' ', '\t']),
        None => return Some(head_end),
    };
    if after_url.is_empty() {
        return Some(head_end);
    }
    // Optional title: `"..."`, `'...'`, or `(...)`
    let ab = after_url.as_bytes();
    let valid_title = (ab.len() >= 2
        && ab[0] == b'"'
        && ab[ab.len() - 1] == b'"'
        && !ab[1..ab.len() - 1].contains(&b'"'))
        || (ab.len() >= 2
            && ab[0] == b'\''
            && ab[ab.len() - 1] == b'\''
            && !ab[1..ab.len() - 1].contains(&b'\''))
        || (ab.len() >= 2
            && ab[0] == b'('
            && ab[ab.len() - 1] == b')'
            && !ab[1..ab.len() - 1].contains(&b')'));
    if valid_title { Some(head_end) } else { None }
}

fn mask_urls(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // Autolink: `<https?://[^>\s]*>`
        if bytes[i] == b'<'
            && (bytes[i + 1..].starts_with(b"http://") || bytes[i + 1..].starts_with(b"https://"))
        {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != b'>' && !bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'>' {
                blank_non_newlines(&text[i..=j], &mut out);
                i = j + 1;
                continue;
            }
        }
        // Bare URL: `\bhttps?://[^\s)\]>]+`
        let word_before = i > 0 && is_word(bytes[i - 1]);
        if !word_before
            && (bytes[i..].starts_with(b"http://") || bytes[i..].starts_with(b"https://"))
        {
            let mut j = i + 7;
            while j < bytes.len()
                && !bytes[j].is_ascii_whitespace()
                && !matches!(bytes[j], b')' | b']' | b'>')
            {
                j += 1;
            }
            blank_non_newlines(&text[i..j], &mut out);
            i = j;
            continue;
        }
        // Advance one UTF-8 char.
        if let Some(ch) = text[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

/// Exact parity with `maskLinkDestinations` in `bin/siso-unsourced-numbers.ts`.
#[must_use]
pub fn mask_link_destinations(text: &str) -> Cow<'_, str> {
    let mut cur: Cow<'_, str> = if memchr::memmem::find(text.as_bytes(), b"](").is_some() {
        let bytes = text.as_bytes();
        let mut step1 = String::with_capacity(text.len());
        let mut i = 0usize;

        while let Some(rel) = memchr::memmem::find(&bytes[i..], b"](") {
            let at = i + rel;
            let mut depth: i32 = 1;
            let mut j = at + 2;
            while j < bytes.len() && depth > 0 && bytes[j] != b'\n' {
                match bytes[j] {
                    b'(' => depth += 1,
                    b')' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            if depth > 0 {
                step1.push_str(&text[i..at + 2]);
                i = at + 2;
                continue;
            }
            step1.push_str(&text[i..at + 2]);
            blank_non_newlines(&text[at + 2..j - 1], &mut step1);
            i = j - 1;
        }
        step1.push_str(&text[i..]);
        Cow::Owned(step1)
    } else {
        Cow::Borrowed(text)
    };

    if memchr::memmem::find(cur.as_bytes(), b"]:").is_some() {
        cur = Cow::Owned(mask_reference_definitions(&cur));
    }
    if memchr::memmem::find(cur.as_bytes(), b"http://").is_some()
        || memchr::memmem::find(cur.as_bytes(), b"https://").is_some()
    {
        cur = Cow::Owned(mask_urls(&cur));
    }
    cur
}

/// Exact parity with `maskInline` in `packages/scan/unsourced.ts`:
/// replaces `` `[^`]*` `` and single-line `<!--.*?-->` with spaces.
fn mask_inline(line: &str) -> Cow<'_, str> {
    let has_bt = memchr::memchr(b'`', line.as_bytes()).is_some();
    let has_comment = memchr::memmem::find(line.as_bytes(), b"<!--").is_some();
    if !has_bt && !has_comment {
        return Cow::Borrowed(line);
    }

    // Pass 1: inline backtick spans `` `[^`]*` ``
    let step1: Cow<'_, str> = if has_bt {
        let bytes = line.as_bytes();
        let mut buf = String::with_capacity(line.len());
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'`'
                && let Some(rel) = memchr::memchr(b'`', &bytes[i + 1..])
            {
                let end = i + 1 + rel + 1;
                blank_non_newlines(&line[i..end], &mut buf);
                i = end;
                continue;
            }
            if let Some(ch) = line[i..].chars().next() {
                buf.push(ch);
                i += ch.len_utf8();
            } else {
                break;
            }
        }
        Cow::Owned(buf)
    } else {
        Cow::Borrowed(line)
    };

    if !has_comment {
        return step1;
    }

    // Pass 2: single-line HTML comments `<!--.*?-->`
    let b2 = step1.as_bytes();
    let mut step2 = String::with_capacity(step1.len());
    let mut p = 0usize;
    while let Some(rel) = memchr::memmem::find(&b2[p..], b"<!--") {
        let open = p + rel;
        if let Some(close_rel) = memchr::memmem::find(&b2[open + 4..], b"-->") {
            let close_end = open + 4 + close_rel + 3;
            step2.push_str(&step1[p..open]);
            blank_non_newlines(&step1[open..close_end], &mut step2);
            p = close_end;
        } else {
            break;
        }
    }
    step2.push_str(&step1[p..]);
    Cow::Owned(step2)
}

#[inline]
fn is_word(b: u8) -> bool {
    (b.is_ascii_alphabetic() || b.is_ascii_digit()) || b == b'_'
}

fn is_word_or_dot(b: u8) -> bool {
    is_word(b) || b == b'.'
}

fn skip_spaces(s: &str, mut pos: usize) -> usize {
    while let Some(ch) = s[pos..].chars().next() {
        if ch.is_whitespace() {
            pos += ch.len_utf8();
        } else {
            break;
        }
    }
    pos
}

/// Scans `\d[\d,]*(?:\.\d+)?` starting at `pos`, returning end byte offset.
fn scan_number(bytes: &[u8], pos: usize) -> Option<usize> {
    if !bytes.get(pos).is_some_and(u8::is_ascii_digit) {
        return None;
    }
    let mut p = pos + 1;
    while p < bytes.len() && (bytes[p].is_ascii_digit() || bytes[p] == b',') {
        p += 1;
    }
    if bytes.get(p) == Some(&b'.') && bytes.get(p + 1).is_some_and(u8::is_ascii_digit) {
        p += 2;
        while p < bytes.len() && bytes[p].is_ascii_digit() {
            p += 1;
        }
    }
    Some(p)
}

/// Matches `MULTIPLIER`:
/// `/(?<![\w.])\d[\d,]*(?:\.\d+)?(?:\s*[-–]\s*\d[\d,]*(?:\.\d+)?)?\s*[x×](?![\w])/giu`
fn find_multipliers(line: &str, out: &mut Vec<(String, &'static str)>) {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit()
            && (i == 0 || !is_word_or_dot(bytes[i - 1]))
            && let Some(mut p) = scan_number(bytes, i)
        {
            // Optional range `(?:\s*[-–]\s*\d[\d,]*(?:\.\d+)?)?`
            let ws_dash = skip_spaces(line, p);
            let after_dash = if line[ws_dash..].starts_with('-') {
                Some(ws_dash + 1)
            } else if line[ws_dash..].starts_with('\u{2013}') {
                Some(ws_dash + '\u{2013}'.len_utf8())
            } else {
                None
            };
            if let Some(d_end) = after_dash {
                let num2_start = skip_spaces(line, d_end);
                if let Some(num2_end) = scan_number(bytes, num2_start) {
                    p = num2_end;
                }
            }
            let ws_x = skip_spaces(line, p);
            let x_end = if bytes.get(ws_x).is_some_and(|&b| b == b'x' || b == b'X') {
                Some(ws_x + 1)
            } else if line[ws_x..].starts_with('\u{00D7}') {
                Some(ws_x + '\u{00D7}'.len_utf8())
            } else {
                None
            };
            if let Some(end) = x_end {
                let right_ok = end == bytes.len() || !is_word(bytes[end]);
                if right_ok {
                    out.push((line[i..end].trim().to_owned(), "multiplier"));
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
}

const BOUND_UNITS: &[&str] = &[
    "seconds", "second", "minutes", "minute", "hours", "hour", "secs", "sec", "mins", "min", "ns",
    "us", "ms", "s", "h",
];

fn match_unit(rest: &str) -> Option<usize> {
    // Handle `µs` (U+00B5) / `μs` (U+03BC) case-insensitively on `s`.
    if let Some(after_mu) = rest
        .strip_prefix('\u{00B5}')
        .or_else(|| rest.strip_prefix('\u{03BC}'))
        && after_mu
            .as_bytes()
            .first()
            .is_some_and(|&b| b == b's' || b == b'S')
    {
        let mu_len = rest.len() - after_mu.len();
        let end = mu_len + 1;
        if rest.as_bytes().get(end).is_none_or(|&b| !is_word(b)) {
            return Some(end);
        }
    }
    let rb = rest.as_bytes();
    for unit in BOUND_UNITS {
        let ulen = unit.len();
        if rb.len() >= ulen
            && rb[..ulen].eq_ignore_ascii_case(unit.as_bytes())
            && rb.get(ulen).is_none_or(|&b| !is_word(b))
        {
            return Some(ulen);
        }
    }
    None
}

/// Matches `BOUND`:
/// `/(?:<=?|≤|&lt;)\s*\d[\d,]*(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec|secs|seconds?|min|mins|minutes?|h|hours?)(?![\w])/giu`
fn find_bounds(line: &str, out: &mut Vec<(String, &'static str)>) {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let op_end = if bytes[i] == b'<' {
            if bytes.get(i + 1) == Some(&b'=') {
                Some(i + 2)
            } else {
                Some(i + 1)
            }
        } else if line[i..].starts_with('\u{2264}') {
            Some(i + '\u{2264}'.len_utf8())
        } else if bytes.len() >= i + 4 && bytes[i..i + 4].eq_ignore_ascii_case(b"&lt;") {
            Some(i + 4)
        } else {
            None
        };

        if let Some(after_op) = op_end {
            let num_start = skip_spaces(line, after_op);
            if let Some(num_end) = scan_number(bytes, num_start) {
                let unit_start = skip_spaces(line, num_end);
                if let Some(unit_len) = match_unit(&line[unit_start..]) {
                    let end = unit_start + unit_len;
                    out.push((line[i..end].trim().to_owned(), "bound"));
                    i = end;
                    continue;
                }
            }
        }
        if let Some(ch) = line[i..].chars().next() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }
}

/// Matches `PERCENT`: `/(?<![\w.])\d[\d,]*(?:\.\d+)?\s*%/gu`
fn find_percents(line: &str, out: &mut Vec<(String, &'static str)>) {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit()
            && (i == 0 || !is_word_or_dot(bytes[i - 1]))
            && let Some(num_end) = scan_number(bytes, i)
        {
            let ws_pct = skip_spaces(line, num_end);
            if bytes.get(ws_pct) == Some(&b'%') {
                let end = ws_pct + 1;
                out.push((line[i..end].trim().to_owned(), "percent"));
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

struct Tags {
    good: bool,
    empty: Vec<&'static str>,
}

/// Matches `GRADE`:
/// `/\[(MEASURED|PRIMARY|DERIVED|VENDOR_CLAIM|UNVERIFIED)(?::\s*([^\]]*))?\]/gu`
fn scan_tags_in_line(line: &str, tags: &mut Tags) {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while let Some(rel) = memchr::memchr(b'[', &bytes[i..]) {
        let open = i + rel;
        let Some(close_rel) = memchr::memchr(b']', &bytes[open + 1..]) else {
            break;
        };
        let close = open + 1 + close_rel;
        let inside = &line[open + 1..close];
        let (grade_part, ref_part) = match inside.split_once(':') {
            Some((g, r)) => (g, Some(r.trim())),
            None => (inside, None),
        };
        match grade_part {
            "MEASURED" | "PRIMARY" | "DERIVED" => {
                if ref_part.is_some_and(|r| !r.is_empty()) {
                    tags.good = true;
                } else {
                    let label = match grade_part {
                        "MEASURED" => "MEASURED",
                        "PRIMARY" => "PRIMARY",
                        _ => "DERIVED",
                    };
                    tags.empty.push(label);
                }
            }
            "VENDOR_CLAIM" | "UNVERIFIED" => {
                tags.good = true;
            }
            _ => {}
        }
        i = open + 1;
    }
}

fn tags_of(cur: Option<&str>, next: Option<&str>) -> Tags {
    let mut tags = Tags {
        good: false,
        empty: Vec::new(),
    };
    if let Some(l) = cur {
        scan_tags_in_line(l, &mut tags);
    }
    if let Some(l) = next {
        scan_tags_in_line(l, &mut tags);
    }
    tags
}

/// Exact parity with `bin/siso-unsourced-numbers.ts` `lintText` (link destinations masked, then
/// `packages/scan/unsourced.ts` `lintText`).
#[must_use]
pub fn lint_markdown(text: &str) -> Vec<UnsourcedHit> {
    let masked_links = mask_link_destinations(text);
    let raw_lines: Vec<&str> = masked_links
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    let mut fenced = false;
    let mut in_comment = false;
    let mut scan_lines: Vec<Cow<'_, str>> = Vec::with_capacity(raw_lines.len());

    for &raw in &raw_lines {
        let trimmed_start = raw.trim_start();
        if trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~") {
            fenced = !fenced;
            scan_lines.push(Cow::Borrowed(""));
            continue;
        }
        if fenced {
            scan_lines.push(Cow::Borrowed(""));
            continue;
        }
        if in_comment {
            if let Some(end) = raw.find("-->") {
                let mut owned = " ".repeat(end + 3);
                owned.push_str(&raw[end + 3..]);
                in_comment = false;
                let active = if let Some(open) = owned.rfind("<!--") {
                    if owned[open + 4..].contains("-->") {
                        owned.as_str()
                    } else {
                        in_comment = true;
                        &owned[..open]
                    }
                } else {
                    owned.as_str()
                };
                scan_lines.push(Cow::Owned(mask_inline(active).into_owned()));
            } else {
                scan_lines.push(Cow::Borrowed(""));
            }
            continue;
        }
        let active = if let Some(open) = raw.rfind("<!--") {
            if raw[open + 4..].contains("-->") {
                raw
            } else {
                in_comment = true;
                &raw[..open]
            }
        } else {
            raw
        };
        scan_lines.push(mask_inline(active));
    }

    let mut out = Vec::new();
    for (idx, line) in scan_lines.iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let mut claims: Vec<(String, &'static str)> = Vec::new();
        find_multipliers(line, &mut claims);
        find_bounds(line, &mut claims);
        find_percents(line, &mut claims);
        if claims.is_empty() {
            continue;
        }
        let cur_masked = mask_inline(raw_lines[idx]);
        let next_masked = if idx + 1 < scan_lines.len() {
            Some(mask_inline(raw_lines[idx + 1]))
        } else {
            None
        };
        let tags = tags_of(Some(&cur_masked), next_masked.as_deref());
        if !tags.good {
            for (claim, kind) in claims {
                if let Some(&empty_grade) = tags.empty.first() {
                    out.push(UnsourcedHit {
                        line: idx + 1,
                        claim: claim.clone(),
                        kind: "empty-grade",
                        message: format!(
                            "\"{claim}\" has [{empty_grade}] with no receipt after the colon"
                        ),
                    });
                } else {
                    out.push(UnsourcedHit {
                        line: idx + 1,
                        claim: claim.clone(),
                        kind,
                        message: format!(
                            "\"{claim}\" has no [MEASURED: <receipt>] / [PRIMARY: <locator>] / [DERIVED: <formula>] / [VENDOR_CLAIM] / [UNVERIFIED] tag on this line or the next"
                        ),
                    });
                }
            }
        }
    }

    out
}

/// Scans one Markdown file for the `unsourced-numbers` gate.
pub fn scan_file(rel_path: &str, bytes: &[u8], out: &mut Vec<Finding>) {
    let text = String::from_utf8_lossy(bytes);
    for hit in lint_markdown(&text) {
        out.push(Finding::new(
            rel_path,
            hit.line,
            format!("docs/unsourced-number/{}", hit.kind),
            hit.message,
        ));
    }
}
