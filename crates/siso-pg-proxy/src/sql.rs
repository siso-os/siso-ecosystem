// SPDX-License-Identifier: MIT
//! Conservative SQL subset for trusted test clients, not a SQL sandbox.
//! Only forward a statement once its complete batch has passed inspection.
use std::io::{Error, Result};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Plain,
    Begin,
    Commit,
    Rollback,
}

#[derive(Debug)]
pub struct Statement<'a> {
    pub sql: &'a str,
    pub kind: Kind,
}

fn classify(tokens: &[String]) -> Result<Kind> {
    use Kind::*;
    for token in tokens {
        if token.contains("PG_ADVISORY_")
            || token.contains("PG_TRY_ADVISORY_")
            || matches!(
                token.as_str(),
                "SET_CONFIG" | "PG_NOTIFY" | "NEXTVAL" | "SETVAL"
            )
        {
            return Err(Error::other(
                "session functions, advisory locks, notifications and sequence writes disabled",
            ));
        }
    }
    let words: Vec<_> = tokens.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["BEGIN"] | ["BEGIN", "WORK" | "TRANSACTION"] | ["START", "TRANSACTION"] => Ok(Begin),
        ["COMMIT" | "END"] | ["COMMIT" | "END", "WORK" | "TRANSACTION"] => Ok(Commit),
        ["ROLLBACK" | "ABORT"] | ["ROLLBACK" | "ABORT", "WORK" | "TRANSACTION"] => Ok(Rollback),
        [
            "BEGIN" | "START" | "COMMIT" | "END" | "ROLLBACK" | "ABORT" | "SAVEPOINT" | "RELEASE"
            | "PREPARE",
            ..,
        ] => Err(Error::other("unsupported transaction control")),
        [
            "SET" | "RESET" | "LISTEN" | "UNLISTEN" | "NOTIFY" | "DISCARD" | "DECLARE" | "COPY"
            | "DO" | "CALL" | "LOAD" | "EXECUTE" | "DEALLOCATE",
            ..,
        ] => Err(Error::other(
            "session state or unsupported command disabled",
        )),
        _ => Ok(Plain),
    }
}

pub fn batch(sql: &str) -> Result<Vec<Statement<'_>>> {
    let b = sql.as_bytes();
    let (mut start, mut i) = (0, 0);
    let mut tokens = Vec::new();
    let mut out = Vec::new();
    while i <= b.len() {
        let tail = &b[i..];
        if tail.is_empty() || tail[0] == b';' {
            if !tokens.is_empty() {
                out.push(Statement {
                    sql: &sql[start..i],
                    kind: classify(&tokens)?,
                });
                tokens.clear();
            }
            start = i + 1;
            i += 1;
        } else if tail.starts_with(b"--") {
            i += tail
                .iter()
                .position(|c| matches!(c, b'\n' | b'\r'))
                .unwrap_or(tail.len());
        } else if tail.starts_with(b"/*") {
            i += 2;
            let mut n = 1;
            while n > 0 {
                let rest = &b[i..];
                if rest.starts_with(b"/*") {
                    n += 1;
                    i += 2
                } else if rest.starts_with(b"*/") {
                    n -= 1;
                    i += 2
                } else if rest.is_empty() {
                    return Err(Error::other("unclosed comment"));
                } else {
                    i += 1
                }
            }
        } else if matches!(b[i], b'\'' | b'"') {
            let begin = i;
            let quote = b[i];
            i += 1;
            loop {
                let Some(&c) = b.get(i) else {
                    return Err(Error::other("unclosed quote"));
                };
                if c == b'\\' {
                    return Err(Error::other("escaped strings disabled"));
                }
                i += 1;
                if c == quote {
                    if b.get(i) != Some(&quote) {
                        break;
                    }
                    i += 1;
                }
            }
            tokens.push(if quote == b'"' {
                sql[begin + 1..i - 1].to_ascii_uppercase()
            } else {
                "?".into()
            });
        } else if b[i] == b'$' && !b.get(i + 1).is_some_and(u8::is_ascii_digit) {
            return Err(Error::other("dollar quoting disabled"));
        } else if b[i].is_ascii_whitespace() {
            i += 1
        } else if b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] >= 128 {
            let begin = i;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] >= 128) {
                i += 1
            }
            tokens.push(sql[begin..i].to_ascii_uppercase());
        } else {
            tokens.push("?".into());
            i += 1
        }
    }
    if out.is_empty() {
        out.push(Statement {
            sql: "",
            kind: Kind::Plain,
        })
    }
    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Action {
    pub kind: Kind,
    pub depth: usize,
}

impl Action {
    pub fn rewrite(self, sql: &str) -> String {
        let d = self.depth;
        match self.kind {
            Kind::Begin => format!("SAVEPOINT siso_tx_{}", d + 1),
            Kind::Commit if d == 0 => "DO 'BEGIN END'".into(),
            Kind::Commit => format!("RELEASE SAVEPOINT siso_tx_{d}"),
            Kind::Rollback if d == 0 => "ROLLBACK TO SAVEPOINT siso_slot".into(),
            Kind::Rollback => format!("ROLLBACK TO SAVEPOINT siso_tx_{d}"),
            Kind::Plain => sql.into(),
        }
    }
    pub fn completed(self, depth: &mut usize) -> Option<&'static [u8]> {
        match self.kind {
            Kind::Plain => None,
            Kind::Begin => {
                *depth += 1;
                Some(b"BEGIN\0")
            }
            Kind::Commit => {
                *depth = depth.saturating_sub(1);
                Some(b"COMMIT\0")
            }
            Kind::Rollback => {
                *depth = depth.saturating_sub(1);
                Some(b"ROLLBACK\0")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_translation() -> Result<()> {
        let mut depth = 0;
        let mut sent = Vec::new();
        for stmt in batch("BEGIN;start/**/transaction;rollback; end;abort")? {
            let action = Action {
                kind: stmt.kind,
                depth,
            };
            sent.push(action.rewrite(stmt.sql));
            action.completed(&mut depth);
        }
        assert_eq!(
            sent,
            [
                "SAVEPOINT siso_tx_1",
                "SAVEPOINT siso_tx_2",
                "ROLLBACK TO SAVEPOINT siso_tx_2",
                "RELEASE SAVEPOINT siso_tx_1",
                "ROLLBACK TO SAVEPOINT siso_slot"
            ]
        );
        assert_eq!(depth, 0);
        Ok(())
    }
    #[test]
    fn inspect_whole_batch() -> Result<()> {
        let stmts = batch("select 'a;''COMMIT'; /* /* ; */ */ --x\rCOMMIT WORK;")?;
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[1].kind, Kind::Commit);
        for sql in [
            "LISTEN x",
            "SELECT 1;NOTIFY x",
            "SET ROLE x",
            "/*x*/PREPARE TRANSACTION 'x'",
            "COMMIT AND CHAIN",
            "release siso_slot",
            "SELECT pg_catalog.\"pg_advisory_lock\"(1)",
            "SELECT pg_try_advisory_lock(1)",
            "select $$;end;$$",
        ] {
            assert!(batch(sql).is_err(), "{sql}")
        }
        Ok(())
    }
}
