//! Zero-copy TS/JS import-window lexer that reads only the text around `import`,
//! `export`, `require` and `new URL`, and never a string, a comment, a template or a regular expression as an import.

use std::borrow::Cow;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenType {
    Id,
    Str,
    Tmpl,
    Punct,
    Num,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token<'a> {
    pub kind: TokenType,
    pub value: Cow<'a, str>,
    pub line: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    Static,
    Type,
    Reexport,
    ReexportType,
    Dynamic,
    Url,
}

impl RefKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RefKind::Static => "static",
            RefKind::Type => "type",
            RefKind::Reexport => "reexport",
            RefKind::ReexportType => "reexport-type",
            RefKind::Dynamic => "dynamic",
            RefKind::Url => "url",
        }
    }

    pub fn is_runtime(self) -> bool {
        !matches!(self, RefKind::Type | RefKind::ReexportType)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportRef {
    pub spec: String,
    pub kind: RefKind,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequireRef {
    pub spec: String,
    pub line: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanResult {
    pub refs: Vec<ImportRef>,
    pub opaque_dynamic: Vec<usize>,
    pub requires: Vec<RequireRef>,
}

const ASCII_PUNCT: [&str; 128] = [
    "\x00", "\x01", "\x02", "\x03", "\x04", "\x05", "\x06", "\x07", "\x08", "\t", "\n", "\x0b", "\x0c", "\r", "\x0e",
    "\x0f", "\x10", "\x11", "\x12", "\x13", "\x14", "\x15", "\x16", "\x17", "\x18", "\x19", "\x1a", "\x1b", "\x1c",
    "\x1d", "\x1e", "\x1f", " ", "!", "\"", "#", "$", "%", "&", "'", "(", ")", "*", "+", ",", "-", ".", "/", "0", "1",
    "2", "3", "4", "5", "6", "7", "8", "9", ":", ";", "<", "=", ">", "?", "@", "A", "B", "C", "D", "E", "F", "G", "H",
    "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "[", "\\", "]", "^", "_",
    "`", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v",
    "w", "x", "y", "z", "{", "|", "}", "~", "\x7f",
];

#[inline]
fn is_digit(b: u8) -> bool {
    b.is_ascii_digit()
}

#[inline]
fn is_id_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b == b'#' || b >= 128
}

#[inline]
fn is_id_rest(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 128
}

#[inline]
fn is_num_rest(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'.'
}

#[inline]
fn is_ascii_space_non_nl(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | 0x0B | 0x0C)
}

#[inline]
fn is_js_non_ascii_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

#[inline]
fn is_regex_after_punct_byte(b: u8) -> bool {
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

#[inline]
fn is_regex_after_punct_str(s: &str) -> bool {
    s.len() == 1 && s.as_bytes().first().is_some_and(|&b| is_regex_after_punct_byte(b))
}

#[inline]
fn is_regex_after_word(word: &[u8]) -> bool {
    matches!(
        word,
        b"return"
            | b"typeof"
            | b"case"
            | b"do"
            | b"else"
            | b"in"
            | b"of"
            | b"new"
            | b"delete"
            | b"void"
            | b"throw"
            | b"yield"
            | b"await"
            | b"instanceof"
    )
}

#[inline]
pub fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    let n = needle.len();
    if n == 0 {
        return true;
    }
    if hay.len() < n {
        return false;
    }
    let first = needle.first().copied().unwrap_or(0);
    let last_start = hay.len() - n;
    let mut i = 0usize;
    while i <= last_start {
        let Some(rest) = hay.get(i..=last_start) else {
            break;
        };
        let Some(offset) = rest.iter().position(|&b| b == first) else {
            return false;
        };
        let pos = i + offset;
        if hay.get(pos..pos + n) == Some(needle) {
            return true;
        }
        i = pos + 1;
    }
    false
}

#[inline]
fn utf8_char_at(s: &str, i: usize) -> Option<char> {
    s.get(i..)?.chars().next()
}

#[inline]
fn next_char_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

struct LexerState<'a> {
    src: &'a str,
    bytes: &'a [u8],
    i: usize,
    line: usize,
    braces: Vec<bool>,
}

impl<'a> LexerState<'a> {
    fn new(src: &'a str) -> Self {
        Self { src, bytes: src.as_bytes(), i: 0, line: 1, braces: Vec::with_capacity(16) }
    }

    #[inline]
    fn skip_shebang(&mut self) {
        if self.bytes.starts_with(b"#!") {
            self.skip_line();
        }
    }

    #[inline]
    fn skip_line(&mut self) {
        let tail = self.bytes.get(self.i..).unwrap_or(&[]);
        if let Some(off) = tail.iter().position(|&b| b == b'\n') {
            self.i += off;
        } else {
            self.i = self.bytes.len();
        }
    }

