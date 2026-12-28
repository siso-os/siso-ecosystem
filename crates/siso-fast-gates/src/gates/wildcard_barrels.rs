//! Lexes JS/TS/JSX/TSX tokens (skipping comments, string literals, template literals, and regex
//! literals) to find every anonymous wildcard re-export (`export [type] * from "<specifier>"`),
//! ignoring namespace re-exports (`export * as ns from "..."`) and named exports.

use std::collections::HashMap;

use memchr::memmem;

use crate::gates::{Finding, GateId, GateReport};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WildcardHit {
    pub specifier: String,
    pub is_type_only: bool,
    pub line: usize,
}

pub(crate) fn has_js_ts_ext(path: &str) -> bool {
    let Some((_prefix, ext)) = path.rsplit_once('.') else {
        return false;
    };
    let bytes = ext.as_bytes();
    match bytes.len() {
        2 => {
            let a = bytes[0].to_ascii_lowercase();
            let b = bytes[1].to_ascii_lowercase();
            (a == b't' || a == b'j') && b == b's'
        }
        3 => {
            let a = bytes[0].to_ascii_lowercase();
            let b = bytes[1].to_ascii_lowercase();
            let c = bytes[2].to_ascii_lowercase();
            // tsx, jsx, mts, cts, mjs, cjs
            ((a == b't' || a == b'j') && b == b's' && c == b'x')
                || ((a == b'm' || a == b'c') && (b == b't' || b == b'j') && c == b's')
        }
        4 => {
            let a = bytes[0].to_ascii_lowercase();
            let b = bytes[1].to_ascii_lowercase();
            let c = bytes[2].to_ascii_lowercase();
            let d = bytes[3].to_ascii_lowercase();
            (a == b'm' || a == b'c') && (b == b't' || b == b'j') && c == b's' && d == b'x'
        }
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok<'a> {
    Ident(&'a [u8]),
    StringLit(String),
    Star,
    Dot,
    Other(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrevKind {
    RegexAllowed,
    RegexDisallowed,
    Dot,
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ident_continue(b: u8) -> bool {
    (b.is_ascii_alphabetic() || b.is_ascii_digit()) || b == b'_' || b == b'$' || b >= 0x80
}

fn keyword_allows_regex(ident: &[u8]) -> bool {
    matches!(
        ident,
        b"return"
            | b"typeof"
            | b"case"
            | b"in"
            | b"of"
            | b"instanceof"
            | b"void"
            | b"delete"
            | b"throw"
            | b"yield"
            | b"await"
            | b"else"
            | b"do"
            | b"new"
            | b"export"
            | b"default"
    )
}

fn punct_allows_regex(b: u8, is_jsx: bool) -> bool {
    if b == b'<' && is_jsx {
        return false;
    }
    matches!(
        b,
        b'(' | b','
            | b'='
            | b':'
            | b'['
            | b'!'
            | b'&'
            | b'|'
            | b'?'
            | b'{'
            | b'}'
            | b';'
            | b'+'
            | b'-'
            | b'*'
            | b'%'
            | b'<'
            | b'>'
            | b'~'
            | b'^'
    )
}

struct Lexer<'a> {
    bytes: &'a [u8],
    pos: usize,
    line: usize,
    is_jsx: bool,
    prev: PrevKind,
    /// Brace depth stack inside template literal `${...}` expressions.
    template_brace_stack: Vec<usize>,
}

impl<'a> Lexer<'a> {
    fn new(bytes: &'a [u8], is_jsx: bool) -> Self {
        let mut pos = 0;
        // Skip UTF-8 BOM if present.
        if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            pos = 3;
        }
        // Skip hashbang `#!...` on line 1.
        if bytes.get(pos..pos + 2) == Some(b"#!") {
            pos += 2;
            while pos < bytes.len() && bytes[pos] != b'\n' {
                pos += 1;
            }
        }
        Self {
            bytes,
            pos,
            line: 1,
            is_jsx,
            prev: PrevKind::RegexAllowed,
            template_brace_stack: Vec::new(),
        }
    }

    fn skip_template_tail(&mut self) {
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            match b {
                b'\n' => self.line += 1,
                b'\\' => {
                    if self.pos < self.bytes.len() {
                        if self.bytes[self.pos] == b'\n' {
                            self.line += 1;
                        }
                        self.pos += 1;
                    }
                }
                b'`' => {
                    self.prev = PrevKind::RegexDisallowed;
                    return;
                }
                b'$' if self.bytes.get(self.pos) == Some(&b'{') => {
                    self.pos += 1;
                    self.template_brace_stack.push(0);
                    self.prev = PrevKind::RegexAllowed;
                    return;
                }
                _ => {}
            }
        }
    }

    fn lex_string(&mut self, quote: u8) -> String {
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b == quote {
                break;
            }
            if b == b'\n' {
                self.line += 1;
                break;
            }
            if b == b'\\' && self.pos < self.bytes.len() {
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'\\' => out.push('\\'),
                    b'\'' => out.push('\''),
                    b'"' => out.push('"'),
                    b'\n' => self.line += 1,
                    b'\r' => {
                        if self.bytes.get(self.pos) == Some(&b'\n') {
                            self.pos += 1;
                        }
                        self.line += 1;
                    }
                    b'x' => {
                        if let Some(hex) = self
                            .bytes
                            .get(self.pos..self.pos + 2)
                            .and_then(|s| std::str::from_utf8(s).ok())
                            .and_then(|s| u32::from_str_radix(s, 16).ok())
                            .and_then(char::from_u32)
                        {
                            out.push(hex);
                            self.pos += 2;
                        } else {
                            out.push('x');
                        }
                    }
                    b'u' => {
                        if self.bytes.get(self.pos) == Some(&b'{') {
                            let start = self.pos + 1;
                            if let Some(end_rel) = memchr::memchr(b'}', &self.bytes[start..]) {
                                let hex_slice = &self.bytes[start..start + end_rel];
                                if let Some(ch) = std::str::from_utf8(hex_slice)
                                    .ok()
                                    .and_then(|s| u32::from_str_radix(s, 16).ok())
                                    .and_then(char::from_u32)
                                {
                                    out.push(ch);
                                    self.pos = start + end_rel + 1;
                                    continue;
                                }
                            }
                            out.push('u');
                        } else if let Some(ch) = self
                            .bytes
                            .get(self.pos..self.pos + 4)
                            .and_then(|s| std::str::from_utf8(s).ok())
                            .and_then(|s| u32::from_str_radix(s, 16).ok())
                            .and_then(char::from_u32)
                        {
                            out.push(ch);
                            self.pos += 4;
                        } else {
                            out.push('u');
                        }
                    }
                    other => {
                        out.push(other as char);
                    }
                }
            } else if b < 0x80 {
                out.push(b as char);
            } else {
                // Multi-byte UTF-8 sequence starting at `self.pos - 1`.
                let start = self.pos - 1;
                let rest = &self.bytes[start..];
                match std::str::from_utf8(rest) {
                    Ok(s) => {
                        if let Some(ch) = s.chars().next() {
                            out.push(ch);
                            self.pos = start + ch.len_utf8();
                        }
                    }
                    Err(e) => {
                        let valid = e.valid_up_to();
                        if valid > 0
                            && let Ok(s) = std::str::from_utf8(&rest[..valid])
                            && let Some(ch) = s.chars().next()
                        {
                            out.push(ch);
                            self.pos = start + ch.len_utf8();
                            continue;
                        }
                        out.push('\u{FFFD}');
                    }
                }
            }
        }
        out
    }

    fn next_token(&mut self) -> Option<(Tok<'a>, usize, PrevKind)> {
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            // Whitespace
            if matches!(b, b' ' | b'\t' | b'\r' | 0x0B | 0x0C) {
                self.pos += 1;
                continue;
            }
            if b == b'\n' {
                self.line += 1;
                self.pos += 1;
                continue;
            }
            // Comments or Regex or `/`
            if b == b'/' {
                let next = self.bytes.get(self.pos + 1).copied();
                if next == Some(b'/') {
                    self.pos += 2;
                    if let Some(nl) = memchr::memchr(b'\n', &self.bytes[self.pos..]) {
                        self.pos += nl + 1;
                        self.line += 1;
                    } else {
                        self.pos = self.bytes.len();
                    }
                    continue;
                }
                if next == Some(b'*') {
                    self.pos += 2;
                    let start = self.pos;
                    if let Some(end_rel) = memmem::find(&self.bytes[start..], b"*/") {
                        self.line +=
                            memchr::memchr_iter(b'\n', &self.bytes[start..start + end_rel]).count();
                        self.pos = start + end_rel + 2;
                    } else {
                        self.line += memchr::memchr_iter(b'\n', &self.bytes[start..]).count();
                        self.pos = self.bytes.len();
                    }
                    continue;
                }
                if self.prev == PrevKind::RegexAllowed {
                    // Scan regex literal until unescaped `/` outside `[...]` or newline.
                    let line = self.line;
                    let prev_before = self.prev;
                    self.pos += 1;
                    let mut in_class = false;
                    while self.pos < self.bytes.len() {
                        let rb = self.bytes[self.pos];
                        if rb == b'\n' || rb == b'\r' {
                            break;
                        }
                        self.pos += 1;
                        if rb == b'\\' {
                            if self.pos < self.bytes.len() && self.bytes[self.pos] != b'\n' {
                                self.pos += 1;
                            }
                            continue;
                        }
                        if rb == b'[' {
                            in_class = true;
                        } else if rb == b']' {
                            in_class = false;
                        } else if rb == b'/' && !in_class {
                            // Consume regex flags.
                            while self.pos < self.bytes.len()
                                && self.bytes[self.pos].is_ascii_alphabetic()
                            {
                                self.pos += 1;
                            }
                            break;
                        }
                    }
                    self.prev = PrevKind::RegexDisallowed;
                    return Some((Tok::Other(b'/'), line, prev_before));
                }
                let line = self.line;
                let prev_before = self.prev;
                self.pos += 1;
                self.prev = PrevKind::RegexAllowed;
                return Some((Tok::Other(b'/'), line, prev_before));
            }
            // String literals
            if b == b'\'' || b == b'"' {
                let line = self.line;
                let prev_before = self.prev;
                self.pos += 1;
                let s = self.lex_string(b);
                self.prev = PrevKind::RegexDisallowed;
                return Some((Tok::StringLit(s), line, prev_before));
            }
            // Template literals
            if b == b'`' {
                let line = self.line;
                let prev_before = self.prev;
                self.pos += 1;
                self.skip_template_tail();
                return Some((Tok::Other(b'`'), line, prev_before));
            }
            // Template `${ ... }` brace tracking
            if b == b'{' {
                let line = self.line;
                let prev_before = self.prev;
                if let Some(depth) = self.template_brace_stack.last_mut() {
                    *depth += 1;
                }
                self.pos += 1;
                self.prev = PrevKind::RegexAllowed;
                return Some((Tok::Other(b'{'), line, prev_before));
            }
            if b == b'}' {
                let line = self.line;
                let prev_before = self.prev;
                self.pos += 1;
                if let Some(depth) = self.template_brace_stack.last_mut() {
                    if *depth == 0 {
                        self.template_brace_stack.pop();
                        self.skip_template_tail();
                        return Some((Tok::Other(b'}'), line, prev_before));
                    }
                    *depth -= 1;
                }
                self.prev = PrevKind::RegexAllowed;
                return Some((Tok::Other(b'}'), line, prev_before));
            }
            // Identifiers / keywords
            if is_ident_start(b) {
                let line = self.line;
                let prev_before = self.prev;
                let start = self.pos;
                self.pos += 1;
                while self.pos < self.bytes.len() && is_ident_continue(self.bytes[self.pos]) {
                    self.pos += 1;
                }
                let slice = &self.bytes[start..self.pos];
                self.prev = if keyword_allows_regex(slice) {
                    PrevKind::RegexAllowed
                } else {
                    PrevKind::RegexDisallowed
                };
                return Some((Tok::Ident(slice), line, prev_before));
            }
            // Numbers
            if b.is_ascii_digit() {
                let line = self.line;
                let prev_before = self.prev;
                self.pos += 1;
                while self.pos < self.bytes.len()
                    && ((self.bytes[self.pos].is_ascii_alphabetic()
                        || self.bytes[self.pos].is_ascii_digit())
                        || matches!(self.bytes[self.pos], b'_' | b'.'))
                {
                    self.pos += 1;
                }
                self.prev = PrevKind::RegexDisallowed;
                return Some((Tok::Other(b'0'), line, prev_before));
            }
            // Punctuators
            let line = self.line;
            let prev_before = self.prev;
            self.pos += 1;
            if b == b'*' {
                self.prev = PrevKind::RegexAllowed;
                return Some((Tok::Star, line, prev_before));
            }
            if b == b'.' {
                self.prev = PrevKind::Dot;
                return Some((Tok::Dot, line, prev_before));
            }
            self.prev = if punct_allows_regex(b, self.is_jsx) {
                PrevKind::RegexAllowed
            } else {
                PrevKind::RegexDisallowed
            };
            return Some((Tok::Other(b), line, prev_before));
        }
        None
    }
}

