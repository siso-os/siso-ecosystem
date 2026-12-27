use crate::{
    fold,
    pattern::Term,
    secrets::{self, redact, word},
};
use std::collections::HashSet;

#[derive(Debug, PartialEq, Eq)]
pub struct Finding {
    pub rule: &'static str,
    pub at: String,
    pub line: usize,
    pub hint: String,
}
impl Finding {
    pub fn new(rule: &'static str, at: &str, line: usize, hint: impl Into<String>) -> Self {
        Self {
            rule,
            at: at.to_owned(),
            line,
            hint: hint.into(),
        }
    }
    pub fn formatted(&self) -> String {
        let suffix = if self.line > 0 {
            format!(":{}", self.line)
        } else {
            String::new()
        };
        format!("FAIL {:15} {}{}  {}", self.rule, self.at, suffix, self.hint)
    }
}
fn url(s: &str) -> bool {
    s.rsplit(|c: char| c.is_whitespace() || "\"'\x60(<[,;=".contains(c))
        .next()
        .is_some_and(|t| t.contains("://"))
}
fn allowed_phone(d: &str) -> bool {
    !(8..=15).contains(&d.len())
        || d.contains("555")
        || d.contains("7700900")
        || d[1..].bytes().all(|b| b == d.as_bytes()[1])
        || ["0123456789", "1234567890", "10123456789", "11234567890"]
            .iter()
            .any(|p| d.starts_with(p))
}
fn allowed_mail(l: &str, d: &str) -> bool {
    let d = d.to_ascii_lowercase();
    matches!(
        l.to_ascii_lowercase().as_str(),
        "no-reply" | "noreply" | "git"
    ) || d == "users.noreply.github.com"
        || ["example.org", "example.com", "example.net"]
            .iter()
            .any(|&x| d == x || d.strip_suffix(x).is_some_and(|p| p.ends_with('.')))
        || matches!(
            d.rsplit('.').next().unwrap_or(""),
            "invalid"
                | "test"
                | "localhost"
                | "example"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "svg"
                | "webp"
                | "ico"
                | "avif"
                | "ts"
                | "tsx"
                | "js"
                | "mjs"
                | "cjs"
                | "jsx"
                | "json"
                | "css"
                | "scss"
                | "htm"
                | "html"
                | "txt"
                | "yml"
                | "yaml"
                | "toml"
                | "lock"
                | "map"
                | "wasm"
                | "service"
                | "socket"
                | "timer"
                | "target"
                | "mount"
                | "path"
                | "slice"
                | "scope"
                | "swap"
        )
        || (d == "s.whatsapp.net" && l.bytes().all(|b| b.is_ascii_digit()) && allowed_phone(l))
}
fn mail_hint(l: &str, d: &str) -> String {
    format!(
        "{}***@{}***.{}",
        l.chars().take(1).collect::<String>(),
        d.chars().take(1).collect::<String>(),
        d.rsplit('.').next().unwrap_or("")
    )
}
pub fn author(addr: &str, name: &str, at: &str, terms: &[Term]) -> Vec<Finding> {
    let mut out = Vec::new();
    if let Some((l, d)) = addr.split_once('@')
        && !allowed_mail(l, d)
    {
        out.push(Finding::new("email", at, 0, mail_hint(l, d)))
    }
    out.extend(text(name, at, terms, 0).into_iter().map(|mut f| {
        f.line = 0;
        f
    }));
    out
}
fn emails(line: &str, at: &str, ln: usize, out: &mut Vec<Finding>) {
    let mut seen = HashSet::new();
    let decoded = fold::mail(line);
    for s in std::iter::once(line).chain(decoded.as_deref()) {
        let mut end = 0;
        for (i, _) in s.match_indices('@') {
            let n = s.as_bytes()[..i]
                .iter()
                .rev()
                .take_while(|&&b| word(b) || b".%+-".contains(&b))
                .count();
            if !(1..=64).contains(&n) || i - n < end {
                continue;
            }
            let l = &s[i - n..i];
            let t = &s[i + 1..];
            let mut off = 0;
            let mut valid = 0;
            for part in t.split('.') {
                let k = part
                    .bytes()
                    .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
                    .count();
                if !(1..=63).contains(&k) {
                    break;
                }
                if off > 0
                    && (2..=24).contains(&k)
                    && part[..k].bytes().all(|b| b.is_ascii_alphabetic())
                {
                    valid = off + k
                }
                if k < part.len() {
                    break;
                }
                off += k + 1
            }
            if valid == 0 {
                continue;
            }
            end = i + 1 + valid;
            let d = &t[..valid];
            if !url(&s[..i - n]) && !allowed_mail(l, d) {
                let h = mail_hint(l, d);
                if seen.insert(h.clone()) {
                    out.push(Finding::new("email", at, ln, h))
                }
            }
        }
    }
}
fn allowed_ip(ip: &str, [a, b, c, _]: [u8; 4]) -> bool {
    matches!(
        ip,
        "1.1.1.1"
            | "1.0.0.1"
            | "8.8.8.8"
            | "8.8.4.4"
            | "9.9.9.9"
            | "149.112.112.112"
            | "208.67.222.222"
            | "208.67.220.220"
            | "1.2.3.4"
            | "172.32.0.1"
            | "100.64.0.0"
    ) || matches!(
        (a, b, c),
        (0 | 10 | 127 | 224..=255, _, _)
            | (172, 16..=31, _)
            | (192, 168, _)
            | (169, 254, _)
            | (192, 0, 2)
            | (198, 51, 100)
            | (203, 0, 113)
            | (198, 18 | 19, _)
    )
}
fn ips(line: &str, at: &str, ln: usize, out: &mut Vec<Finding>) {
    for s in line.split(|c: char| !c.is_ascii_digit() && c != '.') {
        let ip = s.trim_end_matches('.');
        if ip.len() >= 7
            && let Ok(ipv4) = ip.parse::<std::net::Ipv4Addr>()
            && !allowed_ip(ip, ipv4.octets())
        {
            out.push(Finding::new(
                "ip-address",
                at,
                ln,
                format!("{}.***", ipv4.octets()[0]),
            ))
        }
    }
}
fn separator(t: &str) -> &str {
    t.strip_prefix(|c: char| c.is_whitespace() || c == '.' || c == '-')
        .unwrap_or(t)
}
fn digits(t: &str) -> usize {
    t.bytes().take_while(u8::is_ascii_digit).count()
}
fn groups(t: &str, n: usize) -> Option<&str> {
    if n < 5 {
        let tail = separator(t);
        for k in (2..=digits(tail).min(5)).rev() {
            if let Some(end) = groups(&tail[k..], n + 1) {
                return Some(end);
            }
        }
    }
    (n >= 2
        && !t
            .bytes()
            .take_while(|&b| word(b) || b".:/-".contains(&b))
            .any(|b| b.is_ascii_digit()))
    .then_some(t)
}
fn phone_tail(s: &str) -> Option<&str> {
    if let Some(t) = s.strip_prefix('(') {
        if digits(t) != 3 {
            return None;
        }
        let t = t[3..].strip_prefix(')')?;
        let t = t.strip_prefix(char::is_whitespace).unwrap_or(t);
        if digits(t) != 3 {
            return None;
        }
        let v = separator(&t[3..]);
        return (v.len() < t.len() - 3
            && digits(v) == 4
            && !v.as_bytes().get(4).is_some_and(|&b| word(b)))
        .then(|| &v[4..]);
    }
    let t = s.strip_prefix('+')?;
    for k in (1..=digits(t).min(3)).rev() {
        if let Some(area) = separator(&t[k..]).strip_prefix('(') {
            let n = digits(area);
            if (1..=4).contains(&n)
                && let Some(rest) = area[n..].strip_prefix(')')
                && let Some(end) = groups(rest, 0)
            {
                return Some(end);
            }
        }
        if let Some(end) = groups(&t[k..], 0) {
            return Some(end);
        }
    }
    None
}
fn phones(line: &str, at: &str, ln: usize, out: &mut Vec<Finding>) {
    let mut end = 0;
    for (i, p) in line.match_indices(['+', '(']) {
        if i < end {
            continue;
        }
        if i > 0 {
            let b = line.as_bytes()[i - 1];
            if word(b)
                || if p == "+" {
                    b"+.:/-".contains(&b)
                } else {
                    b == b'('
                }
            {
                continue;
            }
        }
        if let Some(t) = phone_tail(&line[i..]) {
            end = line.len() - t.len();
            let raw = &line[i..end];
            if !allowed_phone(&raw.chars().filter(char::is_ascii_digit).collect::<String>()) {
                out.push(Finding::new(
                    "phone",
                    at,
                    ln,
                    format!("{}***", raw.chars().take(3).collect::<String>()),
                ))
            }
        }
    }
}
fn paths(line: &str, at: &str, ln: usize, out: &mut Vec<Finding>) {
    for (i, _) in line.match_indices(['/', ':']) {
        let s = &line[i..];
        let (start, t) = if let Some(t) = s
            .strip_prefix("/home/")
            .or_else(|| s.strip_prefix("/Users/"))
        {
            (i, t)
        } else if i > 0
            && line.as_bytes()[i - 1].is_ascii_alphabetic()
            && let Some(t) = s.strip_prefix(":\\")
        {
            let Some(t) = t.strip_prefix('\\').unwrap_or(t).strip_prefix("Users\\") else {
                continue;
            };
            (i - 1, t.strip_prefix('\\').unwrap_or(t))
        } else {
            continue;
        };
        let name = t
            .split(|c: char| !(c.is_ascii_alphanumeric() || "._-".contains(c)))
            .next()
            .unwrap_or("");
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "" | "runner"
                | "user"
                | "username"
                | "you"
                | "yourname"
                | "your-name"
                | "your_name"
                | "me"
                | "node"
                | "app"
                | "nobody"
                | "someone"
                | "example"
        ) || url(&line[..start])
        {
            continue;
        }
        out.push(Finding::new(
            "personal-path",
            at,
            ln,
            format!("{}***", &line[start..line.len() - t.len() + 1]),
        ))
    }
}
fn r2(line: &str, at: &str, ln: usize, buckets: bool, out: &mut Vec<Finding>) {
    let s = line.to_ascii_lowercase();
    let mut add = |what: &str, pos: usize, n: usize, binding: bool| {
        let id = &line[pos..pos + n];
        if binding || !id.bytes().all(|b| b == id.as_bytes()[0]) {
            out.push(Finding::new(
                "r2-id",
                at,
                ln,
                format!("{what} ({})", redact(id)),
            ))
        }
    };
    let boundary = |i| !s.as_bytes().get(i).is_some_and(|&b| word(b));
    let hex = |i: usize| {
        s.get(i..i + 32)
            .is_some_and(|v| v.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    for (i, _) in s.match_indices(".r2.cloudflarestorage.com") {
        if i >= 32 && (i == 32 || boundary(i - 33)) && hex(i - 32) {
            add("R2 account id in an endpoint", i - 32, 32, false)
        }
    }
    for (i, _) in s.match_indices("pub-") {
        if (i == 0 || boundary(i - 1))
            && hex(i + 4)
            && s[i + 36..].starts_with(".r2.dev")
            && boundary(i + 43)
        {
            add("R2 public bucket id", i + 4, 32, false)
        }
    }
    for (i, _) in s.match_indices("account") {
        let t = &s[i + 7..];
        if let Some(t) = t.strip_prefix(['_', '-']).unwrap_or(t).strip_prefix("id")
            && let Some(t) = secrets::value(t.strip_prefix(['"', '\'']).unwrap_or(t))
        {
            let pos = s.len() - t.strip_prefix(['\'', '"']).unwrap_or(t).len();
            if hex(pos) && boundary(pos + 32) {
                add("Cloudflare account id", pos, 32, false)
            }
        }
    }
    let bucket = |t: &str| {
        t.bytes()
            .take(63)
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count()
    };
    for (i, p) in s.match_indices(".r2.cloudflarestorage.com/") {
        let t = &s[i + p.len()..];
        let n = t[..bucket(t)].trim_end_matches('-').len();
        if n >= 3 && !t.starts_with('-') {
            add("R2 bucket in an endpoint path", i + p.len(), n, false)
        }
    }
    if buckets {
        for (i, p) in s.match_indices("bucket_name") {
            let t = &s[i + p.len()..];
            if let Some(t) = secrets::value(t.strip_prefix(['\'', '"']).unwrap_or(t))
                .and_then(|t| t.strip_prefix(['\'', '"']))
            {
                let n = bucket(t);
                if n >= 3
                    && !t.starts_with('-')
                    && !t[..n].ends_with('-')
                    && t[n..].starts_with(['\'', '"'])
                {
                    add(
                        "R2 bucket in an r2_buckets binding",
                        s.len() - t.len(),
                        n,
                        true,
                    )
                }
            }
        }
    }
}

pub fn text(body: &str, at: &str, terms: &[Term], offset: usize) -> Vec<Finding> {
    let mut out = Vec::new();
    let deny_active = fold::active(body, terms);
    let buckets = body.contains("r2_buckets");
    let personal = body.contains("/home/") || body.contains("Users");
    let r2_hint = buckets
        || body
            .as_bytes()
            .windows(2)
            .any(|v| matches!(v, [b'r' | b'R', b'2']))
        || body
            .as_bytes()
            .windows(7)
            .any(|v| v.eq_ignore_ascii_case(b"account"));
    let mut prev = "";
    let mut previous = Vec::new();
    for (i, line) in body.split('\n').enumerate() {
        let ln = offset + i + 1;
        secrets::scan(line, at, ln, &mut out);
        if line.len() > 20000 && line.encode_utf16().count() > 20000 {
            prev = "";
            previous.clear();
            continue;
        }
        // Narrow rules with a single byte pass. A literal "at" only
        // indicates obfuscation if preceded by an opening delimiter.
        let mut mail = false;
        let mut phone = false;
        let mut ip = false;
        let mut bracket = false;
        let bytes = line.as_bytes();
        for (i, &b) in bytes.iter().enumerate() {
            match b {
                b'@' => mail = true,
                b'%' => mail |= bytes[i..].starts_with(b"%40"),
                b'(' => {
                    phone = true;
                    bracket = true
                }
                b'+' => phone = true,
                b'[' | b'{' | b'<' => bracket = true,
                b'A' | b'a' if bracket => mail |= matches!(bytes.get(i + 1), Some(b'T' | b't')),
                b'.' if i > 0 => {
                    ip |= bytes[i - 1].is_ascii_digit()
                        && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)
                }
                _ => (),
            }
        }
        if mail {
            emails(line, at, ln, &mut out)
        }
        if ip {
            ips(line, at, ln, &mut out)
        }
        if phone {
            phones(line, at, ln, &mut out)
        }
        if personal && (line.contains("/home/") || line.contains("Users")) {
            paths(line, at, ln, &mut out)
        }
        if r2_hint && (buckets || line.contains(['2', '=', ':'])) {
            r2(line, at, ln, buckets, &mut out)
        }
        if !deny_active {
            continue;
        }
        let hits = fold::hits(line, terms);
        for &k in &hits {
            out.push(Finding::new("private-term", at, ln, terms[k].label.clone()))
        }
        if !prev.trim().is_empty() && !line.trim().is_empty() {
            for k in fold::joined(prev, line, terms) {
                if !hits.contains(&k) && !previous.contains(&k) {
                    out.push(Finding::new(
                        "private-term",
                        at,
                        ln,
                        format!("{} (split across lines)", terms[k].label),
                    ))
                }
            }
        }
        previous = hits;
        prev = line;
    }
    out
}

pub fn binary(bytes: &[u8], at: &str, terms: &[Term]) -> Vec<Finding> {
    let mut out = Vec::new();
    if terms.is_empty() {
        return out;
    }
    let mut seen = HashSet::new();
    for run in bytes
        .split(|b| !(32..=126).contains(b))
        .filter(|r| r.len() >= 4)
    {
        for k in fold::hits(str::from_utf8(run).unwrap_or_default(), terms) {
            if seen.insert(k) {
                out.push(Finding::new(
                    "private-term",
                    &format!("{at} (binary strings)"),
                    0,
                    terms[k].label.clone(),
                ))
            }
        }
    }
    out
}