    #[inline]
    fn skip_block(&mut self) {
        let start = self.i;
        let search_from = start.saturating_add(2).min(self.bytes.len());
        let mut stop = self.bytes.len();
        let mut p = search_from;
        while p + 1 < self.bytes.len() {
            if self.bytes.get(p) == Some(&b'*') && self.bytes.get(p + 1) == Some(&b'/') {
                stop = p + 2;
                break;
            }
            p += 1;
        }
        if let Some(span) = self.bytes.get(start..stop) {
            for &b in span {
                if b == b'\n' {
                    self.line += 1;
                }
            }
        }
        self.i = stop;
    }

    #[inline]
    fn skip_non_ascii_spaces(&mut self) -> bool {
        let start = self.i;
        while let Some(ch) = utf8_char_at(self.src, self.i) {
            if is_js_non_ascii_space(ch) {
                self.i += ch.len_utf8();
            } else {
                break;
            }
        }
        self.i > start
    }

    #[inline]
    fn skip_regex(&mut self) -> bool {
        let len = self.bytes.len();
        let mut in_class = false;
        let mut i = self.i.saturating_add(1);
        while i < len {
            let Some(&b) = self.bytes.get(i) else {
                break;
            };
            if b == b'\n' {
                break;
            }
            if b == b'\\' {
                let next = i.saturating_add(1);
                let step = utf8_char_at(self.src, next).map_or(1, char::len_utf8);
                i = next.saturating_add(step).min(len);
                continue;
            }
            if b == b'[' {
                in_class = true;
            } else if b == b']' {
                in_class = false;
            } else if b == b'/' && !in_class {
                i += 1;
                break;
            }
            i += 1;
        }
        while let Some(&b) = self.bytes.get(i) {
            if is_id_rest(b) {
                i += 1;
            } else {
                break;
            }
        }
        self.i = next_char_boundary(self.src, i);
        true
    }

    #[inline]
    fn skip_quoted(&mut self, q: u8) {
        let len = self.bytes.len();
        let mut i = self.i.saturating_add(1);
        while i < len {
            let Some(&b) = self.bytes.get(i) else {
                break;
            };
            if b == q {
                i += 1;
                break;
            }
            if b == b'\\' {
                let next = i.saturating_add(1);
                let step = utf8_char_at(self.src, next).map_or(1, char::len_utf8);
                i = next.saturating_add(step).min(len);
                continue;
            }
            if b == b'\n' {
                self.line += 1;
                break;
            }
            i += 1;
        }
        self.i = next_char_boundary(self.src, i);
    }