/// Exact parity with `wildcard-barrel-gate.ts` fast candidate filter:
/// `text.includes('*') && /export\s*(?:type\s*)?[/*]/.test(text)`
/// A comment can separate any tokens, so `/` right after `export` or `export type` enters the lexer.
fn has_wildcard_candidate(bytes: &[u8]) -> bool {
    if memchr::memchr(b'*', bytes).is_none() {
        return false;
    }
    let finder = memmem::Finder::new(b"export");
    let mut start = 0usize;
    while let Some(rel) = finder.find(&bytes[start..]) {
        let mut p = start + rel + 6;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.get(p..p + 4) == Some(b"type") {
            let mut q = p + 4;
            while q < bytes.len() && bytes[q].is_ascii_whitespace() {
                q += 1;
            }
            if matches!(bytes.get(q), Some(b'*' | b'/')) {
                return true;
            }
        }
        if matches!(bytes.get(p), Some(b'*' | b'/')) {
            return true;
        }
        start = start + rel + 6;
    }
    false
}

/// Scans one JS/TS file's bytes for anonymous wildcard re-exports (`export [type] * from '...'`).
/// Uses a fast SIMD `memchr`/`memmem` prefilter so files without `export [type] [/*]` are skipped
/// without lexing.
#[must_use]
pub fn scan_file(rel_path: &str, bytes: &[u8]) -> Vec<WildcardHit> {
    if !has_wildcard_candidate(bytes) {
        return Vec::new();
    }

    let is_jsx = rel_path.ends_with('x') || rel_path.ends_with('X');
    let mut lexer = Lexer::new(bytes, is_jsx);
    let mut hits = Vec::new();

    // Small state machine over the tokens (zero token Vec allocation!).
    // State 0: looking for `export` (not preceded by `.`)
    // State 1: saw `export` at `export_line`
    // State 2: saw `export [type] *` at `export_line`, `is_type_only`
    // State 3: saw `export [type] * from` at `export_line`, `is_type_only`
    let mut state: u8 = 0;
    let mut export_line: usize = 0;
    let mut is_type_only = false;

    while let Some((tok, line, prev_kind)) = lexer.next_token() {
        match state {
            0 => {
                if prev_kind != PrevKind::Dot && matches!(tok, Tok::Ident(b"export")) {
                    state = 1;
                    export_line = line;
                    is_type_only = false;
                }
            }
            1 => match tok {
                Tok::Ident(b"type") if !is_type_only => {
                    is_type_only = true;
                }
                Tok::Star => {
                    state = 2;
                }
                Tok::Ident(b"export") if prev_kind != PrevKind::Dot => {
                    export_line = line;
                    is_type_only = false;
                }
                _ => {
                    state = 0;
                }
            },
            2 => match tok {
                Tok::Ident(b"from") => {
                    state = 3;
                }
                Tok::Ident(b"export") if prev_kind != PrevKind::Dot => {
                    state = 1;
                    export_line = line;
                    is_type_only = false;
                }
                _ => {
                    // Includes `export * as ns from ...` which is NOT an anonymous re-export!
                    state = 0;
                }
            },
            3 => match tok {
                Tok::StringLit(specifier) => {
                    hits.push(WildcardHit {
                        specifier,
                        is_type_only,
                        line: export_line,
                    });
                    state = 0;
                }
                Tok::Ident(b"export") if prev_kind != PrevKind::Dot => {
                    state = 1;
                    export_line = line;
                    is_type_only = false;
                }
                _ => {
                    state = 0;
                }
            },
            _ => state = 0,
        }
    }

    hits
}

