use crate::{gzip, pattern::Term};
use std::{borrow::Cow, collections::HashMap, sync::OnceLock};
type Tables = HashMap<char, (String, String)>;
fn table() -> &'static Tables {
    static TABLE: OnceLock<Tables> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut table = Tables::new();
        let hex = |s: &str| u32::from_str_radix(s, 16).expect("generated hex");
        let scalar = |n| char::from_u32(n).expect("generated scalar");
        for row in include_str!("unicode.tsv").lines() {
            let mut fields = row.split('\t');
            let range = fields.next().expect("range");
            let k = fields.next().expect("compatibility");
            let d = fields.next().expect("decomposition");
            let (lo, hi) = range.split_once('-').unwrap_or((range, range));
            for n in hex(lo)..=hex(hi) {
                let c = scalar(n);
                let decode = |s: &str| match s {
                    "=" => c.to_string(),
                    "-" => String::new(),
                    _ => s.split(',').map(|v| scalar(hex(v))).collect(),
                };
                table.insert(c, (decode(k), decode(d)));
            }
        }
        table
    })
}
pub fn fold(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            'đ' | 'Đ' => out.push('d'),
            'Ø' | 'ø' => out.push('o'),
            'Ł' | 'ł' => out.push('l'),
            'ß' => out.push_str("ss"),
            'æ' | 'Æ' => out.push_str("ae"),
            'œ' | 'Œ' => out.push_str("oe"),
            'þ' | 'Þ' => out.push_str("th"),
            '\u{ac00}'..='\u{d7a3}' => {
                let n = c as u32 - 0xac00;
                for v in [0x1100 + n / 588, 0x1161 + n % 588 / 28, 0x11a7 + n % 28] {
                    if v != 0x11a7
                        && let Some(ch) = char::from_u32(v)
                    {
                        out.push(ch)
                    }
                }
            }
            _ if !c.is_ascii()
                && let Some((_, d)) = table().get(&c) =>
            {
                out.push_str(d)
            }
            _ => out.push(c),
        }
    }
    out.to_lowercase()
}
fn glyph(c: char) -> char {
    match c.to_lowercase().next().unwrap_or(c) {
        'а' | 'α' => 'a',
        'в' | 'β' => 'b',
        'е' | 'ё' | 'ε' => 'e',
        'к' | 'κ' => 'k',
        'м' => 'm',
        'н' => 'h',
        'о' | 'ο' => 'o',
        'р' | 'ρ' => 'p',
        'с' => 'c',
        'т' | 'τ' => 't',
        'у' => 'y',
        'х' | 'χ' => 'x',
        'і' | 'ї' | 'ι' => 'i',
        'ј' => 'j',
        'ѕ' => 's',
        'ԁ' => 'd',
        'ɡ' => 'g',
        'ӏ' => 'l',
        'ո' => 'n',
        'ս' | 'υ' => 'u',
        'ν' => 'v',
        'ω' => 'w',
        _ => c,
    }
}
fn clean(s: &str) -> Cow<'_, str> {
    if s.is_ascii() {
        return Cow::Borrowed(s);
    }
    let mut out = String::new();
    for c in s.chars() {
        if let Some((k, _)) = table().get(&c) {
            out.extend(k.chars().map(glyph))
        } else {
            out.push(glyph(c))
        }
    }
    Cow::Owned(out)
}
fn percent(s: &str) -> Cow<'_, str> {
    if !s.contains('%') {
        return Cow::Borrowed(s);
    }
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let start = rest;
        let mut b = Vec::new();
        while rest.starts_with('%')
            && let Some(v) = rest.get(1..3).and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            b.push(v);
            rest = &rest[3..];
        }
        if b.is_empty() {
            out.push('%');
            rest = &rest[1..]
        } else {
            out.push_str(str::from_utf8(&b).unwrap_or(&start[..start.len() - rest.len()]))
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}
pub fn mail(s: &str) -> Option<String> {
    if !s.contains("%40")
        && !s
            .as_bytes()
            .windows(2)
            .any(|w| w.eq_ignore_ascii_case(b"at"))
    {
        return None;
    }
    let decoded = percent(s);
    let mut rest = decoded.as_ref();
    let mut out = String::new();
    let mut changed = s.contains("%40");
    while let Some(i) = rest.find(['[', '(', '{', '<']) {
        let t = rest[i + 1..].trim_start();
        let rep = if t.get(..2).is_some_and(|v| v.eq_ignore_ascii_case("at")) {
            Some(('@', 2))
        } else if t.get(..3).is_some_and(|v| v.eq_ignore_ascii_case("dot")) {
            Some(('.', 3))
        } else {
            None
        };
        if let Some((c, n)) = rep
            && let Some(t) = t[n..].trim_start().strip_prefix([']', ')', '}', '>'])
        {
            out.push_str(rest[..i].trim_end());
            out.push(c);
            changed |= c == '@';
            rest = t.trim_start()
        } else {
            out.push_str(&rest[..=i]);
            rest = &rest[i + 1..]
        }
    }
    out.push_str(rest);
    changed.then_some(out)
}
fn escape(s: &str) -> Option<(usize, u32)> {
    for (p, n, suffix, base) in [
        ("\\x", 2, "", 16),
        ("\\u{", 6, "}", 16),
        ("\\u", 4, "", 16),
        ("&#x", 6, ";", 16),
        ("&#", 7, ";", 10),
    ] {
        if let Some(t) = s.strip_prefix(p) {
            let len = if suffix.is_empty() {
                n
            } else {
                t.find(suffix)?
            };
            if len == 0 || len > n {
                return None;
            }
            let v = u32::from_str_radix(t.get(..len)?, base).ok()?;
            return Some((p.len() + len + suffix.len(), v));
        }
    }
    None
}
fn quote(c: char) -> bool {
    matches!(c, '\'' | '"' | '\x60')
}
fn decode(s: &str) -> String {
    let normalized = clean(s);
    let pct = percent(&normalized);
    let mut rest = pct.as_ref();
    let mut buf = String::new();
    while let Some(i) = rest.find(['\\', '&', '$']) {
        buf.push_str(&rest[..i]);
        rest = &rest[i..];
        if let Some((n, v)) = escape(rest) {
            if let Some(c) = char::from_u32(v) {
                buf.push(c)
            }
            rest = &rest[n..];
            continue;
        }
        if let Some(t) = rest
            .strip_prefix('$')
            .and_then(|t| t.strip_prefix('{'))
            .map(str::trim_start)
            && let Some(q) = t.chars().next().filter(|&c| quote(c))
            && let Some(k) = t[1..].find(quote)
            && let Some(tail) = t[k + 1..]
                .strip_prefix(q)
                .and_then(|v| v.trim_start().strip_prefix('}'))
        {
            buf.push_str(&t[1..k + 1]);
            rest = tail;
            continue;
        }
        buf.push(rest.as_bytes()[0] as char);
        rest = &rest[1..]
    }
    buf.push_str(rest);
    let mut rest = buf.as_str();
    let mut out = String::new();
    while let Some(i) = rest.find(quote) {
        out.push_str(&rest[..i]);
        let t = rest[i + 1..].trim_start();
        if let Some(tail) = t
            .strip_prefix('+')
            .map(str::trim_start)
            .unwrap_or(t)
            .strip_prefix(quote)
        {
            rest = tail
        } else {
            out.push(rest.as_bytes()[i] as char);
            rest = &rest[i + 1..]
        }
    }
    out.push_str(rest);
    clean(&out).into_owned()
}
fn split_words(s: &str) -> String {
    let mut out = String::new();
    let mut iter = s.chars().peekable();
    let mut prev = ' ';
    let mut paired = false;
    while let Some(c) = iter.next() {
        let numeric = !paired
            && ((prev.is_alphabetic() && c.is_numeric())
                || (prev.is_numeric() && c.is_alphabetic()));
        if numeric
            || c.is_uppercase()
                && (prev.is_lowercase()
                    || prev.is_uppercase() && iter.peek().is_some_and(|c| c.is_lowercase()))
        {
            out.push(' ')
        }
        out.push(c);
        prev = c;
        paired = numeric
    }
    out
}
fn join_letters(s: &str) -> String {
    let chars: Vec<_> = s.chars().collect();
    let mut i = 0;
    let mut out = String::new();
    while i < chars.len() {
        if chars[i].is_alphabetic() && (i == 0 || !chars[i - 1].is_alphanumeric()) {
            let mut j = i + 1;
            let mut letters = 1;
            loop {
                let mut k = j;
                while k < chars.len()
                    && k - j < 3
                    && (chars[k].is_whitespace() || "._·*-".contains(chars[k]))
                {
                    k += 1
                }
                if k == j
                    || k == chars.len()
                    || !chars[k].is_alphabetic()
                    || chars.get(k + 1).is_some_and(|c| c.is_alphanumeric())
                {
                    break;
                }
                j = k + 1;
                letters += 1
            }
            if letters >= 4 {
                out.extend(chars[i..j].iter().filter(|c| c.is_alphabetic()));
                i = j;
                continue;
            }
        }
        if i > 0 && chars[i - 1].is_alphabetic() && "._·-".contains(chars[i]) {
            let mut j = i;
            while j < chars.len() && "._·-".contains(chars[j]) {
                j += 1
            }
            if j < chars.len() && chars[j].is_alphabetic() {
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1
    }
    out
}
fn b64(c: u8) -> Option<u8> {
    Some(match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' | b'-' => 62,
        b'/' | b'_' => 63,
        _ => return None,
    })
}
fn printable(t: &str) -> bool {
    t.encode_utf16().count() >= 4
        && !t.contains('�')
        && t.chars().all(|c| !c.is_control() || "\r\n\t".contains(c))
}
fn hidden(s: &str, depth: u8, check: &mut impl FnMut(&str)) {
    for run in s
        .as_bytes()
        .split(|&b| b64(b).is_none())
        .filter(|r| r.len() >= 8)
    {
        let mut bits = 0u32;
        let mut n = 0;
        let mut raw = Vec::with_capacity(run.len() * 3 / 4);
        for &b in run {
            bits = bits << 6 | b64(b).unwrap_or_default() as u32;
            n += 6;
            if n >= 8 {
                n -= 8;
                raw.push((bits >> n) as u8)
            }
        }
        if raw.starts_with(&[31, 139]) {
            let Some(v) = gzip::decode(&raw) else {
                continue;
            };
            raw = v
        }
        if let Ok(t) = str::from_utf8(&raw)
            && printable(t)
        {
            check(&clean(t));
            if depth < 2 {
                hidden(t, depth + 1, check)
            }
        }
    }
    let mut rest = s;
    while let Some(i) = rest.find(|c: char| c.is_ascii_hexdigit()) {
        rest = &rest[i..];
        let mut data = Vec::new();
        while let Some(n) = rest.get(..2).and_then(|v| u8::from_str_radix(v, 16).ok()) {
            data.push(n);
            rest = &rest[2..];
            rest = rest
                .strip_prefix(|c: char| c.is_whitespace() || ":,-".contains(c))
                .unwrap_or(rest)
        }
        if data.is_empty() {
            rest = &rest[1..]
        }
        if data.len() >= 4
            && let Ok(t) = str::from_utf8(&data)
            && printable(t)
        {
            check(&clean(t))
        }
    }
}
pub fn hits(s: &str, terms: &[Term]) -> Vec<usize> {
    let mut matched = vec![false; terms.len()];
    let mut check = |v: &str| {
        let f = fold(v);
        for (k, t) in terms.iter().enumerate() {
            matched[k] |= t.matches(&f)
        }
    };
    let d = decode(s);
    if s != d {
        check(s)
    }
    check(&d);
    check(&split_words(&d));
    check(&d.chars().rev().collect::<String>());
    check(
        &d.chars()
            .map(|c| match c {
                'a'..='m' | 'A'..='M' => (c as u8 + 13) as char,
                'n'..='z' | 'N'..='Z' => (c as u8 - 13) as char,
                _ => c,
            })
            .collect::<String>(),
    );
    check(&join_letters(&d));
    for one in ['i', 'l'] {
        let leet: String = d
            .chars()
            .map(|c| match c {
                '0' => 'o',
                '1' => one,
                '3' => 'e',
                '4' | '@' => 'a',
                '5' | '$' => 's',
                '7' => 't',
                _ => c,
            })
            .collect();
        if leet != d {
            check(&leet);
            check(&join_letters(&leet))
        }
        if !d.contains('1') {
            break;
        }
    }
    hidden(s, 0, &mut check);
    matched
        .iter()
        .enumerate()
        .filter_map(|(i, &yes)| yes.then_some(i))
        .collect()
}
fn strip_lead(line: &str) -> &str {
    let s = line.trim_start();
    let head = if s.starts_with("//") {
        s.trim_start_matches('/')
    } else if let Some(c) = s.chars().next().filter(|&c| "#*;>".contains(c)) {
        s.trim_start_matches(c)
    } else {
        s.strip_prefix("--")
            .or_else(|| s.strip_prefix("<!--"))
            .unwrap_or(s)
    };
    head.trim_start()
}

// Match the reference's whole-file prefilter, including hyphenated
// line breaks. Only candidate files need per-line and adjacent-line forms.
pub fn active(body: &str, terms: &[Term]) -> bool {
    if terms.is_empty() {
        return false;
    }
    if body.split('\n').take(5).count() <= 4
        || (body.len() > 200_000 && body.encode_utf16().count() > 200_000)
    {
        return true;
    }
    let joined = body
        .split('\n')
        .map(strip_lead)
        .collect::<Vec<_>>()
        .join(" ");
    if !hits(&joined, terms).is_empty() {
        return true;
    }
    let mut merged = String::new();
    let mut start = 0;
    for (i, _) in joined.match_indices('-') {
        let tail = &joined[i + 1..];
        if tail.starts_with(char::is_whitespace)
            && joined[..i].ends_with(char::is_alphabetic)
            && tail.trim_start().starts_with(char::is_alphabetic)
        {
            merged.push_str(&joined[start..i]);
            start = joined.len() - tail.trim_start().len();
        }
    }
    if start == 0 {
        return false;
    }
    merged.push_str(&joined[start..]);
    !hits(&merged, terms).is_empty()
}
pub fn joined(prev: &str, line: &str, terms: &[Term]) -> Vec<usize> {
    let tail = &prev[prev.char_indices().rev().nth(119).map_or(0, |p| p.0)..];
    let head: String = strip_lead(line).chars().take(120).collect();
    let mut found = hits(&format!("{tail} {head}"), terms);
    if let Some(t) = tail.trim_end().strip_suffix('-') {
        found.extend(hits(&format!("{t}{head}"), terms));
        found.sort_unstable();
        found.dedup()
    }
    found
}
