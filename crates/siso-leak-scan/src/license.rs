use crate::scanner::Finding;
use std::collections::HashSet;

// Only object entries and strings matter for npm manifests. Validate and
// consume other JSON values too, so strings inside arrays cannot act as keys.
enum Json {
    Obj(Vec<(String, Json)>),
    Text(String),
    Other,
}
impl Json {
    fn entries(&self) -> &[(String, Self)] {
        if let Self::Obj(v) = self { v } else { &[] }
    }
    fn get(&self, name: &str) -> &Self {
        self.entries()
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map_or(&Self::Other, |p| &p.1)
    }
}
struct Parser<'a>(&'a str);
impl Parser<'_> {
    fn eat(&mut self, c: char) -> bool {
        self.0 = self.0.trim_start();
        if let Some(t) = self.0.strip_prefix(c) {
            self.0 = t;
            true
        } else {
            false
        }
    }
    fn hex(&mut self) -> Option<u16> {
        let v = u16::from_str_radix(self.0.get(..4)?, 16).ok()?;
        self.0 = &self.0[4..];
        Some(v)
    }
    fn string(&mut self) -> Option<String> {
        if !self.eat('"') {
            return None;
        }
        let mut out = String::new();
        loop {
            let i = self.0.find(['"', '\\'])?;
            if self.0[..i].bytes().any(|b| b < 32) {
                return None;
            }
            out.push_str(&self.0[..i]);
            let c = self.0.as_bytes()[i];
            self.0 = &self.0[i + 1..];
            if c == b'"' {
                return Some(out);
            }
            let k = self.0.chars().next()?;
            self.0 = &self.0[k.len_utf8()..];
            out.push(match k {
                '\\' | '/' | '"' => k,
                'b' => '\x08',
                'f' => '\x0c',
                't' => '\t',
                'n' => '\n',
                'r' => '\r',
                'u' => {
                    let h = self.hex()?;
                    if (0xd800..0xdc00).contains(&h) {
                        self.0 = self.0.strip_prefix("\\u")?;
                        char::decode_utf16([h, self.hex()?]).next()?.ok()?
                    } else {
                        char::from_u32(h as u32)?
                    }
                }
                _ => return None,
            })
        }
    }
    fn parse(&mut self, depth: u8) -> Option<Json> {
        if depth > 96 {
            return None;
        }
        if self.eat('{') {
            let mut v = Vec::new();
            if !self.eat('}') {
                loop {
                    let key = self.string()?;
                    if !self.eat(':') {
                        return None;
                    }
                    v.push((key, self.parse(depth + 1)?));
                    if self.eat('}') {
                        break;
                    }
                    if !self.eat(',') {
                        return None;
                    }
                }
            }
            return Some(Json::Obj(v));
        }
        if self.eat('[') {
            if !self.eat(']') {
                loop {
                    self.parse(depth + 1)?;
                    if self.eat(']') {
                        break;
                    }
                    if !self.eat(',') {
                        return None;
                    }
                }
            }
        } else if self.0.starts_with('"') {
            return Some(Json::Text(self.string()?));
        } else {
            let n = self
                .0
                .find(|c: char| c.is_whitespace() || ",]}".contains(c))
                .unwrap_or(self.0.len());
            if !matches!(&self.0[..n], "null" | "true" | "false")
                && self.0[..n].parse::<f64>().is_err()
            {
                return None;
            }
            self.0 = &self.0[n..]
        }
        Some(Json::Other)
    }
}
fn npm(s: &str, lock: bool, deps: &mut Vec<(String, String)>) {
    let mut parser = Parser(s);
    let Some(root) = parser.parse(0) else { return };
    if !parser.0.trim().is_empty() {
        return;
    }
    if lock {
        for (key, pkg) in root.get("packages").entries() {
            let name = key.rsplit("node_modules/").next().unwrap_or("");
            if name.is_empty() || !matches!(pkg, Json::Obj(_)) {
                continue;
            }
            let lic = if let Json::Text(l) = pkg.get("license") {
                l.clone()
            } else {
                String::new()
            };
            deps.push((format!("npm:{name}"), lic))
        }
    } else {
        for k in [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ] {
            for (name, _) in root.get(k).entries() {
                deps.push((format!("npm:{name}"), String::new()))
            }
        }
    }
}
fn docker(raw: &str, deps: &mut Vec<(String, String)>) {
    let r = raw.strip_prefix("docker://").unwrap_or(raw);
    let r = r.split("@sha256:").next().unwrap_or("");
    let r = r.strip_prefix("docker.io/").unwrap_or(r);
    let r = r.strip_prefix("library/").unwrap_or(r).to_lowercase();
    if let Some((name, tag)) = r.rsplit_once(':')
        && !tag.contains('/')
    {
        deps.push((format!("docker:{name}"), String::new()))
    }
    deps.push((format!("docker:{r}"), String::new()))
}
fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let s = line
        .strip_prefix('-')
        .unwrap_or(line)
        .trim_start()
        .strip_prefix(key)?
        .trim_start()
        .trim_start_matches(['\'', '"']);
    s.split(|c: char| c.is_whitespace() || "\"'#".contains(c))
        .next()
        .filter(|v| !v.is_empty())
}
fn deps(base: &str, s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if matches!(base, "package.json" | "package-lock.json") {
        npm(s, base == "package-lock.json", &mut out)
    } else if base == "go.mod" {
        for line in s.lines() {
            let mut parts = line.split_whitespace();
            let Some(mut p) = parts.next() else { continue };
            if p.eq_ignore_ascii_case("require") {
                p = parts.next().unwrap_or("")
            }
            if p.split_once('/').is_some_and(|(h, _)| h.contains('.'))
                && parts.next().is_some_and(|v| {
                    v.starts_with(['v', 'V']) && v.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
                })
            {
                out.push((format!("go:{}", p.to_lowercase()), String::new()))
            }
        }
    } else if base.starts_with("requirements") && base.ends_with(".txt") {
        for line in s.lines() {
            let p = line
                .trim_start()
                .split(|c: char| !c.is_ascii_alphanumeric() && !"._-".contains(c))
                .next()
                .unwrap_or("");
            if p.starts_with(|c: char| c.is_ascii_alphanumeric()) {
                out.push((format!("pip:{}", p.to_lowercase()), String::new()))
            }
        }
    } else if base.ends_with(".yml") || base.ends_with(".yaml") {
        for line in s.lines() {
            if let Some(r) = field(line.trim_start(), "image:") {
                docker(r, &mut out)
            }
        }
        for line in s.lines() {
            if let Some(r) = field(line.trim_start(), "uses:") {
                let v = r.split('@').next().unwrap_or("");
                if v.starts_with("docker://") {
                    docker(v, &mut out)
                } else if !v.starts_with("./") {
                    out.push((
                        format!(
                            "action:{}",
                            v.split('/')
                                .take(2)
                                .collect::<Vec<_>>()
                                .join("/")
                                .to_lowercase()
                        ),
                        String::new(),
                    ))
                }
            }
        }
        for t in s.split("github.com/").skip(1) {
            let Some((owner, p)) = t.split_once('/') else {
                continue;
            };
            let valid = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
            let repo = p.split(|c| !valid(c)).next().unwrap_or("");
            if !owner.is_empty()
                && owner.chars().all(valid)
                && !repo.is_empty()
                && p[repo.len()..]
                    .chars()
                    .next()
                    .is_none_or(|c| c.is_whitespace() || "\"'/@#".contains(c))
            {
                out.push((
                    format!("git:{owner}/{}", repo.strip_suffix(".git").unwrap_or(repo))
                        .to_lowercase(),
                    String::new(),
                ))
            }
        }
    } else if base.contains("Dockerfile") || base.ends_with(".dockerfile") {
        for line in s.lines() {
            let mut parts = line.split_whitespace();
            if parts.next().is_some_and(|v| v.eq_ignore_ascii_case("from"))
                && let Some(r) = parts.find(|v| !v.starts_with("--platform="))
            {
                docker(r, &mut out)
            }
        }
    }
    out
}
fn glob(g: &str, v: &str) -> bool {
    if let Some((a, b)) = g.split_once('*') {
        v.starts_with(a) && v.ends_with(b) && v.len() >= a.len() + b.len()
    } else {
        g == v
    }
}
fn denied(license: &str) -> bool {
    let l = license.to_ascii_lowercase();
    l.char_indices().any(|(i, _)| {
        (i == 0 || !crate::secrets::word(l.as_bytes()[i - 1]))
            && [
                "agpl",
                "sspl",
                "busl",
                "bsl-1.1",
                "fsl-",
                "fcl-",
                "elastic-2.0",
                "polyform",
                "cc-by-nc",
                "cc-by-nd",
                "commons-clause",
            ]
            .iter()
            .any(|p| l[i..].starts_with(p))
    })
}
pub fn scan(path: &str, s: &str, out: &mut Vec<Finding>) -> bool {
    if path.split('/').any(|p| p == "node_modules") {
        return false;
    }
    let deps = deps(path.rsplit('/').next().unwrap_or(""), s);
    let mut seen = HashSet::new();
    for (dep, license) in &deps {
        let name = dep.to_lowercase();
        let trap = include_str!("traps.tsv").lines().find_map(|row| {
            let mut cols = row.split('\t');
            let fields = (cols.next()?, cols.next()?, cols.next()?);
            cols.any(|g| glob(g, &name)).then_some(fields)
        });
        if let Some((id, lic, kind)) = trap {
            if seen.insert(id) {
                out.push(Finding::new(
                    "license",
                    path,
                    0,
                    format!("{dep} is {lic} ({kind}, trap {id})"),
                ))
            }
        } else if denied(license) {
            out.push(Finding::new(
                "license",
                path,
                0,
                format!("{dep} is {license}"),
            ))
        }
    }
    !deps.is_empty()
}
