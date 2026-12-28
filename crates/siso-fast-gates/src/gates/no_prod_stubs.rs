//! Detect unfinished implementations in production JS and TS.
use memchr::memmem;

use crate::gates::Finding;

pub fn should_scan_path(rel_path: &str) -> bool {
    if !super::wildcard_barrels::has_js_ts_ext(rel_path) {
        return false;
    }
    if rel_path.contains(".test.")
        || rel_path.contains(".mutant.")
        || rel_path.contains(".mutants.")
        || rel_path.contains("test-util")
        || rel_path.contains(".cases.")
    {
        return false;
    }
    // /(?:^|\/)(?:fixtures|__fixtures__|\.out)\//
    if let Some((dir_part, _file)) = rel_path.rsplit_once('/') {
        for seg in dir_part.split('/') {
            if matches!(
                seg,
                "test" | "tests" | "__tests__" | "fixtures" | "__fixtures__" | ".out"
            ) {
                return false;
            }
        }
    }
    true
}

fn is_word(b: u8) -> bool {
    (b.is_ascii_alphabetic() || b.is_ascii_digit()) || b == b'_'
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | 0x0B | 0x0C)
}

fn eq_ignore_ascii_case(hay: &[u8], needle: &[u8]) -> bool {
    hay.len() >= needle.len() && hay[..needle.len()].eq_ignore_ascii_case(needle)
}

/// Exact match for:
/// `/throw\s+new\s+\w*Error\s*\(\s*['"`]\s*(?:not\s+implemented|unimplemented|todo\b|stub\b)/i`
fn matches_stub_throw(line: &[u8]) -> bool {
    if line.len() < 20 {
        return false;
    }
    let mut i = 0;
    while i + 5 <= line.len() {
        // Find next 't' or 'T'
        let b = line[i];
        if (b == b't' || b == b'T') && eq_ignore_ascii_case(&line[i..], b"throw") {
            let mut p = i + 5;
            // \s+
            let ws1 = p;
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            if p == ws1 {
                i += 1;
                continue;
            }
            // new
            if !eq_ignore_ascii_case(&line[p..], b"new") {
                i += 1;
                continue;
            }
            p += 3;
            // \s+
            let ws2 = p;
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            if p == ws2 {
                i += 1;
                continue;
            }
            // \w*Error (greedy word scan then check suffix `Error` case-insensitively)
            let word_start = p;
            while p < line.len() && is_word(line[p]) {
                p += 1;
            }
            let word = &line[word_start..p];
            if word.len() < 5 || !word[word.len() - 5..].eq_ignore_ascii_case(b"error") {
                i += 1;
                continue;
            }
            // \s*\(\s*
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            if line.get(p) != Some(&b'(') {
                i += 1;
                continue;
            }
            p += 1;
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            // ['"`]
            if !matches!(line.get(p), Some(b'\'' | b'"' | b'`')) {
                i += 1;
                continue;
            }
            p += 1;
            // \s*
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            // (?:not\s+implemented|unimplemented|todo\b|stub\b)
            let rest = &line[p..];
            if eq_ignore_ascii_case(rest, b"unimplemented") {
                return true;
            }
            if eq_ignore_ascii_case(rest, b"todo") && rest.get(4).is_none_or(|&c| !is_word(c)) {
                return true;
            }
            if eq_ignore_ascii_case(rest, b"stub") && rest.get(4).is_none_or(|&c| !is_word(c)) {
                return true;
            }
            if eq_ignore_ascii_case(rest, b"not") {
                let mut q = 3;
                while q < rest.len() && is_ws(rest[q]) {
                    q += 1;
                }
                if q > 3 && eq_ignore_ascii_case(&rest[q..], b"implemented") {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

/// Exact match for: `/\bnotImplemented\s*\(|\bNotImplementedError\b/`
fn matches_not_implemented_call(line: &[u8]) -> bool {
    let mut start = 0;
    while let Some(rel) = memmem::find(&line[start..], b"notImplemented") {
        let idx = start + rel;
        let left_ok = idx == 0 || !is_word(line[idx - 1]);
        if left_ok {
            let mut p = idx + b"notImplemented".len();
            while p < line.len() && is_ws(line[p]) {
                p += 1;
            }
            if line.get(p) == Some(&b'(') {
                return true;
            }
        }
        start = idx + 1;
    }

    let mut start2 = 0;
    while let Some(rel) = memmem::find(&line[start2..], b"NotImplementedError") {
        let idx = start2 + rel;
        let left_ok = idx == 0 || !is_word(line[idx - 1]);
        let end = idx + b"NotImplementedError".len();
        let right_ok = end == line.len() || !is_word(line[end]);
        if left_ok && right_ok {
            return true;
        }
        start2 = idx + 1;
    }

    false
}

/// Exact match for: `/@stub\b|\bSTUB:|\bFIXME\b/`
fn matches_stub_tag(line: &[u8]) -> bool {
    let mut s = 0;
    while let Some(rel) = memmem::find(&line[s..], b"@stub") {
        let idx = s + rel;
        let end = idx + 5;
        if end == line.len() || !is_word(line[end]) {
            return true;
        }
        s = idx + 1;
    }

    let mut s2 = 0;
    while let Some(rel) = memmem::find(&line[s2..], b"STUB:") {
        let idx = s2 + rel;
        if idx == 0 || !is_word(line[idx - 1]) {
            return true;
        }
        s2 = idx + 1;
    }

    let mut s3 = 0;
    while let Some(rel) = memmem::find(&line[s3..], b"FIXME") {
        let idx = s3 + rel;
        let end = idx + 5;
        let left_ok = idx == 0 || !is_word(line[idx - 1]);
        let right_ok = end == line.len() || !is_word(line[end]);
        if left_ok && right_ok {
            return true;
        }
        s3 = idx + 1;
    }

    false
}

/// Scans one production JS/TS file's bytes, pushing findings to `out`.
pub fn scan_file(rel_path: &str, bytes: &[u8], out: &mut Vec<Finding>) {
    // Fast whole-file prefilter: none of the three rules can match without at least one of these
    // anchor bytes/substrings (`Error`/`error`, `Implemented`, `@stub`, `STUB:`, `FIXME`).
    let might_have_stub = memmem::find(bytes, b"Error").is_some()
        || memmem::find(bytes, b"error").is_some()
        || memmem::find(bytes, b"ERROR").is_some()
        || memmem::find(bytes, b"Implemented").is_some()
        || memmem::find(bytes, b"@stub").is_some()
        || memmem::find(bytes, b"STUB:").is_some()
        || memmem::find(bytes, b"FIXME").is_some();

    if !might_have_stub {
        return;
    }

    let mut line_no = 1usize;
    let mut start = 0usize;
    while start <= bytes.len() {
        let end = match memchr::memchr(b'\n', &bytes[start..]) {
            Some(rel) => start + rel,
            None => bytes.len(),
        };
        let line = &bytes[start..end];

        if matches_stub_throw(line) {
            out.push(Finding::new(
                rel_path,
                line_no,
                "stub-throw",
                "unfinished production code",
            ));
        }
        if matches_not_implemented_call(line) {
            out.push(Finding::new(
                rel_path,
                line_no,
                "not-implemented-call",
                "unfinished production code",
            ));
        }
        if matches_stub_tag(line) {
            out.push(Finding::new(
                rel_path,
                line_no,
                "stub-tag",
                "unfinished production code",
            ));
        }

        if end == bytes.len() {
            break;
        }
        start = end + 1;
        line_no += 1;
    }
}
