// Literal terms use substring search and Unicode boundaries. Regex policies
// compile to a bounded Thompson machine. Reject unsupported syntax.
use crate::fold::fold;
pub struct Term {
    pub label: String,
    matcher: Matcher,
}
enum Matcher {
    Plain(Vec<String>),
    Regex(Machine),
}
fn sep(c: char) -> bool {
    c.is_whitespace() || "_.-".contains(c)
}
impl Term {
    pub fn new(raw: &str, index: usize) -> Result<Self, String> {
        let label = format!("term#{index}");
        let slash = raw
            .strip_prefix('/')
            .and_then(|s| s.strip_suffix('/'))
            .filter(|s| !s.is_empty());
        let matcher = if slash.is_some() || raw.contains(|c| r"\[]()?*+|^{}$".contains(c)) {
            let src: String = slash
                .unwrap_or(raw)
                .chars()
                .map(|c| {
                    if c.is_ascii() {
                        c.to_string()
                    } else {
                        fold(&c.to_string())
                    }
                })
                .collect();
            let re = Machine::compile(&src).ok_or_else(|| format!("invalid regex deny {label}"))?;
            if re.find("").is_some() {
                return Err(format!("empty-matching regex deny {label}"));
            }
            Matcher::Regex(re)
        } else {
            let f = fold(raw);
            let parts: Vec<_> = f
                .split(sep)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if parts.is_empty() {
                return Err(format!("empty deny {label}"));
            }
            Matcher::Plain(parts)
        };
        Ok(Self { label, matcher })
    }
    fn find(&self, s: &str) -> Option<(usize, usize)> {
        match &self.matcher {
            Matcher::Regex(re) => re.find(s),
            Matcher::Plain(parts) => {
                let mut start = 0;
                while let Some(i) = s[start..].find(&parts[0]) {
                    let i = start + i;
                    start = i + s[i..].chars().next()?.len_utf8();
                    if s[..i].ends_with(char::is_alphanumeric) {
                        continue;
                    }
                    let mut tail = &s[i + parts[0].len()..];
                    let mut ok = true;
                    for p in &parts[1..] {
                        if let Some(t) = tail.trim_start_matches(sep).strip_prefix(p) {
                            tail = t
                        } else {
                            ok = false;
                            break;
                        }
                    }
                    if ok && !tail.starts_with(char::is_alphanumeric) {
                        return Some((i, s.len() - tail.len()));
                    }
                }
                None
            }
        }
    }
    pub fn matches(&self, s: &str) -> bool {
        self.find(s).is_some()
    }
    pub fn mask(&self, s: &str) -> String {
        let mut out = String::new();
        let mut tail = s;
        while let Some((i, j)) = self.find(tail) {
            if i == j {
                break;
            }
            out.push_str(&tail[..i]);
            out.push_str(&self.label);
            tail = &tail[j..];
        }
        out.push_str(tail);
        out
    }
}
#[derive(Clone)]
enum Test {
    Range(char, char),
    Group(char),
    Any,
    Class(bool, Vec<Test>),
}
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
impl Test {
    fn accepts(&self, c: char) -> bool {
        match self {
            Self::Range(a, b) => {
                (*a..=*b).contains(&c) || (*a..=*b).contains(&c.to_ascii_uppercase())
            }
            Self::Any => !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'),
            Self::Group(k) => {
                k.is_uppercase()
                    != match k.to_ascii_lowercase() {
                        's' => c.is_whitespace(),
                        'd' => c.is_ascii_digit(),
                        _ => word(c),
                    }
            }
            Self::Class(neg, tests) => *neg != tests.iter().any(|t| t.accepts(c)),
        }
    }
}
enum Expr {
    Char(Test),
    Assert(char),
    Seq(Vec<Expr>),
    Alt(Vec<Expr>),
    Repeat(Box<Expr>, usize, Option<usize>),
}
struct Parser {
    src: Vec<char>,
    i: usize,
}
impl Parser {
    fn next(&mut self) -> Option<char> {
        let c = *self.src.get(self.i)?;
        self.i += 1;
        Some(c)
    }
    fn eat(&mut self, c: char) -> bool {
        if self.src.get(self.i) == Some(&c) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn number(&mut self) -> Option<usize> {
        let mut n = 0;
        let start = self.i;
        while let Some(d) = self.src.get(self.i).and_then(|c| c.to_digit(10)) {
            n = n * 10 + d as usize;
            if n > 4096 {
                return None;
            }
            self.i += 1
        }
        (self.i > start).then_some(n)
    }
    fn unit(&mut self, c: char) -> Option<Test> {
        let c = if c == '\\' {
            match self.next()? {
                k @ ('s' | 'S' | 'w' | 'W' | 'd' | 'D') => return Some(Test::Group(k)),
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                k @ ('x' | 'u') => {
                    let mut v = 0;
                    for _ in 0..if k == 'x' { 2 } else { 4 } {
                        v = v * 16 + self.next()?.to_digit(16)?
                    }
                    char::from_u32(v)?
                }
                k if k.is_ascii_alphanumeric() => return None,
                k => k,
            }
        } else {
            c
        };
        Some(Test::Range(c, c))
    }
    fn class(&mut self) -> Option<Test> {
        let neg = self.eat('^');
        let mut tests = Vec::new();
        while !self.eat(']') {
            let c = self.next()?;
            let test = self.unit(c)?;
            if self.src.get(self.i + 1) != Some(&']') && self.eat('-') {
                let c = self.next()?;
                let (Test::Range(a, _), Test::Range(b, _)) = (test, self.unit(c)?) else {
                    return None;
                };
                if a > b {
                    return None;
                }
                tests.push(Test::Range(a, b))
            } else {
                tests.push(test)
            }
        }
        Some(Test::Class(neg, tests))
    }
    fn expr(&mut self, depth: usize) -> Option<Expr> {
        if depth > 48 {
            return None;
        }
        let mut branches = Vec::new();
        loop {
            let mut seq = Vec::new();
            while !matches!(self.src.get(self.i), None | Some(')' | '|')) {
                let c = self.next()?;
                let atom = match c {
                    '(' => {
                        if self.eat('?') && !self.eat(':') {
                            return None;
                        }
                        let e = self.expr(depth + 1)?;
                        if !self.eat(')') {
                            return None;
                        }
                        e
                    }
                    '[' => Expr::Char(self.class()?),
                    '^' | '$' => Expr::Assert(c),
                    '\\' if self.eat('b') => Expr::Assert('b'),
                    '\\' if self.eat('B') => Expr::Assert('B'),
                    '.' => Expr::Char(Test::Any),
                    '*' | '?' | '+' | '{' | '}' | ']' => return None,
                    _ => Expr::Char(self.unit(c)?),
                };
                let bounds = if self.eat('?') {
                    Some((0, Some(1)))
                } else if self.eat('+') {
                    Some((1, None))
                } else if self.eat('*') {
                    Some((0, None))
                } else if self.eat('{') {
                    let min = self.number()?;
                    let max = if self.eat(',') {
                        if self.src.get(self.i) == Some(&'}') {
                            None
                        } else {
                            Some(self.number()?)
                        }
                    } else {
                        Some(min)
                    };
                    if !self.eat('}') || max.is_some_and(|n| n < min) {
                        return None;
                    }
                    Some((min, max))
                } else {
                    None
                };
                seq.push(if let Some((min, max)) = bounds {
                    if matches!(atom, Expr::Assert(_)) {
                        return None;
                    }
                    self.eat('?');
                    Expr::Repeat(Box::new(atom), min, max)
                } else {
                    atom
                });
            }
            branches.push(Expr::Seq(seq));
            if !self.eat('|') {
                break;
            }
        }
        Some(Expr::Alt(branches))
    }
}
enum Op {
    Done,
    Char(Test, usize),
    Assert(char, usize),
    Split(usize, usize),
}
struct Machine {
    ops: Vec<Op>,
    start: usize,
}
impl Machine {
    fn compile(s: &str) -> Option<Self> {
        if s.len() > 8192 {
            return None;
        }
        let mut p = Parser {
            src: s.chars().collect(),
            i: 0,
        };
        let expr = p.expr(0)?;
        if p.i != p.src.len() {
            return None;
        }
        let mut m = Self {
            ops: vec![Op::Done],
            start: 0,
        };
        m.start = m.emit(&expr, 0, &mut 16384)?;
        Some(m)
    }
    fn push(&mut self, op: Op) -> usize {
        self.ops.push(op);
        self.ops.len() - 1
    }
    fn emit(&mut self, e: &Expr, mut end: usize, budget: &mut usize) -> Option<usize> {
        *budget = budget.checked_sub(1)?;
        Some(match e {
            Expr::Char(t) => self.push(Op::Char(t.clone(), end)),
            Expr::Assert(c) => self.push(Op::Assert(*c, end)),
            Expr::Alt(v) => {
                let mut start = self.emit(v.first()?, end, budget)?;
                for a in &v[1..] {
                    let b = self.emit(a, end, budget)?;
                    start = self.push(Op::Split(start, b))
                }
                start
            }
            Expr::Seq(v) => {
                for a in v.iter().rev() {
                    end = self.emit(a, end, budget)?
                }
                end
            }
            Expr::Repeat(a, min, max) => {
                if let Some(max) = max {
                    for _ in *min..*max {
                        let b = self.emit(a, end, budget)?;
                        end = self.push(Op::Split(b, end))
                    }
                } else {
                    let slot = self.push(Op::Done);
                    let b = self.emit(a, slot, budget)?;
                    self.ops[slot] = Op::Split(b, end);
                    end = slot
                }
                for _ in 0..*min {
                    end = self.emit(a, end, budget)?
                }
                end
            }
        })
    }
    fn find(&self, s: &str) -> Option<(usize, usize)> {
        let mut active = Vec::new();
        let mut next = Vec::new();
        let mut seen = vec![usize::MAX; self.ops.len()];
        let mut found = None;
        let mut prev = false;
        for (i, c) in s.char_indices().chain([(s.len(), '\0')]) {
            if found.is_none() {
                active.push((self.start, i))
            }
            active.reverse();
            while let Some((pc, start)) = active.pop() {
                if seen[pc] == i {
                    continue;
                }
                seen[pc] = i;
                match &self.ops[pc] {
                    Op::Done => {
                        found = Some((start, i));
                        active.clear()
                    }
                    Op::Char(t, n) => {
                        if i < s.len() && t.accepts(c) {
                            next.push((*n, start))
                        }
                    }
                    Op::Assert(a, n) => {
                        let pass = match a {
                            '^' => i == 0,
                            '$' => i == s.len(),
                            'b' => prev != word(c),
                            _ => prev == word(c),
                        };
                        if pass {
                            active.push((*n, start))
                        }
                    }
                    Op::Split(a, b) => {
                        active.push((*b, start));
                        active.push((*a, start))
                    }
                }
            }
            if found.is_some() && next.is_empty() {
                break;
            }
            prev = word(c);
            std::mem::swap(&mut active, &mut next);
        }
        found
    }
}
