use super::scanner::Finding;

pub fn redact(s: &str) -> String {
    let n = s.encode_utf16().count();
    format!(
        "{}…({n} chars)",
        s.chars().take((n / 4).min(4)).collect::<String>()
    )
}

pub fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn quoted(s: &str) -> &str {
    s.strip_prefix(['"', '\'']).unwrap_or(s)
}
pub fn value(s: &str) -> Option<&str> {
    Some(s.trim_start().strip_prefix([':', '='])?.trim_start())
}
fn run(s: &str, accept: impl Fn(u8) -> bool) -> &str {
    &s[..s.bytes().take_while(|&b| accept(b)).count()]
}
fn shape(s: &str) -> Option<(&'static str, &str)> {
    let url = |b| word(b) || b == b'-';
    let alnum = |b: u8| b.is_ascii_alphanumeric();
    let fixed = |prefix: usize, n: usize, test: fn(u8) -> bool| {
        let tail = s.get(prefix..)?;
        (tail.len() >= n
            && tail.as_bytes()[..n].iter().copied().all(test)
            && !tail.as_bytes().get(n).is_some_and(|&b| word(b)))
        .then_some(prefix + n)
    };
    let long = |prefix: usize, n: usize, test: fn(u8) -> bool| {
        let t = run(s.get(prefix..)?, test);
        (t.len() >= n).then_some(prefix + t.len())
    };
    let (what, n) = match s.as_bytes() {
        [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => {
            let n = long(4, 36, alnum)?;
            if n > 259 || s.as_bytes().get(n) == Some(&b'_') {
                return None;
            }
            ("a GitHub token", n)
        }
        _ if s.starts_with("github_pat_") => {
            let n = long(11, 60, word)?;
            if n > 266 {
                return None;
            }
            ("a GitHub token", n)
        }
        _ if s.starts_with("AKIA") || s.starts_with("ASIA") => (
            "an AWS access key id",
            fixed(4, 16, |b| b.is_ascii_uppercase() || b.is_ascii_digit())?,
        ),
        [
            b'x',
            b'o',
            b'x',
            b'a' | b'b' | b'p' | b'o' | b's' | b'r',
            b'-',
            ..,
        ] => (
            "a Slack token",
            long(5, 10, |b| b.is_ascii_alphanumeric() || b == b'-')?,
        ),
        _ if s.starts_with("sk_live_") || s.starts_with("rk_live_") => {
            ("a live Stripe key", long(8, 16, alnum)?)
        }
        _ if s.starts_with("AIza") => ("a Google API key", fixed(4, 35, url)?),
        _ if s.starts_with("npm_") => ("an npm token", fixed(4, 36, alnum)?),
        _ if s.starts_with("sk-ant-") => ("an Anthropic API key", long(7, 20, url)?),
        _ if s.starts_with("sk-") => {
            let t = run(s.strip_prefix("sk-proj-").unwrap_or(&s[3..]), alnum);
            if t.len() < 48 || !t[20..t.len() - 20].contains("T3BlbkFJ") {
                return None;
            }
            (
                "an OpenAI API key",
                if s.starts_with("sk-proj-") { 8 } else { 3 } + t.len(),
            )
        }
        _ if s.starts_with("eyJ") => {
            let a = long(3, 10, url)?;
            let b = long(a + 4, 10, url)?;
            if !s[a..].starts_with(".eyJ") || !s[b..].starts_with('.') {
                return None;
            }
            ("a JSON Web Token", long(b + 1, 10, url)?)
        }
        _ if s.starts_with("CF_API_") || s.starts_with("CLOUDFLARE_API_") => {
            let (_, t) = s.split_once("_API_")?;
            let v = quoted(value(
                t.strip_prefix("TOKEN").or_else(|| t.strip_prefix("KEY"))?,
            )?);
            ("a Cloudflare API token", long(s.len() - v.len(), 37, url)?)
        }
        _ => return None,
    };
    Some((what, &s[..n]))
}

fn assigned(s: &str) -> Option<&str> {
    let key = run(s.get(..15).unwrap_or(s), |b| word(b) || b == b'-');
    if !(5..=14).contains(&key.len()) {
        return None;
    }
    let key_lower = key.to_ascii_lowercase();
    if !matches!(
        key_lower.as_str(),
        "secret"
            | "token"
            | "passwd"
            | "password"
            | "apikey"
            | "api_key"
            | "api-key"
            | "clientsecret"
            | "client_secret"
            | "client-secret"
            | "accesskey"
            | "access_key"
            | "access-key"
            | "privatekey"
            | "private_key"
            | "private-key"
    ) {
        return None;
    }
    let t = value(quoted(&s[key.len()..]))?.strip_prefix(['\'', '"'])?;
    let n = t.find(['\'', '"'])?;
    let v = &t[..n];
    if n < 20
        || v.encode_utf16().count() < 20
        || v.contains(char::is_whitespace)
        || !v.bytes().any(|b| b.is_ascii_digit())
        || !v.bytes().any(|b| b.is_ascii_alphabetic())
    {
        return None;
    }
    let l = v.to_ascii_lowercase();
    if l.starts_with(['<', '%'])
        || l.starts_with("{{")
        || matches!(l.as_bytes(), [b'$', b'{' | b'_' | b'a'..=b'z', ..])
        || [
            "xxxxxx",
            "changeme",
            "example",
            "placeholder",
            "redacted",
            "dummy",
            "your_",
            "your-",
            "not-a-secret",
            "not_a_secret",
            "not_a-secret",
            "not-a_secret",
        ]
        .iter()
        .any(|p| l.contains(p))
    {
        return None;
    }
    let mut counts = std::collections::HashMap::new();
    for c in v.chars() {
        *counts.entry(c).or_insert(0usize) += 1
    }
    let len = v.encode_utf16().count() as f64;
    let entropy = counts
        .values()
        .map(|&n| {
            let p = n as f64 / len;
            -p * p.log2()
        })
        .sum::<f64>();
    (entropy >= 3.5).then_some(v)
}

pub fn scan(line: &str, at: &str, ln: usize, out: &mut Vec<Finding>) {
    if line.len() < 14 {
        return;
    }
    let mut hits = Vec::new();
    let mut literals = Vec::new();
    for (i, t) in line.match_indices("-----BEGIN ") {
        let rest = &line[i + t.len()..];
        let body = ["RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED ", "PGP "]
            .iter()
            .find_map(|p| rest.strip_prefix(p))
            .unwrap_or(rest);
        if let Some(k) = ["PRIVATE KEY-----", "PRIVATE KEY BLOCK-----"]
            .iter()
            .find(|p| body.starts_with(**p))
        {
            hits.push((
                i,
                "a private key block",
                &line[i..line.len() - body.len() + k.len()],
            ))
        }
    }
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if !matches!(
            b,
            b'g' | b'A'
                | b'x'
                | b's'
                | b'r'
                | b'n'
                | b'e'
                | b'C'
                | b'a'
                | b'S'
                | b't'
                | b'T'
                | b'p'
                | b'P'
                | b'c'
        ) || (i > 0 && word(bytes[i - 1]))
        {
            continue;
        }
        let t = &line[i..];
        if let Some((what, v)) = shape(t) {
            hits.push((i, what, v))
        }
        if matches!(b.to_ascii_lowercase(), b'a' | b's' | b't' | b'p' | b'c')
            && let Some(v) = assigned(t)
        {
            literals.push((i, v))
        }
    }
    let shapes = hits.len();
    let mut assigned_values = std::collections::HashSet::new();
    for (i, v) in literals {
        if !hits[..shapes].iter().any(|h| h.2.contains(v)) && assigned_values.insert(v) {
            hits.push((
                i,
                "a high-entropy literal assigned to a secret-named key",
                v,
            ))
        }
    }
    hits.sort_by_key(|h| h.0);
    for (_, what, v) in hits {
        out.push(Finding::new(
            "secret",
            at,
            ln,
            format!("{what} ({})", redact(v)),
        ))
    }
}
