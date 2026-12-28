use std::borrow::Cow;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SqlTokenKind<'a> {
    Word(&'a str),
    QuotedIdent(Cow<'a, str>),
    StringLit,
    DollarString,
    LParen,
    RParen,
    Comma,
    Semi,
    Dot,
    Other(u8),
}

#[derive(Debug, Clone)]
pub struct SqlToken<'a> {
    pub kind: SqlTokenKind<'a>,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowPragma {
    pub line: usize,
    pub rule: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct SqlLexResult<'a> {
    pub tokens: Vec<SqlToken<'a>>,
    pub pragmas: Vec<AllowPragma>,
}

/// Normalizes an SQL identifier: trims quotes if present and lowercases ASCII.
pub fn normalize_ident(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    trimmed.to_ascii_lowercase()
}

/// Canonical table/relation name: strips `public.` schema prefix, preserves non-public schemas.
pub fn canonical_relation(schema: Option<&str>, name: &str) -> String {
    let n = normalize_ident(name);
    match schema {
        Some(s) => {
            let ns = normalize_ident(s);
            if ns.is_empty() || ns == "public" {
                n
            } else {
                format!("{ns}.{n}")
            }
        }
        None => n,
    }
}

/// Parses inline pragma comments of the form:
///   -- sql-safety: allow <rule> <reason>
///   -- seam-xray: allow <rule> <reason>
///   // sql-safety: allow <rule> <reason>
///   // seam-xray: allow <rule> <reason>
pub fn parse_allow_pragma(comment_body: &str, line: usize) -> Option<AllowPragma> {
    let trimmed = comment_body.trim();
    let rest = if let Some(r) = strip_ascii_prefix_ci(trimmed, "sql-safety:") {
        r
    } else if let Some(r) = strip_ascii_prefix_ci(trimmed, "seam-xray:") {
        r
    } else {
        return None;
    };
    let rest = rest.trim_start();
    let rest = strip_ascii_prefix_ci(rest, "allow")?;
    if !rest.starts_with(|c: char| c.is_ascii_whitespace()) {
        return None;
    }
    let rest = rest.trim_start();
    let mut parts = rest.splitn(2, |c: char| c.is_ascii_whitespace());
    let rule = parts.next()?.trim();
    if rule.is_empty() {
        return None;
    }
    let reason = parts.next().unwrap_or("").trim();
    Some(AllowPragma {
        line,
        rule: rule.to_ascii_lowercase(),
        reason: reason.to_string(),
    })
}

fn strip_ascii_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() < prefix.len() {
        return None;
    }
    let (head, tail) = s.split_at(prefix.len());
    if head.eq_ignore_ascii_case(prefix) {
        Some(tail)
    } else {
        None
    }
}