    fn read_quoted(&mut self, q: u8) -> Token<'a> {
        let len = self.bytes.len();
        let start_line = self.line;
        let mut i = self.i.saturating_add(1);
        let mut seg_start = i;
        let mut owned: Option<String> = None;
        while i < len {
            let Some(&b) = self.bytes.get(i) else {
                break;
            };
            if b == q {
                let seg = self.src.get(seg_start..i).unwrap_or("");
                let value = match owned {
                    None => Cow::Borrowed(seg),
                    Some(mut s) => {
                        s.push_str(seg);
                        Cow::Owned(s)
                    }
                };
                self.i = i + 1;
                return Token { kind: TokenType::Str, value, line: start_line };
            }
            if b == b'\\' {
                let buf = owned.get_or_insert_with(String::new);
                buf.push_str(self.src.get(seg_start..i).unwrap_or(""));
                let next = i.saturating_add(1);
                if let Some(ch) = utf8_char_at(self.src, next) {
                    buf.push(ch);
                    i = next.saturating_add(ch.len_utf8());
                } else {
                    i = len;
                }
                seg_start = i;
                continue;
            }
            if b == b'\n' {
                let seg = self.src.get(seg_start..i).unwrap_or("");
                let value = match owned {
                    None => Cow::Borrowed(seg),
                    Some(mut s) => {
                        s.push_str(seg);
                        Cow::Owned(s)
                    }
                };
                self.line += 1;
                self.i = i;
                return Token { kind: TokenType::Str, value, line: start_line };
            }
            i += 1;
        }
        let seg = self.src.get(seg_start..len).unwrap_or("");
        let value = match owned {
            None => Cow::Borrowed(seg),
            Some(mut s) => {
                s.push_str(seg);
                Cow::Owned(s)
            }
        };
        self.i = len;
        Token { kind: TokenType::Str, value, line: start_line }
    }

    #[inline]
    fn skip_template(&mut self) -> bool {
        let len = self.bytes.len();
        let mut i = self.i;
        while i < len {
            let Some(&b) = self.bytes.get(i) else {
                break;
            };
            if b == b'`' {
                self.i = i + 1;
                return false;
            }
            if b == b'\\' {
                let next = i.saturating_add(1);
                let step = utf8_char_at(self.src, next).map_or(1, char::len_utf8);
                i = next.saturating_add(step).min(len);
                continue;
            }
            if b == b'$' && self.bytes.get(i + 1) == Some(&b'{') {
                self.i = i + 2;
                self.braces.push(true);
                return true;
            }
            if b == b'\n' {
                self.line += 1;
            }
            i += 1;
        }
        self.i = len;
        false
    }

    fn read_template(&mut self) -> Token<'a> {
        let len = self.bytes.len();
        let start_line = self.line;
        let mut i = self.i;
        let mut seg_start = i;
        let mut owned: Option<String> = None;
        while i < len {
            let Some(&b) = self.bytes.get(i) else {
                break;
            };
            if b == b'`' {
                let seg = self.src.get(seg_start..i).unwrap_or("");
                let value = match owned {
                    None => Cow::Borrowed(seg),
                    Some(mut s) => {
                        s.push_str(seg);
                        Cow::Owned(s)
                    }
                };
                self.i = i + 1;
                return Token { kind: TokenType::Str, value, line: start_line };
            }
            if b == b'\\' {
                let buf = owned.get_or_insert_with(String::new);
                buf.push_str(self.src.get(seg_start..i).unwrap_or(""));
                let next = i.saturating_add(1);
                if let Some(ch) = utf8_char_at(self.src, next) {
                    buf.push(ch);
                    i = next.saturating_add(ch.len_utf8());
                } else {
                    i = len;
                }
                seg_start = i;
                continue;
            }
            if b == b'$' && self.bytes.get(i + 1) == Some(&b'{') {
                let seg = self.src.get(seg_start..i).unwrap_or("");
                let value = match owned {
                    None => Cow::Borrowed(seg),
                    Some(mut s) => {
                        s.push_str(seg);
                        Cow::Owned(s)
                    }
                };
                self.i = i + 2;
                self.braces.push(true);
                return Token { kind: TokenType::Tmpl, value, line: start_line };
            }
            if b == b'\n' {
                self.line += 1;
            }
            i += 1;
        }
        let seg = self.src.get(seg_start..len).unwrap_or("");
        let value = match owned {
            None => Cow::Borrowed(seg),
            Some(mut s) => {
                s.push_str(seg);
                Cow::Owned(s)
            }
        };
        self.i = len;
        Token { kind: TokenType::Str, value, line: start_line }
    }
}

