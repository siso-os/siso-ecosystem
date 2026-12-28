// A group's contents are separate token streams. Only the outer stream owns
// statement terminators. Never expose a literal's contents as SQL keywords.
#[derive(Debug, PartialEq)]
pub enum Token<'a> {
    Word(&'a str),
    Quoted(&'a str),
    Literal,
    One,
    Symbol(char),
    Group(Vec<Token<'a>>),
    Array(Vec<Token<'a>>),
}
impl Token<'_> {
    pub fn is(&self, word: &str) -> bool {
        matches!(self, Self::Word(s) if s.eq_ignore_ascii_case(word))
    }
    pub fn ident(&self) -> Option<&str> {
        match self {
            Self::Word(s) | Self::Quoted(s) => Some(s),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub struct Marker {
    pub line: usize,
    pub rule: String,
    pub reason: String,
}

#[derive(Default)]
pub struct Lexed<'a> {
    pub statements: Vec<(usize, Vec<Token<'a>>)>,
    pub markers: Vec<Marker>,
    pub comments: Vec<usize>,
}

fn first(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c >= 128
}

struct Lexer<'a> {
    sql: &'a str,
    pos: usize,
    line: usize,
    line_start: usize,
    out: Lexed<'a>,
}
impl<'a> Lexer<'a> {
    fn bytes(&self) -> &[u8] {
        self.sql.as_bytes()
    }
    fn advance(&mut self, n: usize) {
        for i in self.pos..self.pos + n {
            if self.bytes()[i] == b'\n'
                || (self.bytes()[i] == b'\r' && self.bytes().get(i + 1) != Some(&b'\n'))
            {
                self.line += 1;
                self.line_start = i + 1;
            }
        }
        self.pos += n;
    }
    fn comment(&mut self) {
        let rest = &self.sql[self.pos + 2..];
        let body = rest.split_once(['\n', '\r']).map_or(rest, |(s, _)| s);
        if self.sql[self.line_start..self.pos].trim().is_empty() {
            self.out.comments.push(self.line);
        }
        if let Some(s) = body.trim_start().strip_prefix("sql-safety:") {
            let mut parts = s.split_whitespace();
            if parts.next() == Some("allow") {
                let rule = parts.next().unwrap_or_default();
                let reason = if rule.is_empty() {
                    ""
                } else {
                    s.trim_start()["allow".len()..].trim_start()[rule.len()..].trim()
                };
                self.out.markers.push(Marker {
                    line: self.line,
                    rule: rule.into(),
                    reason: reason.into(),
                });
            }
        }
        self.pos += body.len() + 2;
    }
    fn block(&mut self) -> Result<(), String> {
        let start = self.line;
        self.pos += 2;
        let mut depth = 1;
        while self.pos < self.sql.len() {
            match self.bytes().get(self.pos..self.pos + 2) {
                Some(b"/*") => {
                    depth += 1;
                    self.pos += 2;
                }
                Some(b"*/") => {
                    depth -= 1;
                    self.pos += 2;
                    if depth == 0 {
                        return Ok(());
                    }
                }
                _ => self.advance(1),
            }
        }
        Err(format!("line {start}: unclosed comment"))
    }
    fn quote(&mut self, escape: bool) -> Result<Token<'a>, String> {
        let start = self.line;
        let q = self.bytes()[self.pos];
        self.pos += 1;
        let from = self.pos;
        while let Some(&c) = self.bytes().get(self.pos) {
            self.advance(1);
            if c == q {
                if self.bytes().get(self.pos) == Some(&q) {
                    self.pos += 1;
                    continue;
                }
                let raw = &self.sql[from..self.pos - 1];
                return match (q, raw) {
                    (b'"', "") => Err(format!("line {start}: empty identifier")),
                    (b'"', _) => Ok(Token::Quoted(raw)),
                    (_, "1") => Ok(Token::One),
                    _ => Ok(Token::Literal),
                };
            }
            if escape && c == b'\\' && self.pos < self.sql.len() {
                self.advance(1);
            }
        }
        Err(format!("line {start}: unclosed quote"))
    }
    fn dollar(&mut self) -> Result<Token<'a>, String> {
        let start = self.pos;
        self.pos += 1;
        if self.bytes().get(self.pos).is_some_and(u8::is_ascii_digit) {
            while self.bytes().get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
            return Ok(Token::Literal);
        }
        while self
            .bytes()
            .get(self.pos)
            .is_some_and(|&c| first(c) || c.is_ascii_digit())
        {
            self.pos += 1;
        }
        if self.bytes().get(self.pos) != Some(&b'$') {
            return Err(format!("line {}: invalid dollar tag", self.line));
        }
        self.pos += 1;
        let tag = &self.sql[start..self.pos];
        let end = self.sql[self.pos..]
            .find(tag)
            .ok_or_else(|| format!("line {}: unclosed dollar quote", self.line))?;
        self.advance(end + tag.len());
        Ok(Token::Literal)
    }
    fn stream(&mut self, close: u8, depth: usize) -> Result<Vec<Token<'a>>, String> {
        if depth > 128 {
            return Err(format!("line {}: nesting limit", self.line));
        }
        let mut tokens = Vec::with_capacity(if depth == 0 { 16 } else { 4 });
        let mut start = 0;
        while let Some(&c) = self.bytes().get(self.pos) {
            let next = self.bytes().get(self.pos + 1).copied();
            match (c, next) {
                (b'-', Some(b'-')) => {
                    self.comment();
                    continue;
                }
                (b'/', Some(b'*')) => {
                    self.block()?;
                    continue;
                }
                (b';', _) if depth == 0 => {
                    if !tokens.is_empty() {
                        self.out.statements.push((
                            start,
                            std::mem::replace(&mut tokens, Vec::with_capacity(16)),
                        ));
                    }
                    self.pos += 1;
                    continue;
                }
                (b')' | b']' | b';', _) => {
                    if c != close {
                        return Err(format!("line {}: unexpected delimiter", self.line));
                    }
                    self.pos += 1;
                    return Ok(tokens);
                }
                _ if c.is_ascii_whitespace() => {
                    self.advance(1);
                    continue;
                }
                _ => {}
            }
            if tokens.is_empty() {
                start = self.line
            }
            let t = match (c, next) {
                (b'e' | b'E', Some(b'\'')) => {
                    self.pos += 1;
                    self.quote(true)?
                }
                (b'\'' | b'"', _) => self.quote(false)?,
                (b'$', _) => self.dollar()?,
                (b'(', _) => {
                    self.pos += 1;
                    Token::Group(self.stream(b')', depth + 1)?)
                }
                (b'[', _) => {
                    self.pos += 1;
                    Token::Array(self.stream(b']', depth + 1)?)
                }
                _ if first(c) => {
                    let from = self.pos;
                    self.pos += 1;
                    while self
                        .bytes()
                        .get(self.pos)
                        .is_some_and(|&b| first(b) || b.is_ascii_digit() || b == b'$')
                    {
                        self.pos += 1
                    }
                    Token::Word(&self.sql[from..self.pos])
                }
                _ if c.is_ascii_digit() => {
                    let from = self.pos;
                    while self.bytes().get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1
                    }
                    if &self.sql[from..self.pos] == "1" {
                        Token::One
                    } else {
                        Token::Literal
                    }
                }
                _ => {
                    self.pos += 1;
                    Token::Symbol(c as char)
                }
            };
            tokens.push(t);
        }
        if depth > 0 {
            return Err(format!("line {}: unclosed delimiter", self.line));
        }
        if !tokens.is_empty() {
            self.out.statements.push((start, tokens))
        }
        Ok(Vec::new())
    }
}

pub fn lex(sql: &str) -> Result<Lexed<'_>, String> {
    if sql.contains('\0') {
        return Err("NUL in input".into());
    }
    let sql = sql.trim_start_matches('\u{feff}');
    let mut lexer = Lexer {
        sql,
        pos: 0,
        line: 1,
        line_start: 0,
        out: Lexed::default(),
    };
    lexer.stream(0, 0)?;
    Ok(lexer.out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_and_quoted() {
        let out = lex(r#"/* /* ; */ ; */
SELECT "a"";", 'a'';', E'a\';', $t2$;
-- sql-safety: allow X ignored
$t2$, $$;$$;
-- sql-safety: allow Y accepted
SELECT $1;"#)
        .unwrap();
        assert_eq!(out.statements.len(), 2);
        assert_eq!(out.statements[1].0, 6);
        assert_eq!(out.markers.len(), 1);
        assert_eq!(out.markers[0].reason, "accepted");
    }
    #[test]
    fn damaged_input() {
        for s in [
            "/* /* */", "$a$ $$", "'", "E'\\'", "(", ")", "[)", "x\0", "(((;)))",
        ] {
            assert!(lex(s).is_err(), "{s}");
        }
    }
}