/// Real PostgreSQL lexical scanner: respects `--` line comments, nested `/* */` block comments,
/// single-quoted strings (`''` and `E'\''`), double-quoted identifiers (`""`), and `$tag$...$tag$` dollar-quoted bodies.
pub fn tokenize_sql<'a>(src: &'a str, base_line: usize) -> SqlLexResult<'a> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut tokens = Vec::with_capacity(n / 8 + 8);
    let mut pragmas = Vec::new();
    let mut i = 0usize;
    let mut line = base_line;

    while i < n {
        let b = bytes[i];
        match b {
            b' ' | b'\t' | b'\r' => {
                i += 1;
            }
            b'\n' => {
                line += 1;
                i += 1;
            }
            b'-' if i + 1 < n && bytes[i + 1] == b'-' => {
                let comment_start = i + 2;
                i += 2;
                while i < n && bytes[i] != b'\n' {
                    i += 1;
                }
                if let Some(p) = parse_allow_pragma(&src[comment_start..i], line) {
                    pragmas.push(p);
                }
            }
            b'/' if i + 1 < n && bytes[i + 1] == b'*' => {
                let start_line = line;
                let comment_start = i + 2;
                i += 2;
                let mut depth = 1usize;
                while i < n && depth > 0 {
                    if bytes[i] == b'\n' {
                        line += 1;
                        i += 1;
                    } else if i + 1 < n && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < n && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                let comment_end = if depth == 0 && i >= 2 { i - 2 } else { i };
                if comment_end > comment_start {
                    if let Some(p) = parse_allow_pragma(&src[comment_start..comment_end], start_line)
                    {
                        pragmas.push(p);
                    }
                }
            }
            b'\'' => {
                let start_line = line;
                i += 1;
                while i < n {
                    if bytes[i] == b'\n' {
                        line += 1;
                        i += 1;
                    } else if bytes[i] == b'\'' {
                        if i + 1 < n && bytes[i + 1] == b'\'' {
                            i += 2;
                        } else {
                            i += 1;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                tokens.push(SqlToken {
                    kind: SqlTokenKind::StringLit,
                    line: start_line,
                });
            }
            b'E' | b'e' if i + 1 < n && bytes[i + 1] == b'\'' => {
                // Postgres C-style escape string E'...'
                let start_line = line;
                i += 2;
                while i < n {
                    if bytes[i] == b'\n' {
                        line += 1;
                        i += 1;
                    } else if bytes[i] == b'\\' && i + 1 < n {
                        if bytes[i + 1] == b'\n' {
                            line += 1;
                        }
                        i += 2;
                    } else if bytes[i] == b'\'' {
                        if i + 1 < n && bytes[i + 1] == b'\'' {
                            i += 2;
                        } else {
                            i += 1;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                tokens.push(SqlToken {
                    kind: SqlTokenKind::StringLit,
                    line: start_line,
                });
            }
            b'"' => {
                let start_line = line;
                i += 1;
                let content_start = i;
                let mut has_escape = false;
                while i < n {
                    if bytes[i] == b'\n' {
                        line += 1;
                        i += 1;
                    } else if bytes[i] == b'"' {
                        if i + 1 < n && bytes[i + 1] == b'"' {
                            has_escape = true;
                            i += 2;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                let content_end = i;
                if i < n && bytes[i] == b'"' {
                    i += 1;
                }
                let ident = if has_escape {
                    Cow::Owned(src[content_start..content_end].replace("\"\"", "\""))
                } else {
                    Cow::Borrowed(&src[content_start..content_end])
                };
                tokens.push(SqlToken {
                    kind: SqlTokenKind::QuotedIdent(ident),
                    line: start_line,
                });
            }
            b'$' => {
                // Check for dollar-quoted string $tag$...$tag$ (tag cannot start with digit)
                if let Some(tag_end) = match_dollar_tag(bytes, i) {
                    let start_line = line;
                    let tag = &bytes[i..=tag_end];
                    i = tag_end + 1;
                    while i < n {
                        if bytes[i] == b'\n' {
                            line += 1;
                            i += 1;
                        } else if bytes[i] == b'$'
                            && i + tag.len() <= n
                            && &bytes[i..i + tag.len()] == tag
                        {
                            i += tag.len();
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    tokens.push(SqlToken {
                        kind: SqlTokenKind::DollarString,
                        line: start_line,
                    });
                } else {
                    tokens.push(SqlToken {
                        kind: SqlTokenKind::Other(b'$'),
                        line,
                    });
                    i += 1;
                }
            }
            b'(' => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::LParen,
                    line,
                });
                i += 1;
            }
            b')' => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::RParen,
                    line,
                });
                i += 1;
            }
            b',' => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::Comma,
                    line,
                });
                i += 1;
            }
            b';' => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::Semi,
                    line,
                });
                i += 1;
            }
            b'.' => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::Dot,
                    line,
                });
                i += 1;
            }
            b'A'..=b'Z' | b'a'..=b'z' | b'_' => {
                let start = i;
                i += 1;
                while i < n
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
                {
                    i += 1;
                }
                tokens.push(SqlToken {
                    kind: SqlTokenKind::Word(&src[start..i]),
                    line,
                });
            }
            other => {
                tokens.push(SqlToken {
                    kind: SqlTokenKind::Other(other),
                    line,
                });
                i += 1;
            }
        }
    }

    SqlLexResult { tokens, pragmas }
}