/// Full TypeScript/JS tokenizer over the whole text.
pub fn tokenize(src: &str) -> Vec<Token<'_>> {
    let mut st = LexerState::new(src);
    let mut out: Vec<Token<'_>> = Vec::new();
    st.skip_shebang();
    while st.i < st.bytes.len() {
        let Some(&b) = st.bytes.get(st.i) else {
            break;
        };
        if b == b'\n' {
            st.line += 1;
            st.i += 1;
            continue;
        }
        if is_ascii_space_non_nl(b) {
            let mut j = st.i + 1;
            while st.bytes.get(j).is_some_and(|&w| is_ascii_space_non_nl(w)) {
                j += 1;
            }
            st.i = j;
            continue;
        }
        if b >= 0xC2 && st.skip_non_ascii_spaces() {
            continue;
        }
        if b == b'/' {
            let nc = st.bytes.get(st.i + 1).copied();
            if nc == Some(b'/') {
                st.skip_line();
                continue;
            }
            if nc == Some(b'*') {
                st.skip_block();
                continue;
            }
            let allow_regex = match out.last() {
                None => true,
                Some(prev) => match prev.kind {
                    TokenType::Tmpl => true,
                    TokenType::Punct => is_regex_after_punct_str(prev.value.as_ref()),
                    TokenType::Id => is_regex_after_word(prev.value.as_bytes()),
                    TokenType::Str | TokenType::Num => false,
                },
            };
            if allow_regex {
                st.skip_regex();
                out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("/re/"), line: st.line });
                continue;
            }
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("/"), line: st.line });
            st.i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            out.push(st.read_quoted(b));
            continue;
        }
        if b == b'`' {
            st.i += 1;
            out.push(st.read_template());
            continue;
        }
        if is_id_start(b) {
            let start = st.i;
            let mut j = start + 1;
            while st.bytes.get(j).is_some_and(|&c| is_id_rest(c)) {
                j += 1;
            }
            st.i = j;
            if let Some(val) = st.src.get(start..j) {
                out.push(Token { kind: TokenType::Id, value: Cow::Borrowed(val), line: st.line });
            }
            continue;
        }
        if is_digit(b) || (b == b'.' && st.bytes.get(st.i + 1).is_some_and(|&c| is_digit(c))) {
            let start = st.i;
            let mut j = start + 1;
            while st.bytes.get(j).is_some_and(|&c| is_num_rest(c)) {
                j += 1;
            }
            st.i = j;
            if let Some(val) = st.src.get(start..j) {
                out.push(Token { kind: TokenType::Num, value: Cow::Borrowed(val), line: st.line });
            }
            continue;
        }
        if b == b'{' {
            st.braces.push(false);
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("{"), line: st.line });
            st.i += 1;
            continue;
        }
        if b == b'}' {
            st.i += 1;
            if st.braces.pop() == Some(true) {
                out.push(st.read_template());
                continue;
            }
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("}"), line: st.line });
            continue;
        }
        if let Some(&ch_str) = ASCII_PUNCT.get(usize::from(b)) {
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(ch_str), line: st.line });
            st.i += 1;
        } else if let Some(ch) = utf8_char_at(st.src, st.i) {
            let end = st.i + ch.len_utf8();
            let s = st.src.get(st.i..end).unwrap_or("");
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(s), line: st.line });
            st.i = end;
        } else {
            st.i += 1;
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WindowMode {
    Idle,
    Import,
    Export,
    NewUrl,
}

/// Fast import-window tokenizer that also collects
/// literal `require('...')` calls into `requires` without affecting `out` tokens.
pub fn tokenize_import_windows<'a>(
    src: &'a str,
    out: &mut Vec<Token<'a>>,
    requires: &mut Vec<RequireRef>,
    collect_requires: bool,
) {
    out.clear();
    requires.clear();
    let mut st = LexerState::new(src);
    st.skip_shebang();
    let mut regex_ok = true;
    let mut prev_dot = false;
    let mut prev_typeof = false;
    let mut mode = WindowMode::Idle;
    let mut mode_tokens: usize = 0;
    let mut export_brace_depth: usize = 0;
    let mut seen_from = false;
    let mut dynamic_import_countdown: i32 = -1;
    // 0 = idle, 1 = saw `require`, 2 = saw `require(`, 3 = saw `require("spec"`
    let mut req_state: u8 = 0;
    let mut pending_req: Option<RequireRef> = None;

    let end_mode = |mode: &mut WindowMode,
                    mode_tokens: &mut usize,
                    export_brace_depth: &mut usize,
                    seen_from: &mut bool,
                    dynamic_import_countdown: &mut i32| {
        *mode = WindowMode::Idle;
        *mode_tokens = 0;
        *export_brace_depth = 0;
        *seen_from = false;
        *dynamic_import_countdown = -1;
    };

    let note_collected = |kind: TokenType,
                          value: &str,
                          out: &[Token<'a>],
                          mode: &mut WindowMode,
                          mode_tokens: &mut usize,
                          export_brace_depth: &mut usize,
                          seen_from: &mut bool,
                          dynamic_import_countdown: &mut i32| {
        *mode_tokens += 1;
        match *mode {
            WindowMode::Idle => {}
            WindowMode::Import => {
                if *dynamic_import_countdown >= 0 {
                    *dynamic_import_countdown -= 1;
                    if *dynamic_import_countdown == 0 {
                        end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    }
                    return;
                }
                if *mode_tokens == 2 {
                    if kind == TokenType::Punct && value == "." {
                        end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                        return;
                    }
                    if kind == TokenType::Str {
                        end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                        return;
                    }
                    if kind == TokenType::Punct && value == "(" {
                        *dynamic_import_countdown = 5;
                        return;
                    }
                }
                if kind == TokenType::Punct && value == ";" {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *seen_from && kind == TokenType::Str {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                *seen_from = kind == TokenType::Id && value == "from";
            }
            WindowMode::Export => {
                if kind == TokenType::Punct && value == ";" {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *mode_tokens == 2 {
                    if kind == TokenType::Punct && value == "{" {
                        *export_brace_depth = 1;
                        return;
                    }
                    if kind == TokenType::Punct && value == "*" {
                        return;
                    }
                    if kind == TokenType::Id && value == "type" {
                        return;
                    }
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *mode_tokens == 3 && *export_brace_depth == 0 {
                    let prev_is_type = out
                        .len()
                        .checked_sub(2)
                        .and_then(|idx| out.get(idx))
                        .is_some_and(|t| t.kind == TokenType::Id && t.value == "type");
                    if prev_is_type {
                        if kind == TokenType::Punct && value == "{" {
                            *export_brace_depth = 1;
                            return;
                        }
                        if kind == TokenType::Punct && value == "*" {
                            return;
                        }
                        end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                        return;
                    }
                }
                if *export_brace_depth > 0 {
                    if kind == TokenType::Punct && value == "{" {
                        *export_brace_depth += 1;
                    } else if kind == TokenType::Punct && value == "}" {
                        *export_brace_depth = export_brace_depth.saturating_sub(1);
                    }
                    return;
                }
                if *seen_from && kind == TokenType::Str {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                *seen_from = kind == TokenType::Id && value == "from";
                if *mode_tokens > 8 && !*seen_from {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                }
            }
            WindowMode::NewUrl => {
                if *mode_tokens == 2 && !(kind == TokenType::Id && value == "URL") {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *mode_tokens == 3 && !(kind == TokenType::Punct && value == "(") {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *mode_tokens == 4 && kind != TokenType::Str {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                    return;
                }
                if *mode_tokens >= 9 || (kind == TokenType::Punct && value == ";") {
                    end_mode(mode, mode_tokens, export_brace_depth, seen_from, dynamic_import_countdown);
                }
            }
        }
    };

    while st.i < st.bytes.len() {
        let Some(&b) = st.bytes.get(st.i) else {
            break;
        };
        if b == b'\n' {
            st.line += 1;
            st.i += 1;
            continue;
        }
        if is_ascii_space_non_nl(b) {
            let mut j = st.i + 1;
            while st.bytes.get(j).is_some_and(|&w| is_ascii_space_non_nl(w)) {
                j += 1;
            }
            st.i = j;
            continue;
        }
        if b >= 0xC2 && st.skip_non_ascii_spaces() {
            continue;
        }
        if b == b'/' {
            let nc = st.bytes.get(st.i + 1).copied();
            if nc == Some(b'/') {
                st.skip_line();
                continue;
            }
            if nc == Some(b'*') {
                st.skip_block();
                continue;
            }
            req_state = 0;
            pending_req = None;
            if regex_ok {
                st.skip_regex();
                if mode != WindowMode::Idle {
                    out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("/re/"), line: st.line });
                    note_collected(
                        TokenType::Punct,
                        "/re/",
                        out,
                        &mut mode,
                        &mut mode_tokens,
                        &mut export_brace_depth,
                        &mut seen_from,
                        &mut dynamic_import_countdown,
                    );
                }
                regex_ok = false;
                prev_dot = false;
                prev_typeof = false;
                continue;
            }
            if mode != WindowMode::Idle {
                out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("/"), line: st.line });
                note_collected(
                    TokenType::Punct,
                    "/",
                    out,
                    &mut mode,
                    &mut mode_tokens,
                    &mut export_brace_depth,
                    &mut seen_from,
                    &mut dynamic_import_countdown,
                );
            }
            regex_ok = false;
            prev_dot = false;
            prev_typeof = false;
            st.i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            if mode != WindowMode::Idle || (collect_requires && req_state == 2) {
                let tok = st.read_quoted(b);
                if collect_requires && req_state == 2 {
                    pending_req = Some(RequireRef { spec: tok.value.clone().into_owned(), line: tok.line });
                    req_state = 3;
                } else {
                    req_state = 0;
                    pending_req = None;
                }
                if mode != WindowMode::Idle {
                    out.push(tok);
                    note_collected(
                        TokenType::Str,
                        "",
                        out,
                        &mut mode,
                        &mut mode_tokens,
                        &mut export_brace_depth,
                        &mut seen_from,
                        &mut dynamic_import_countdown,
                    );
                }
            } else {
                st.skip_quoted(b);
                req_state = 0;
                pending_req = None;
            }
            regex_ok = false;
            prev_dot = false;
            prev_typeof = false;
            continue;
        }
        if b == b'`' {
            st.i += 1;
            if mode != WindowMode::Idle || (collect_requires && req_state == 2) {
                let tok = st.read_template();
                let is_tmpl = tok.kind == TokenType::Tmpl;
                if collect_requires && req_state == 2 && !is_tmpl {
                    pending_req = Some(RequireRef { spec: tok.value.clone().into_owned(), line: tok.line });
                    req_state = 3;
                } else {
                    req_state = 0;
                    pending_req = None;
                }
                if mode != WindowMode::Idle {
                    out.push(tok);
                    note_collected(
                        if is_tmpl { TokenType::Tmpl } else { TokenType::Str },
                        "",
                        out,
                        &mut mode,
                        &mut mode_tokens,
                        &mut export_brace_depth,
                        &mut seen_from,
                        &mut dynamic_import_countdown,
                    );
                }
                regex_ok = is_tmpl;
            } else {
                regex_ok = st.skip_template();
                req_state = 0;
                pending_req = None;
            }
            prev_dot = false;
            prev_typeof = false;
            continue;
        }
        if is_id_start(b) {
            let start = st.i;
            let mut j = start + 1;
            while st.bytes.get(j).is_some_and(|&c| is_id_rest(c)) {
                j += 1;
            }
            st.i = j;
            let word = st.bytes.get(start..j).unwrap_or(&[]);
            let word_str = st.src.get(start..j).unwrap_or("");
            if collect_requires {
                if !prev_dot && word == b"require" {
                    req_state = 1;
                    pending_req = None;
                } else {
                    req_state = 0;
                    pending_req = None;
                }
            }
            if !prev_dot {
                if word == b"import" {
                    if mode != WindowMode::NewUrl {
                        if mode == WindowMode::Idle {
                            if !out.is_empty() {
                                out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(";"), line: 0 });
                            }
                            if prev_typeof {
                                out.push(Token { kind: TokenType::Id, value: Cow::Borrowed("typeof"), line: st.line });
                            }
                        }
                        mode = WindowMode::Import;
                        mode_tokens = 1;
                        export_brace_depth = 0;
                        seen_from = false;
                        dynamic_import_countdown = -1;
                        out.push(Token { kind: TokenType::Id, value: Cow::Borrowed("import"), line: st.line });
                    } else {
                        out.push(Token { kind: TokenType::Id, value: Cow::Borrowed("import"), line: st.line });
                        note_collected(
                            TokenType::Id,
                            "import",
                            out,
                            &mut mode,
                            &mut mode_tokens,
                            &mut export_brace_depth,
                            &mut seen_from,
                            &mut dynamic_import_countdown,
                        );
                    }
                    regex_ok = false;
                    prev_dot = false;
                    prev_typeof = false;
                    continue;
                }
                if word == b"export" {
                    if mode == WindowMode::Idle && !out.is_empty() {
                        out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(";"), line: 0 });
                    }
                    mode = WindowMode::Export;
                    mode_tokens = 1;
                    export_brace_depth = 0;
                    seen_from = false;
                    dynamic_import_countdown = -1;
                    out.push(Token { kind: TokenType::Id, value: Cow::Borrowed("export"), line: st.line });
                    regex_ok = false;
                    prev_dot = false;
                    prev_typeof = false;
                    continue;
                }
                if word == b"new" {
                    if mode == WindowMode::Idle && !out.is_empty() {
                        out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(";"), line: 0 });
                    }
                    mode = WindowMode::NewUrl;
                    mode_tokens = 1;
                    export_brace_depth = 0;
                    seen_from = false;
                    dynamic_import_countdown = -1;
                    out.push(Token { kind: TokenType::Id, value: Cow::Borrowed("new"), line: st.line });
                    regex_ok = true;
                    prev_dot = false;
                    prev_typeof = false;
                    continue;
                }
            }
            if mode != WindowMode::Idle {
                out.push(Token { kind: TokenType::Id, value: Cow::Borrowed(word_str), line: st.line });
                note_collected(
                    TokenType::Id,
                    word_str,
                    out,
                    &mut mode,
                    &mut mode_tokens,
                    &mut export_brace_depth,
                    &mut seen_from,
                    &mut dynamic_import_countdown,
                );
            }
            regex_ok = is_regex_after_word(word);
            prev_typeof = word == b"typeof";
            prev_dot = false;
            continue;
        }
        if is_digit(b) || (b == b'.' && st.bytes.get(st.i + 1).is_some_and(|&c| is_digit(c))) {
            let start = st.i;
            let mut j = start + 1;
            while st.bytes.get(j).is_some_and(|&c| is_num_rest(c)) {
                j += 1;
            }
            st.i = j;
            if mode != WindowMode::Idle {
                let val = st.src.get(start..j).unwrap_or("");
                out.push(Token { kind: TokenType::Num, value: Cow::Borrowed(val), line: st.line });
                note_collected(
                    TokenType::Num,
                    val,
                    out,
                    &mut mode,
                    &mut mode_tokens,
                    &mut export_brace_depth,
                    &mut seen_from,
                    &mut dynamic_import_countdown,
                );
            }
            req_state = 0;
            pending_req = None;
            regex_ok = false;
            prev_dot = false;
            prev_typeof = false;
            continue;
        }
        if b == b'{' {
            st.braces.push(false);
            if mode != WindowMode::Idle {
                out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("{"), line: st.line });
                note_collected(
                    TokenType::Punct,
                    "{",
                    out,
                    &mut mode,
                    &mut mode_tokens,
                    &mut export_brace_depth,
                    &mut seen_from,
                    &mut dynamic_import_countdown,
                );
            }
            req_state = 0;
            pending_req = None;
            regex_ok = true;
            prev_dot = false;
            prev_typeof = false;
            st.i += 1;
            continue;
        }
        if b == b'}' {
            st.i += 1;
            req_state = 0;
            pending_req = None;
            if st.braces.pop() == Some(true) {
                if mode != WindowMode::Idle {
                    let tok = st.read_template();
                    let is_tmpl = tok.kind == TokenType::Tmpl;
                    out.push(tok);
                    note_collected(
                        if is_tmpl { TokenType::Tmpl } else { TokenType::Str },
                        "",
                        out,
                        &mut mode,
                        &mut mode_tokens,
                        &mut export_brace_depth,
                        &mut seen_from,
                        &mut dynamic_import_countdown,
                    );
                    regex_ok = is_tmpl;
                } else {
                    regex_ok = st.skip_template();
                }
                prev_dot = false;
                prev_typeof = false;
                continue;
            }
            if mode != WindowMode::Idle {
                out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed("}"), line: st.line });
                note_collected(
                    TokenType::Punct,
                    "}",
                    out,
                    &mut mode,
                    &mut mode_tokens,
                    &mut export_brace_depth,
                    &mut seen_from,
                    &mut dynamic_import_countdown,
                );
            }
            regex_ok = true;
            prev_dot = false;
            prev_typeof = false;
            continue;
        }
        if collect_requires {
            if b == b'(' && req_state == 1 {
                req_state = 2;
            } else if (b == b')' || b == b',') && req_state == 3 {
                if let Some(req) = pending_req.take() {
                    requires.push(req);
                }
                req_state = 0;
            } else {
                req_state = 0;
                pending_req = None;
            }
        }
        let ch_len = if b < 128 { 1 } else { utf8_char_at(st.src, st.i).map_or(1, char::len_utf8) };
        if mode != WindowMode::Idle {
            let ch_str = if let Some(&s) = ASCII_PUNCT.get(usize::from(b)) {
                s
            } else {
                st.src.get(st.i..st.i + ch_len).unwrap_or("")
            };
            out.push(Token { kind: TokenType::Punct, value: Cow::Borrowed(ch_str), line: st.line });
            note_collected(
                TokenType::Punct,
                ch_str,
                out,
                &mut mode,
                &mut mode_tokens,
                &mut export_brace_depth,
                &mut seen_from,
                &mut dynamic_import_countdown,
            );
        }
        regex_ok = is_regex_after_punct_byte(b);
        prev_dot = b == b'.';
        prev_typeof = false;
        st.i += ch_len;
    }
}