/// Baseline key format
/// `JSON.stringify([file, specifier, isTypeOnly])`.
#[must_use]
pub fn baseline_key(file: &str, specifier: &str, is_type_only: bool) -> String {
    serde_json::to_string(&(file, specifier, is_type_only))
        .unwrap_or_else(|_| format!("[\"{file}\",\"{specifier}\",{is_type_only}]"))
}

/// Evaluates aggregated wildcard hits against `wildcard-barrel-baseline.json`.
#[must_use]
pub fn evaluate(
    scanned_files: usize,
    all_hits: Vec<(String, WildcardHit)>,
    allowed: &HashMap<String, usize>,
) -> (GateReport, HashMap<String, usize>) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut lines_by_key: HashMap<String, Vec<(String, usize)>> = HashMap::new();

    for (file, hit) in all_hits {
        let key = baseline_key(&file, &hit.specifier, hit.is_type_only);
        *counts.entry(key.clone()).or_insert(0) += 1;
        lines_by_key.entry(key).or_default().push((file, hit.line));
    }

    let mut findings = Vec::new();
    let mut sorted_keys: Vec<&String> = counts.keys().collect();
    sorted_keys.sort();

    for key in sorted_keys {
        let count = counts[key];
        let limit = allowed.get(key).copied().unwrap_or(0);
        if count > limit {
            let mut locs = lines_by_key.remove(key).unwrap_or_default();
            locs.sort();
            let (file, line) = locs
                .get(limit)
                .or_else(|| locs.first())
                .cloned()
                .unwrap_or_else(|| (key.clone(), 1));
            findings.push(Finding::new(
                file,
                line,
                "wildcard-barrels/anonymous-reexport",
                format!("{key} increased from {limit} to {count}. Use named exports."),
            ));
        }
    }

    let report = GateReport::from_findings(
        GateId::WildcardBarrels,
        scanned_files,
        format!(
            "{scanned_files} JS/TS file(s) scanned, {} active wildcard edge(s) (baseline {})",
            counts.len(),
            allowed.len()
        ),
        findings,
    );
    (report, counts)
}