fn match_dollar_tag(bytes: &[u8], start: usize) -> Option<usize> {
    let n = bytes.len();
    if start + 1 >= n || bytes[start] != b'$' {
        return None;
    }
    if bytes[start + 1] == b'$' {
        return Some(start + 1);
    }
    if !(bytes[start + 1].is_ascii_alphabetic() || bytes[start + 1] == b'_') {
        return None;
    }
    let mut j = start + 2;
    let limit = n.min(start + 64);
    while j < limit {
        let c = bytes[j];
        if c == b'$' {
            return Some(j);
        }
        if !(c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
        j += 1;
    }
    None
}

impl<'a> SqlToken<'a> {
    pub fn is_word(&self, kw: &str) -> bool {
        matches!(self.kind, SqlTokenKind::Word(w) if w.eq_ignore_ascii_case(kw))
    }

    pub fn ident_str(&self) -> Option<&str> {
        match &self.kind {
            SqlTokenKind::Word(w) => Some(w),
            SqlTokenKind::QuotedIdent(q) => Some(q.as_ref()),
            _ => None,
        }
    }
}

/// Parse an optionally schema-qualified name `[schema.]name` starting at `idx`.
/// Returns `(canonical_name, next_idx)`.
pub fn parse_qualified_name(tokens: &[SqlToken<'_>], idx: usize) -> Option<(String, usize)> {
    let first = tokens.get(idx)?.ident_str()?;
    if matches!(tokens.get(idx + 1).map(|t| &t.kind), Some(SqlTokenKind::Dot)) {
        if let Some(second) = tokens.get(idx + 2).and_then(SqlToken::ident_str) {
            return Some((canonical_relation(Some(first), second), idx + 3));
        }
    }
    Some((canonical_relation(None, first), idx + 1))
}

#[derive(Debug, Clone)]
pub enum SqlDdlEvent {
    CreateTable {
        name: String,
        line: usize,
        columns: Vec<String>,
    },
    CreateView {
        name: String,
        line: usize,
        materialized: bool,
    },
    CreateFunction {
        name: String,
        line: usize,
    },
    CreateTrigger {
        name: String,
        table: String,
        line: usize,
    },
    DropTable {
        name: String,
    },
    DropView {
        name: String,
        materialized: bool,
    },
    DropFunction {
        name: String,
    },
    DropTrigger {
        name: String,
        table: String,
    },
    RenameTable {
        old_name: String,
        new_name: String,
    },
    SetRls {
        table: String,
        enabled: bool,
    },
    AddColumn {
        table: String,
        column: String,
    },
    DropColumn {
        table: String,
        column: String,
    },
    RenameColumn {
        table: String,
        old_col: String,
        new_col: String,
    },
}

#[derive(Debug, Clone)]
pub struct ParsedSqlFile {
    pub path: String,
    pub statements: usize,
    pub events: Vec<SqlDdlEvent>,
    pub pragmas: Vec<AllowPragma>,
}

/// Parses a single SQL migration file into DDL events (runs safely in parallel across files).
pub fn parse_sql_file(path: String, src: &str) -> ParsedSqlFile {
    let lex = tokenize_sql(src, 1);
    let mut events = Vec::new();
    let mut statements = 0usize;

    let mut stmt_start = 0usize;
    let total = lex.tokens.len();
    for idx in 0..=total {
        let is_end = idx == total || matches!(lex.tokens[idx].kind, SqlTokenKind::Semi);
        if is_end {
            if idx > stmt_start {
                statements += 1;
                parse_statement(&lex.tokens[stmt_start..idx], &mut events);
            }
            stmt_start = idx + 1;
        }
    }

    ParsedSqlFile {
        path,
        statements,
        events,
        pragmas: lex.pragmas,
    }
}

fn parse_statement(stmt: &[SqlToken<'_>], events: &mut Vec<SqlDdlEvent>) {
    if stmt.is_empty() {
        return;
    }
    if stmt[0].is_word("CREATE") {
        parse_create(stmt, events);
    } else if stmt[0].is_word("DROP") {
        parse_drop(stmt, events);
    } else if stmt[0].is_word("ALTER") {
        parse_alter(stmt, events);
    }
}

fn skip_if_not_exists(stmt: &[SqlToken<'_>], mut i: usize) -> usize {
    if stmt.get(i).is_some_and(|t| t.is_word("IF"))
        && stmt.get(i + 1).is_some_and(|t| t.is_word("NOT"))
        && stmt.get(i + 2).is_some_and(|t| t.is_word("EXISTS"))
    {
        i += 3;
    }
    i
}

fn skip_if_exists(stmt: &[SqlToken<'_>], mut i: usize) -> usize {
    if stmt.get(i).is_some_and(|t| t.is_word("IF"))
        && stmt.get(i + 1).is_some_and(|t| t.is_word("EXISTS"))
    {
        i += 2;
    }
    i
}

fn parse_create(stmt: &[SqlToken<'_>], events: &mut Vec<SqlDdlEvent>) {
    let line = stmt[0].line;
    let mut i = 1usize;

    // Optional OR REPLACE
    if stmt.get(i).is_some_and(|t| t.is_word("OR"))
        && stmt.get(i + 1).is_some_and(|t| t.is_word("REPLACE"))
    {
        i += 2;
    }

    // Optional modifiers
    let mut materialized = false;
    while let Some(tok) = stmt.get(i) {
        if tok.is_word("TEMP")
            || tok.is_word("TEMPORARY")
            || tok.is_word("UNLOGGED")
            || tok.is_word("GLOBAL")
            || tok.is_word("LOCAL")
            || tok.is_word("RECURSIVE")
            || tok.is_word("CONSTRAINT")
        {
            i += 1;
        } else if tok.is_word("MATERIALIZED") {
            materialized = true;
            i += 1;
        } else {
            break;
        }
    }

    let Some(kind_tok) = stmt.get(i) else {
        return;
    };

    if kind_tok.is_word("TABLE") {
        i = skip_if_not_exists(stmt, i + 1);
        if let Some((name, next)) = parse_qualified_name(stmt, i) {
            let columns = extract_table_columns(stmt, next);
            events.push(SqlDdlEvent::CreateTable {
                name,
                line,
                columns,
            });
        }
    } else if kind_tok.is_word("VIEW") {
        i = skip_if_not_exists(stmt, i + 1);
        if let Some((name, _)) = parse_qualified_name(stmt, i) {
            events.push(SqlDdlEvent::CreateView {
                name,
                line,
                materialized,
            });
        }
    } else if kind_tok.is_word("FUNCTION") || kind_tok.is_word("PROCEDURE") {
        if let Some((name, _)) = parse_qualified_name(stmt, i + 1) {
            events.push(SqlDdlEvent::CreateFunction { name, line });
        }
    } else if kind_tok.is_word("TRIGGER") {
        if let Some((trg_name, mut j)) = parse_qualified_name(stmt, i + 1) {
            // Find `ON <table>` before FOR/EXECUTE
            while j < stmt.len() {
                if stmt[j].is_word("ON") {
                    if let Some((table, _)) = parse_qualified_name(stmt, j + 1) {
                        events.push(SqlDdlEvent::CreateTrigger {
                            name: trg_name,
                            table,
                            line,
                        });
                    }
                    break;
                }
                j += 1;
            }
        }
    }
}

fn extract_table_columns(stmt: &[SqlToken<'_>], start: usize) -> Vec<String> {
    let mut cols = Vec::new();
    // Only extract columns if `(` immediately follows table name (not AS SELECT / PARTITION OF)
    if !matches!(stmt.get(start).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
        return cols;
    }

    let mut depth = 0usize;
    let mut elem_start = start + 1;
    let mut i = start;
    while i < stmt.len() {
        match stmt[i].kind {
            SqlTokenKind::LParen => {
                depth += 1;
            }
            SqlTokenKind::RParen => {
                if depth == 1 {
                    if let Some(col) = parse_column_name(&stmt[elem_start..i]) {
                        if !cols.contains(&col) {
                            cols.push(col);
                        }
                    }
                    break;
                }
                depth = depth.saturating_sub(1);
            }
            SqlTokenKind::Comma if depth == 1 => {
                if let Some(col) = parse_column_name(&stmt[elem_start..i]) {
                    if !cols.contains(&col) {
                        cols.push(col);
                    }
                }
                elem_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    cols
}

fn parse_column_name(elem: &[SqlToken<'_>]) -> Option<String> {
    let first = elem.first()?;
    // Skip table-level constraints and LIKE clauses
    if matches!(
        first.kind,
        SqlTokenKind::Word(w)
            if w.eq_ignore_ascii_case("CONSTRAINT")
                || w.eq_ignore_ascii_case("PRIMARY")
                || w.eq_ignore_ascii_case("UNIQUE")
                || w.eq_ignore_ascii_case("FOREIGN")
                || w.eq_ignore_ascii_case("CHECK")
                || w.eq_ignore_ascii_case("EXCLUDE")
                || w.eq_ignore_ascii_case("LIKE")
                || w.eq_ignore_ascii_case("PERIOD")
    ) {
        return None;
    }
    // Must have at least a column name and a type token
    if elem.len() < 2 {
        return None;
    }
    first.ident_str().map(normalize_ident)
}

fn parse_drop(stmt: &[SqlToken<'_>], events: &mut Vec<SqlDdlEvent>) {
    let mut i = 1usize;
    let mut materialized = false;
    if stmt.get(i).is_some_and(|t| t.is_word("MATERIALIZED")) {
        materialized = true;
        i += 1;
    }
    let Some(kind_tok) = stmt.get(i) else {
        return;
    };

    if kind_tok.is_word("TABLE") {
        i = skip_if_exists(stmt, i + 1);
        while let Some((name, next)) = parse_qualified_name(stmt, i) {
            events.push(SqlDdlEvent::DropTable { name });
            if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::Comma)) {
                i = next + 1;
            } else {
                break;
            }
        }
    } else if kind_tok.is_word("VIEW") {
        i = skip_if_exists(stmt, i + 1);
        while let Some((name, next)) = parse_qualified_name(stmt, i) {
            events.push(SqlDdlEvent::DropView { name, materialized });
            if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::Comma)) {
                i = next + 1;
            } else {
                break;
            }
        }
    } else if kind_tok.is_word("FUNCTION") || kind_tok.is_word("PROCEDURE") {
        i = skip_if_exists(stmt, i + 1);
        if let Some((name, _)) = parse_qualified_name(stmt, i) {
            events.push(SqlDdlEvent::DropFunction { name });
        }
    } else if kind_tok.is_word("TRIGGER") {
        i = skip_if_exists(stmt, i + 1);
        if let Some((trg_name, mut j)) = parse_qualified_name(stmt, i) {
            while j < stmt.len() {
                if stmt[j].is_word("ON") {
                    if let Some((table, _)) = parse_qualified_name(stmt, j + 1) {
                        events.push(SqlDdlEvent::DropTrigger {
                            name: trg_name,
                            table,
                        });
                    }
                    break;
                }
                j += 1;
            }
        }
    }
}

fn parse_alter(stmt: &[SqlToken<'_>], events: &mut Vec<SqlDdlEvent>) {
    if !stmt.get(1).is_some_and(|t| t.is_word("TABLE")) {
        return;
    }
    let mut i = skip_if_exists(stmt, 2);
    if stmt.get(i).is_some_and(|t| t.is_word("ONLY")) {
        i += 1;
    }
    let Some((table, action_start)) = parse_qualified_name(stmt, i) else {
        return;
    };
    if action_start >= stmt.len() {
        return;
    }

    // Split top-level comma-separated ALTER TABLE actions
    let mut depth = 0usize;
    let mut cur_start = action_start;
    for j in action_start..=stmt.len() {
        let is_split = if j == stmt.len() {
            true
        } else {
            match stmt[j].kind {
                SqlTokenKind::LParen => {
                    depth += 1;
                    false
                }
                SqlTokenKind::RParen => {
                    depth = depth.saturating_sub(1);
                    false
                }
                SqlTokenKind::Comma if depth == 0 => true,
                _ => false,
            }
        };
        if is_split {
            if j > cur_start {
                parse_alter_action(&table, &stmt[cur_start..j], events);
            }
            cur_start = j + 1;
        }
    }
}

fn parse_alter_action(table: &str, act: &[SqlToken<'_>], events: &mut Vec<SqlDdlEvent>) {
    let Some(first) = act.first() else {
        return;
    };

    if first.is_word("RENAME") {
        // RENAME TO new_table
        if act.get(1).is_some_and(|t| t.is_word("TO")) {
            if let Some(new_raw) = act.get(2).and_then(SqlToken::ident_str) {
                let new_bare = normalize_ident(new_raw);
                let new_name = match table.rsplit_once('.') {
                    Some((schema, _)) => format!("{schema}.{new_bare}"),
                    None => new_bare,
                };
                events.push(SqlDdlEvent::RenameTable {
                    old_name: table.to_string(),
                    new_name,
                });
            }
            return;
        }
        // RENAME [COLUMN] old_col TO new_col
        let mut k = 1usize;
        if act.get(k).is_some_and(|t| t.is_word("COLUMN")) {
            k += 1;
        }
        if let Some(old_col) = act.get(k).and_then(SqlToken::ident_str) {
            if act.get(k + 1).is_some_and(|t| t.is_word("TO")) {
                if let Some(new_col) = act.get(k + 2).and_then(SqlToken::ident_str) {
                    events.push(SqlDdlEvent::RenameColumn {
                        table: table.to_string(),
                        old_col: normalize_ident(old_col),
                        new_col: normalize_ident(new_col),
                    });
                }
            }
        }
    } else if (first.is_word("ENABLE") || first.is_word("FORCE"))
        && act.get(1).is_some_and(|t| t.is_word("ROW"))
        && act.get(2).is_some_and(|t| t.is_word("LEVEL"))
        && act.get(3).is_some_and(|t| t.is_word("SECURITY"))
    {
        events.push(SqlDdlEvent::SetRls {
            table: table.to_string(),
            enabled: true,
        });
    } else if first.is_word("DISABLE")
        && act.get(1).is_some_and(|t| t.is_word("ROW"))
        && act.get(2).is_some_and(|t| t.is_word("LEVEL"))
        && act.get(3).is_some_and(|t| t.is_word("SECURITY"))
    {
        events.push(SqlDdlEvent::SetRls {
            table: table.to_string(),
            enabled: false,
        });
    } else if first.is_word("ADD") {
        let mut k = 1usize;
        let explicit_col = if act.get(k).is_some_and(|t| t.is_word("COLUMN")) {
            k += 1;
            true
        } else {
            false
        };
        if !explicit_col
            && act.get(k).is_some_and(|t| {
                t.is_word("CONSTRAINT")
                    || t.is_word("PRIMARY")
                    || t.is_word("UNIQUE")
                    || t.is_word("FOREIGN")
                    || t.is_word("CHECK")
                    || t.is_word("EXCLUDE")
            })
        {
            return;
        }
        k = skip_if_not_exists(act, k);
        if let Some(col) = act.get(k).and_then(SqlToken::ident_str) {
            events.push(SqlDdlEvent::AddColumn {
                table: table.to_string(),
                column: normalize_ident(col),
            });
        }
    } else if first.is_word("DROP") {
        let mut k = 1usize;
        if act.get(k).is_some_and(|t| t.is_word("COLUMN")) {
            k += 1;
            k = skip_if_exists(act, k);
            if let Some(col) = act.get(k).and_then(SqlToken::ident_str) {
                events.push(SqlDdlEvent::DropColumn {
                    table: table.to_string(),
                    column: normalize_ident(col),
                });
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct TableEntry {
    pub name: String,
    pub file: String,
    pub line: usize,
    pub rls_enabled: bool,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ViewEntry {
    pub name: String,
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub struct FunctionEntry {
    pub name: String,
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub struct TriggerEntry {
    pub name: String,
    pub table: String,
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Default, Clone)]
pub struct SqlCatalog {
    pub tables: BTreeMap<String, TableEntry>,
    pub views: BTreeMap<String, ViewEntry>,
    pub materialized_views: BTreeMap<String, ViewEntry>,
    pub functions: BTreeMap<String, FunctionEntry>,
    pub triggers: BTreeMap<(String, String), TriggerEntry>,
    pub sql_pragmas: BTreeMap<String, Vec<AllowPragma>>,
    pub total_statements: usize,
}

impl SqlCatalog {
    /// Folds parsed SQL files in deterministic sorted-path order to produce the final schema catalog.
    pub fn build(mut files: Vec<ParsedSqlFile>) -> Self {
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let mut cat = SqlCatalog::default();

        for file in files {
            cat.total_statements += file.statements;
            if !file.pragmas.is_empty() {
                cat.sql_pragmas.insert(file.path.clone(), file.pragmas);
            }
            for ev in file.events {
                match ev {
                    SqlDdlEvent::CreateTable {
                        name,
                        line,
                        columns,
                    } => {
                        cat.tables.insert(
                            name.clone(),
                            TableEntry {
                                name,
                                file: file.path.clone(),
                                line,
                                rls_enabled: false,
                                columns,
                            },
                        );
                    }
                    SqlDdlEvent::CreateView {
                        name,
                        line,
                        materialized,
                    } => {
                        let entry = ViewEntry {
                            name: name.clone(),
                            file: file.path.clone(),
                            line,
                        };
                        if materialized {
                            cat.materialized_views.insert(name, entry);
                        } else {
                            cat.views.insert(name, entry);
                        }
                    }
                    SqlDdlEvent::CreateFunction { name, line } => {
                        cat.functions.insert(
                            name.clone(),
                            FunctionEntry {
                                name,
                                file: file.path.clone(),
                                line,
                            },
                        );
                    }
                    SqlDdlEvent::CreateTrigger { name, table, line } => {
                        cat.triggers.insert(
                            (table.clone(), name.clone()),
                            TriggerEntry {
                                name,
                                table,
                                file: file.path.clone(),
                                line,
                            },
                        );
                    }
                    SqlDdlEvent::DropTable { name } => {
                        cat.tables.remove(&name);
                    }
                    SqlDdlEvent::DropView { name, materialized } => {
                        if materialized {
                            cat.materialized_views.remove(&name);
                        } else {
                            cat.views.remove(&name);
                        }
                    }
                    SqlDdlEvent::DropFunction { name } => {
                        cat.functions.remove(&name);
                    }
                    SqlDdlEvent::DropTrigger { name, table } => {
                        cat.triggers.remove(&(table, name));
                    }
                    SqlDdlEvent::RenameTable { old_name, new_name } => {
                        if let Some(mut entry) = cat.tables.remove(&old_name) {
                            entry.name = new_name.clone();
                            cat.tables.insert(new_name, entry);
                        }
                    }
                    SqlDdlEvent::SetRls { table, enabled } => {
                        if let Some(entry) = cat.tables.get_mut(&table) {
                            entry.rls_enabled = enabled;
                        }
                    }
                    SqlDdlEvent::AddColumn { table, column } => {
                        if let Some(entry) = cat.tables.get_mut(&table) {
                            if !entry.columns.contains(&column) {
                                entry.columns.push(column);
                            }
                        }
                    }
                    SqlDdlEvent::DropColumn { table, column } => {
                        if let Some(entry) = cat.tables.get_mut(&table) {
                            entry.columns.retain(|c| c != &column);
                        }
                    }
                    SqlDdlEvent::RenameColumn {
                        table,
                        old_col,
                        new_col,
                    } => {
                        if let Some(entry) = cat.tables.get_mut(&table) {
                            for c in &mut entry.columns {
                                if *c == old_col {
                                    *c = new_col.clone();
                                }
                            }
                        }
                    }
                }
            }
        }
        cat
    }

    /// Returns true if `table` exists in tables, views, or materialized views
    /// (matching canonical name or unambiguous bare name).
    pub fn has_relation(&self, name: &str) -> bool {
        if self.tables.contains_key(name)
            || self.views.contains_key(name)
            || self.materialized_views.contains_key(name)
        {
            return true;
        }
        if !name.contains('.') {
            let suffix = format!(".{name}");
            return self.tables.keys().any(|k| k.ends_with(&suffix))
                || self.views.keys().any(|k| k.ends_with(&suffix))
                || self.materialized_views.keys().any(|k| k.ends_with(&suffix));
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_tables_views_functions_triggers_rls_and_renames() {
        let mig1 = r#"
            -- CREATE TABLE fake_in_comment (id int);
            /* CREATE TABLE also_fake (id int); /* nested */ */
            CREATE TABLE public.accounts (
                id UUID PRIMARY KEY,
                email TEXT NOT NULL,
                CONSTRAINT accounts_email_uq UNIQUE (email)
            );
            ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
            ALTER TABLE accounts ADD COLUMN created_at TIMESTAMPTZ DEFAULT now();

            CREATE TABLE legacy_logs (id BIGINT);
            ALTER TABLE legacy_logs RENAME TO audit_logs;

            CREATE TABLE temp_scratch (id INT);
            DROP TABLE temp_scratch;

            CREATE OR REPLACE VIEW active_accounts AS SELECT id FROM accounts;
            CREATE MATERIALIZED VIEW mv_account_totals AS SELECT count(*) FROM accounts;

            CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $body$
            BEGIN
                -- CREATE TABLE inside_dollar_quote (id int);
                NEW.updated_at = now();
                RETURN NEW;
            END;
            $body$ LANGUAGE plpgsql;

            CREATE TRIGGER trg_accounts_touch
            BEFORE UPDATE ON accounts
            FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
        "#;

        let parsed = parse_sql_file("001_init.sql".into(), mig1);
        let cat = SqlCatalog::build(vec![parsed]);

        assert!(cat.tables.contains_key("accounts"));
        assert!(cat.tables.contains_key("audit_logs"));
        assert!(!cat.tables.contains_key("legacy_logs"));
        assert!(!cat.tables.contains_key("temp_scratch"));
        assert!(!cat.tables.contains_key("fake_in_comment"));
        assert!(!cat.tables.contains_key("also_fake"));
        assert!(!cat.tables.contains_key("inside_dollar_quote"));

        let acc = &cat.tables["accounts"];
        assert!(acc.rls_enabled);
        assert_eq!(acc.columns, vec!["id", "email", "created_at"]);

        assert!(cat.views.contains_key("active_accounts"));
        assert!(cat.materialized_views.contains_key("mv_account_totals"));
        assert!(cat.functions.contains_key("touch_updated_at"));
        assert!(
            cat.triggers
                .contains_key(&("accounts".to_string(), "trg_accounts_touch".to_string()))
        );
    }
}