#[inline]
fn is_tok(tok: Option<&Token<'_>>, kind: TokenType, val: Option<&str>) -> bool {
    match tok {
        Some(t) => t.kind == kind && val.is_none_or(|v| t.value == v),
        None => false,
    }
}

fn from_clause<'a>(toks: &'a [Token<'a>], start: usize) -> Option<&'a Token<'a>> {
    let mut j = start;
    while j < toks.len() {
        let t = toks.get(j);
        if is_tok(t, TokenType::Punct, Some(";")) {
            return None;
        }
        if is_tok(t, TokenType::Id, Some("from")) && is_tok(toks.get(j + 1), TokenType::Str, None) {
            return toks.get(j + 1);
        }
        j += 1;
    }
    None
}

fn type_position(toks: &[Token<'_>], i: usize) -> bool {
    if i > 0 && is_tok(toks.get(i - 1), TokenType::Id, Some("typeof")) {
        return true;
    }
    if is_tok(toks.get(i + 3), TokenType::Punct, Some(")"))
        && is_tok(toks.get(i + 4), TokenType::Punct, Some("."))
        && let Some(member) = toks.get(i + 5)
    {
        return member.kind == TokenType::Id && !matches!(member.value.as_ref(), "then" | "catch" | "finally");
    }
    false
}

fn scan_import(toks: &[Token<'_>], i: usize, refs: &mut Vec<ImportRef>, opaque: &mut Vec<usize>) {
    let (Some(kw), Some(n1)) = (toks.get(i), toks.get(i + 1)) else {
        return;
    };
    if n1.kind == TokenType::Punct && n1.value == "." {
        return;
    }
    if n1.kind == TokenType::Punct && n1.value == "(" {
        let arg = toks.get(i + 2);
        let after = toks.get(i + 3);
        if let Some(a) = arg
            && a.kind == TokenType::Str
            && (is_tok(after, TokenType::Punct, Some(")")) || is_tok(after, TokenType::Punct, Some(",")))
        {
            let kind = if type_position(toks, i) { RefKind::Type } else { RefKind::Dynamic };
            refs.push(ImportRef { spec: a.value.clone().into_owned(), kind, line: kw.line });
        } else {
            opaque.push(kw.line);
        }
        return;
    }
    if n1.kind == TokenType::Str {
        refs.push(ImportRef { spec: n1.value.clone().into_owned(), kind: RefKind::Static, line: kw.line });
        return;
    }
    let n2 = toks.get(i + 2);
    let type_only = is_tok(Some(n1), TokenType::Id, Some("type"))
        && !is_tok(n2, TokenType::Punct, Some(","))
        && !(is_tok(n2, TokenType::Id, Some("from")) && is_tok(toks.get(i + 3), TokenType::Str, None));
    if let Some(spec) = from_clause(toks, i + 1) {
        refs.push(ImportRef {
            spec: spec.value.clone().into_owned(),
            kind: if type_only { RefKind::Type } else { RefKind::Static },
            line: kw.line,
        });
    }
}

fn close_brace(toks: &[Token<'_>], open: usize) -> usize {
    let mut j = open + 1;
    while j < toks.len() {
        if is_tok(toks.get(j), TokenType::Punct, Some("}")) {
            return j;
        }
        j += 1;
    }
    toks.len()
}

fn scan_export(toks: &[Token<'_>], i: usize, refs: &mut Vec<ImportRef>) {
    let Some(kw) = toks.get(i) else {
        return;
    };
    let mut j = i + 1;
    let type_only = is_tok(toks.get(j), TokenType::Id, Some("type"))
        && (is_tok(toks.get(j + 1), TokenType::Punct, Some("{"))
            || is_tok(toks.get(j + 1), TokenType::Punct, Some("*")));
    if type_only {
        j += 1;
    }
    let from_at = if is_tok(toks.get(j), TokenType::Punct, Some("{")) {
        close_brace(toks, j) + 1
    } else if is_tok(toks.get(j), TokenType::Punct, Some("*")) {
        let mut k = j + 1;
        if is_tok(toks.get(k), TokenType::Id, Some("as")) {
            k += 2;
        }
        k
    } else {
        return;
    };
    if is_tok(toks.get(from_at), TokenType::Id, Some("from"))
        && let Some(spec) = toks.get(from_at + 1)
        && spec.kind == TokenType::Str
    {
        refs.push(ImportRef {
            spec: spec.value.clone().into_owned(),
            kind: if type_only { RefKind::ReexportType } else { RefKind::Reexport },
            line: kw.line,
        });
    }
}

#[inline]
fn is_url_module_spec(spec: &str) -> bool {
    (spec.starts_with("./") || spec.starts_with("../"))
        && (spec.ends_with(".ts") || spec.ends_with(".tsx") || spec.ends_with(".mts"))
}

fn scan_url(toks: &[Token<'_>], i: usize, refs: &mut Vec<ImportRef>) {
    let Some(arg) = toks.get(i + 3) else {
        return;
    };
    let is_url = is_tok(toks.get(i + 1), TokenType::Id, Some("URL"))
        && is_tok(toks.get(i + 2), TokenType::Punct, Some("("))
        && arg.kind == TokenType::Str;
    if !is_url
        || !is_tok(toks.get(i + 4), TokenType::Punct, Some(","))
        || !is_tok(toks.get(i + 5), TokenType::Id, Some("import"))
        || !is_tok(toks.get(i + 7), TokenType::Id, Some("meta"))
    {
        return;
    }
    if is_url_module_spec(arg.value.as_ref()) {
        refs.push(ImportRef { spec: arg.value.clone().into_owned(), kind: RefKind::Url, line: arg.line });
    }
}

/// Scans imports and opaque dynamic imports.
pub fn scan_imports(source: &str) -> ScanResult {
    scan_imports_opts(source, false)
}

/// Scans imports, opaque dynamic imports, and optionally literal `require('...')` references.
pub fn scan_imports_opts(source: &str, collect_requires: bool) -> ScanResult {
    let bytes = source.as_bytes();
    let has_imp = contains_bytes(bytes, b"import");
    let has_exp = contains_bytes(bytes, b"export");
    let has_req = collect_requires && contains_bytes(bytes, b"require");
    if !has_imp && !has_exp && !has_req {
        return ScanResult::default();
    }
    let mut toks = Vec::new();
    let mut requires = Vec::new();
    tokenize_import_windows(source, &mut toks, &mut requires, collect_requires);
    let mut refs = Vec::new();
    let mut opaque_dynamic = Vec::new();
    for i in 0..toks.len() {
        let Some(t) = toks.get(i) else {
            break;
        };
        if t.kind != TokenType::Id || (i > 0 && is_tok(toks.get(i - 1), TokenType::Punct, Some("."))) {
            continue;
        }
        match t.value.as_ref() {
            "import" => scan_import(&toks, i, &mut refs, &mut opaque_dynamic),
            "export" => scan_export(&toks, i, &mut refs),
            "new" => scan_url(&toks, i, &mut refs),
            _ => {}
        }
    }
    ScanResult { refs, opaque_dynamic, requires }
}

/// Every module a file loads: its imports, and each literal `require('...')` as a static one.
pub fn scan_module(source: &str) -> ScanResult {
    let mut scan = scan_imports_opts(source, true);
    for r in scan.requires.drain(..) {
        scan.refs.push(ImportRef { spec: r.spec, kind: RefKind::Static, line: r.line });
    }
    scan
}
