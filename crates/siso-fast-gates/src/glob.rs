//! Exact parity path-glob matcher matching `packages/gates/v2/source.ts` and `packages/knowledge/docgc/scope.ts`.
//!
//! Supported syntax:
//! - `**/` matches zero or more directory segments
//! - `**` matches any sequence of characters (including `/`)
//! - `*` matches any sequence of characters within a single segment (no `/`)
//! - `?` matches any single character other than `/`
//! - All other characters match literally.

#[derive(Debug, Clone)]
pub struct Glob {
    raw: String,
    kind: GlobKind,
}

#[derive(Debug, Clone)]
enum GlobKind {
    /// Exact path match (no `*` or `?`).
    Exact(String),
    /// `<dir>/**` (no wildcards in `<dir>`).
    PrefixDir(String),
    /// `**/<seg>/**` (single segment name, no wildcards).
    AnySegmentDir { prefix: String, infix: String },
    /// General glob DP matcher.
    General(Vec<Token>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    /// Matches zero or more directory prefixes (`(?:.*/)?`).
    AnyDirs,
    /// Matches any characters including `/` (`.*`).
    AnyChars,
    /// Matches any characters except `/` (`[^/]*`).
    SegStar,
    /// Matches any single byte/char except `/` (`[^/]`).
    SegAny,
    /// Literal UTF-8 character.
    Literal(char),
}

fn has_wild(s: &str) -> bool {
    s.contains('*') || s.contains('?')
}

impl Glob {
    #[must_use]
    pub fn new(pattern: &str) -> Self {
        let kind = if !has_wild(pattern) {
            GlobKind::Exact(pattern.to_owned())
        } else if let Some(prefix) = pattern.strip_suffix("/**")
            && !prefix.is_empty()
            && !has_wild(prefix)
        {
            GlobKind::PrefixDir(format!("{prefix}/"))
        } else if let Some(inner) = pattern
            .strip_prefix("**/")
            .and_then(|s| s.strip_suffix("/**"))
            && !inner.is_empty()
            && !has_wild(inner)
        {
            GlobKind::AnySegmentDir {
                prefix: format!("{inner}/"),
                infix: format!("/{inner}/"),
            }
        } else {
            let chars: Vec<char> = pattern.chars().collect();
            let mut tokens = Vec::with_capacity(chars.len());
            let mut i = 0;
            while i < chars.len() {
                let c = chars[i];
                if c == '*' && chars.get(i + 1) == Some(&'*') {
                    if chars.get(i + 2) == Some(&'/') {
                        if !matches!(tokens.last(), Some(Token::AnyDirs | Token::AnyChars)) {
                            tokens.push(Token::AnyDirs);
                        }
                        i += 3;
                    } else {
                        if !matches!(tokens.last(), Some(Token::AnyChars)) {
                            tokens.push(Token::AnyChars);
                        }
                        i += 2;
                    }
                } else if c == '*' {
                    if !matches!(tokens.last(), Some(Token::SegStar)) {
                        tokens.push(Token::SegStar);
                    }
                    i += 1;
                } else if c == '?' {
                    tokens.push(Token::SegAny);
                    i += 1;
                } else {
                    tokens.push(Token::Literal(c));
                    i += 1;
                }
            }
            GlobKind::General(tokens)
        };
        Self {
            raw: pattern.to_owned(),
            kind,
        }
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.raw
    }

    #[must_use]
    pub fn is_match(&self, path: &str) -> bool {
        let tokens = match &self.kind {
            GlobKind::Exact(s) => return path == s,
            GlobKind::PrefixDir(prefix) => return path.starts_with(prefix.as_str()),
            GlobKind::AnySegmentDir { prefix, infix } => {
                return path.starts_with(prefix.as_str()) || path.contains(infix.as_str());
            }
            GlobKind::General(t) => t,
        };

        let text: Vec<char> = path.chars().collect();
        let n = text.len();

        // Standard O(M * N) DP table flattened for tiny patterns; zero recursion/backtracking blowup.
        let mut dp = vec![false; n + 1];
        let mut next = vec![false; n + 1];
        dp[0] = true;

        for tok in tokens {
            next.fill(false);
            match *tok {
                Token::AnyDirs => {
                    // Matches empty string OR anything ending in '/' from any reachable start.
                    let mut active = false;
                    for j in 0..=n {
                        if dp[j] {
                            next[j] = true;
                            active = true;
                        }
                        if active && j < n && text[j] == '/' {
                            next[j + 1] = true;
                        }
                    }
                }
                Token::AnyChars => {
                    let mut active = false;
                    for j in 0..=n {
                        if dp[j] {
                            active = true;
                        }
                        if active {
                            next[j] = true;
                        }
                    }
                }
                Token::SegStar => {
                    let mut active = false;
                    for j in 0..=n {
                        if dp[j] {
                            active = true;
                        }
                        if active {
                            next[j] = true;
                        }
                        if j < n && text[j] == '/' {
                            active = false;
                        }
                    }
                }
                Token::SegAny => {
                    for j in 0..n {
                        if dp[j] && text[j] != '/' {
                            next[j + 1] = true;
                        }
                    }
                }
                Token::Literal(ch) => {
                    for j in 0..n {
                        if dp[j] && text[j] == ch {
                            next[j + 1] = true;
                        }
                    }
                }
            }
            std::mem::swap(&mut dp, &mut next);
        }

        dp[n]
    }
}

#[cfg(test)]
mod tests {
    use super::Glob;

    #[test]
    fn matches_doc_gc_and_exclude_globs() {
        assert!(Glob::new("**/*HANDOVER*.md").is_match("docs/HANDOVER.md"));
        assert!(Glob::new("**/*HANDOVER*.md").is_match("HANDOVER.md"));
        assert!(Glob::new("docs/adr/*.md").is_match("docs/adr/0045-test.md"));
        assert!(!Glob::new("docs/adr/*.md").is_match("docs/adr/sub/0045.md"));
        assert!(Glob::new("**/AGENTS.md").is_match("AGENTS.md"));
        assert!(Glob::new("**/AGENTS.md").is_match("a/b/AGENTS.md"));
        assert!(Glob::new("**/fixtures/**").is_match("fixtures/a.ts"));
        assert!(Glob::new("**/fixtures/**").is_match("examples/x/fixtures/a/b.ts"));
        assert!(Glob::new("examples/**/inbox/**/*.md").is_match("examples/inbox/note.md"));
        assert!(Glob::new("examples/**/inbox/**/*.md").is_match("examples/a/b/inbox/c/note.md"));
    }
}
