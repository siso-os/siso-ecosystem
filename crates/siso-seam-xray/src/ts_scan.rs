use std::borrow::Cow;
use std::collections::BTreeSet;

use crate::sql_catalog::{
    AllowPragma, SqlToken, SqlTokenKind, normalize_ident, parse_allow_pragma, parse_qualified_name,
    tokenize_sql,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ImportKind {
    Import,
    Export,
    Dynamic,
    Require,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportEdge {
    pub specifier: String,
    pub line: usize,
    pub kind: ImportKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SqlOp {
    Insert,
    Update,
    Delete,
    Truncate,
    From,
    Join,
}

impl SqlOp {
    pub fn as_str(self) -> &'static str {
        match self {
            SqlOp::Insert => "INSERT",
            SqlOp::Update => "UPDATE",
            SqlOp::Delete => "DELETE",
            SqlOp::Truncate => "TRUNCATE",
            SqlOp::From => "FROM",
            SqlOp::Join => "JOIN",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlTableRef {
    pub table: String,
    pub line: usize,
    pub op: SqlOp,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlRpcCall {
    pub function: String,
    pub line: usize,
}

#[derive(Debug, Clone)]
pub struct ScannedTsFile {
    pub path: String,
    pub imports: Vec<ImportEdge>,
    pub sql_writes: Vec<SqlTableRef>,
    pub sql_reads: Vec<SqlTableRef>,
    pub rpc_calls: Vec<SqlRpcCall>,
    pub pragmas: Vec<AllowPragma>,
    pub comment_lines: Vec<usize>,
}

struct TemplateFrame {
    text: String,
    start_line: usize,
    brace_depth: usize,
    is_static: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StmtMode {
    None,
    Import,
    ImportExpectFrom,
    Export,
    ExportExpectFrom,
    DynamicImportParen,
    RequireParen,
}

const EXPR_SENTINEL: &str = "__siso_expr__";

struct ScanAcc {
    imports: Vec<ImportEdge>,
    sql_writes: Vec<SqlTableRef>,
    sql_reads: Vec<SqlTableRef>,
    rpc_calls: Vec<SqlRpcCall>,
    pragmas: Vec<AllowPragma>,
}

/// Single-pass real TS/JS lexical scanner:
/// - Properly skips `//` and `/* */` comments (zero false positives on commented-out SQL)
/// - Properly handles single-quoted, double-quoted, template literals (including nested `${...}`), and regex literals
/// - Extracts static `import`/`export ... from`, dynamic `import()`, `require()`, SQL writers/readers/RPC calls, and inline allow pragmas.
pub fn scan_ts_file(path: String, src: &str) -> ScannedTsFile {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;
    let mut line = 1usize;

    let mut acc = ScanAcc {
        imports: Vec::new(),
        sql_writes: Vec::new(),
        sql_reads: Vec::new(),
        rpc_calls: Vec::new(),
        pragmas: Vec::new(),
    };
    let mut comment_lines: Vec<usize> = Vec::new();

    let mut templates: Vec<TemplateFrame> = Vec::new();
    let mut stmt_mode = StmtMode::None;
    let mut prev_allows_regex = true;
    let mut prev_was_dot = false;
    let mut expect_import_str_line = 0usize;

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
            b'/' if i + 1 < n && bytes[i + 1] == b'/' => {
                let c_start = i + 2;
                i += 2;
                while i < n && bytes[i] != b'\n' {
                    i += 1;
                }
                if comment_lines.last() != Some(&line) {
                    comment_lines.push(line);
                }
                if let Some(p) = parse_allow_pragma(&src[c_start..i], line) {
                    acc.pragmas.push(p);
                }
            }
            b'/' if i + 1 < n && bytes[i + 1] == b'*' => {
                let start_line = line;
                let c_start = i + 2;
                i += 2;
                while i < n {
                    if bytes[i] == b'\n' {
                        if comment_lines.last() != Some(&line) {
                            comment_lines.push(line);
                        }
                        line += 1;
                        i += 1;
                    } else if i + 1 < n && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        if comment_lines.last() != Some(&line) {
                            comment_lines.push(line);
                        }
                        i += 2;
                        break;
                    } else {
                        i += 1;
                    }
                }
                let c_end = if i >= 2 && bytes[i - 2] == b'*' && bytes[i - 1] == b'/' {
                    i - 2
                } else {
                    i
                };
                if c_end > c_start {
                    for (offset, seg) in src[c_start..c_end].split('\n').enumerate() {
                        let cleaned = seg.trim().trim_start_matches('*').trim();
                        if let Some(p) = parse_allow_pragma(cleaned, start_line + offset) {
                            acc.pragmas.push(p);
                        }
                    }
                }
            }
            b'/' => {
                // Disambiguate regex literal vs division operator
                if prev_allows_regex {
                    let mut j = i + 1;
                    let mut in_class = false;
                    let mut closed = false;
                    while j < n {
                        let r = bytes[j];
                        if r == b'\n' || r == b'\r' {
                            break;
                        }
                        if r == b'\\' && j + 1 < n {
                            j += 2;
                            continue;
                        }
                        if r == b'[' {
                            in_class = true;
                        } else if r == b']' {
                            in_class = false;
                        } else if r == b'/' && !in_class {
                            closed = true;
                            j += 1;
                            while j < n && bytes[j].is_ascii_alphabetic() {
                                j += 1;
                            }
                            break;
                        }
                        j += 1;
                    }
                    if closed {
                        i = j;
                        prev_allows_regex = false;
                        prev_was_dot = false;
                        continue;
                    }
                }
                i += 1;
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b'\'' | b'"' => {
                let quote = b;
                let start_line = line;
                i += 1;
                let content_start = i;
                let mut has_escape = false;
                while i < n {
                    let c = bytes[i];
                    if c == b'\\' && i + 1 < n {
                        has_escape = true;
                        if bytes[i + 1] == b'\n' {
                            line += 1;
                        }
                        i += 2;
                        continue;
                    }
                    if c == quote || c == b'\n' {
                        break;
                    }
                    i += 1;
                }
                let content_end = i;
                if i < n {
                    if bytes[i] == b'\n' {
                        line += 1;
                    }
                    i += 1;
                }

                let need_import = matches!(
                    stmt_mode,
                    StmtMode::Import
                        | StmtMode::ImportExpectFrom
                        | StmtMode::ExportExpectFrom
                        | StmtMode::DynamicImportParen
                        | StmtMode::RequireParen
                );
                let raw_slice = &src[content_start..content_end];
                let maybe_sql = !need_import && might_contain_sql(raw_slice);

                if need_import || maybe_sql {
                    let content: Cow<'_, str> = if has_escape {
                        Cow::Owned(unescape_js_string(raw_slice))
                    } else {
                        Cow::Borrowed(raw_slice)
                    };
                    match stmt_mode {
                        StmtMode::Import | StmtMode::ImportExpectFrom => {
                            acc.imports.push(ImportEdge {
                                specifier: content.into_owned(),
                                line: start_line,
                                kind: ImportKind::Import,
                            });
                            stmt_mode = StmtMode::None;
                        }
                        StmtMode::ExportExpectFrom => {
                            acc.imports.push(ImportEdge {
                                specifier: content.into_owned(),
                                line: start_line,
                                kind: ImportKind::Export,
                            });
                            stmt_mode = StmtMode::None;
                        }
                        StmtMode::DynamicImportParen => {
                            acc.imports.push(ImportEdge {
                                specifier: content.into_owned(),
                                line: expect_import_str_line,
                                kind: ImportKind::Dynamic,
                            });
                            stmt_mode = StmtMode::None;
                        }
                        StmtMode::RequireParen => {
                            acc.imports.push(ImportEdge {
                                specifier: content.into_owned(),
                                line: expect_import_str_line,
                                kind: ImportKind::Require,
                            });
                            stmt_mode = StmtMode::None;
                        }
                        _ => {
                            if maybe_sql {
                                extract_sql_from_literal(
                                    content.as_ref(),
                                    start_line,
                                    &mut acc.sql_writes,
                                    &mut acc.sql_reads,
                                    &mut acc.rpc_calls,
                                    &mut acc.pragmas,
                                );
                            }
                        }
                    }
                }
                prev_allows_regex = false;
                prev_was_dot = false;
            }
            b'`' => {
                let start_line = line;
                i += 1;
                let mut frame = TemplateFrame {
                    text: String::new(),
                    start_line,
                    brace_depth: 0,
                    is_static: true,
                };
                let finished = scan_template_chunk(src, &mut i, &mut line, &mut frame);
                if finished {
                    handle_finished_template(
                        frame,
                        &mut stmt_mode,
                        expect_import_str_line,
                        &mut acc,
                    );
                    prev_allows_regex = false;
                } else {
                    templates.push(frame);
                    prev_allows_regex = true;
                }
                prev_was_dot = false;
            }
            b'{' => {
                if let Some(top) = templates.last_mut() {
                    top.brace_depth += 1;
                }
                i += 1;
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b'}' => {
                i += 1;
                if let Some(top) = templates.last_mut() {
                    if top.brace_depth == 0 {
                        let mut frame = templates.pop().unwrap();
                        let finished = scan_template_chunk(src, &mut i, &mut line, &mut frame);
                        if finished {
                            handle_finished_template(
                                frame,
                                &mut stmt_mode,
                                expect_import_str_line,
                                &mut acc,
                            );
                            prev_allows_regex = false;
                        } else {
                            templates.push(frame);
                            prev_allows_regex = true;
                        }
                        prev_was_dot = false;
                        continue;
                    } else {
                        top.brace_depth -= 1;
                    }
                }
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b'(' => {
                match stmt_mode {
                    StmtMode::Import => {
                        stmt_mode = StmtMode::DynamicImportParen;
                        expect_import_str_line = line;
                    }
                    StmtMode::RequireParen => {
                        expect_import_str_line = line;
                    }
                    _ => {}
                }
                i += 1;
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b')' => {
                if matches!(
                    stmt_mode,
                    StmtMode::DynamicImportParen | StmtMode::RequireParen
                ) {
                    stmt_mode = StmtMode::None;
                }
                i += 1;
                prev_allows_regex = false;
                prev_was_dot = false;
            }
            b';' => {
                stmt_mode = StmtMode::None;
                i += 1;
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b'.' => {
                i += 1;
                prev_allows_regex = false;
                prev_was_dot = true;
            }
            b'=' => {
                if matches!(stmt_mode, StmtMode::Export) {
                    stmt_mode = StmtMode::None;
                }
                i += 1;
                prev_allows_regex = true;
                prev_was_dot = false;
            }
            b'A'..=b'Z' | b'a'..=b'z' | b'_' | b'$' => {
                let start = i;
                i += 1;
                while i < n
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
                {
                    i += 1;
                }
                let word = &src[start..i];
                if !prev_was_dot {
                    match word {
                        "import" => {
                            stmt_mode = StmtMode::Import;
                            expect_import_str_line = line;
                        }
                        "export" => {
                            stmt_mode = StmtMode::Export;
                        }
                        "from" => match stmt_mode {
                            StmtMode::Import => stmt_mode = StmtMode::ImportExpectFrom,
                            StmtMode::Export => stmt_mode = StmtMode::ExportExpectFrom,
                            _ => {}
                        },
                        "require" => {
                            // Peek ahead for `(` ignoring spaces
                            let mut k = i;
                            while k < n && matches!(bytes[k], b' ' | b'\t') {
                                k += 1;
                            }
                            if k < n && bytes[k] == b'(' {
                                stmt_mode = StmtMode::RequireParen;
                                expect_import_str_line = line;
                            }
                        }
                        "function" | "class" | "const" | "let" | "var" | "interface" | "enum"
                        | "default" | "async" | "declare" => {
                            if stmt_mode == StmtMode::Export {
                                stmt_mode = StmtMode::None;
                            }
                        }
                        _ => {}
                    }
                } else if matches!(
                    stmt_mode,
                    StmtMode::DynamicImportParen | StmtMode::RequireParen
                ) {
                    stmt_mode = StmtMode::None;
                }

                prev_allows_regex = !prev_was_dot
                    && matches!(
                        word,
                        "return"
                            | "typeof"
                            | "case"
                            | "do"
                            | "else"
                            | "in"
                            | "of"
                            | "new"
                            | "delete"
                            | "void"
                            | "throw"
                            | "yield"
                            | "await"
                            | "instanceof"
                    );
                prev_was_dot = false;
            }
            b'0'..=b'9' => {
                while i < n
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.')
                {
                    i += 1;
                }
                prev_allows_regex = false;
                prev_was_dot = false;
            }
            other => {
                prev_allows_regex = matches!(
                    other,
                    b',' | b':'
                        | b'['
                        | b'!'
                        | b'&'
                        | b'|'
                        | b'?'
                        | b'+'
                        | b'-'
                        | b'*'
                        | b'%'
                        | b'<'
                        | b'>'
                        | b'~'
                        | b'^'
                );
                prev_was_dot = false;
                i += 1;
            }
        }
    }

    ScannedTsFile {
        path,
        imports: acc.imports,
        sql_writes: acc.sql_writes,
        sql_reads: acc.sql_reads,
        rpc_calls: acc.rpc_calls,
        pragmas: acc.pragmas,
        comment_lines,
    }
}

/// Scans template literal chunk until closing `` ` `` (returns true) or `${` (returns false).
fn scan_template_chunk(
    src: &str,
    i: &mut usize,
    line: &mut usize,
    frame: &mut TemplateFrame,
) -> bool {
    let bytes = src.as_bytes();
    let n = bytes.len();
    while *i < n {
        let c = bytes[*i];
        if c == b'\\' && *i + 1 < n {
            let next = bytes[*i + 1];
            match next {
                b'n' => frame.text.push('\n'),
                b'r' => frame.text.push('\r'),
                b't' => frame.text.push('\t'),
                b'\n' => {
                    *line += 1;
                    frame.text.push('\n');
                }
                other => frame.text.push(other as char),
            }
            *i += 2;
            continue;
        }
        if c == b'`' {
            *i += 1;
            return true;
        }
        if c == b'$' && *i + 1 < n && bytes[*i + 1] == b'{' {
            frame.is_static = false;
            frame.text.push(' ');
            frame.text.push_str(EXPR_SENTINEL);
            frame.text.push(' ');
            *i += 2;
            return false;
        }
        if c == b'\n' {
            *line += 1;
            frame.text.push('\n');
            *i += 1;
            continue;
        }
        let seg_start = *i;
        while *i < n
            && bytes[*i] != b'`'
            && bytes[*i] != b'\\'
            && bytes[*i] != b'\n'
            && !(bytes[*i] == b'$' && *i + 1 < n && bytes[*i + 1] == b'{')
        {
            *i += 1;
        }
        frame.text.push_str(&src[seg_start..*i]);
    }
    true
}

fn handle_finished_template(
    frame: TemplateFrame,
    stmt_mode: &mut StmtMode,
    expect_import_str_line: usize,
    acc: &mut ScanAcc,
) {
    if frame.is_static {
        match *stmt_mode {
            StmtMode::DynamicImportParen => {
                acc.imports.push(ImportEdge {
                    specifier: frame.text.clone(),
                    line: expect_import_str_line,
                    kind: ImportKind::Dynamic,
                });
                *stmt_mode = StmtMode::None;
            }
            StmtMode::RequireParen => {
                acc.imports.push(ImportEdge {
                    specifier: frame.text.clone(),
                    line: expect_import_str_line,
                    kind: ImportKind::Require,
                });
                *stmt_mode = StmtMode::None;
            }
            _ => {}
        }
    }
    if might_contain_sql(&frame.text) {
        extract_sql_from_literal(
            &frame.text,
            frame.start_line,
            &mut acc.sql_writes,
            &mut acc.sql_reads,
            &mut acc.rpc_calls,
            &mut acc.pragmas,
        );
    }
}

fn unescape_js_string(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0usize;
    while i < n {
        if bytes[i] == b'\\' && i + 1 < n {
            match bytes[i + 1] {
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'\n' => {}
                other => out.push(other as char),
            }
            i += 2;
        } else {
            let start = i;
            while i < n && bytes[i] != b'\\' {
                i += 1;
            }
            out.push_str(&raw[start..i]);
        }
    }
    out
}

/// Fast single-pass zero-allocation ASCII prefilter to skip non-SQL string literals.
fn might_contain_sql(s: &str) -> bool {
    let b = s.as_bytes();
    let n = b.len();
    if n < 8 {
        return false;
    }
    let mut i = 0usize;
    while i < n {
        if b[i].is_ascii_alphabetic() {
            let start = i;
            i += 1;
            while i < n && is_ident_byte(b[i]) {
                i += 1;
            }
            let w = &b[start..i];
            match w.len() {
                4 => {
                    if w.eq_ignore_ascii_case(b"from") || w.eq_ignore_ascii_case(b"join") {
                        return true;
                    }
                }
                6 => {
                    if w.eq_ignore_ascii_case(b"select")
                        || w.eq_ignore_ascii_case(b"insert")
                        || w.eq_ignore_ascii_case(b"update")
                        || w.eq_ignore_ascii_case(b"delete")
                    {
                        return true;
                    }
                }
                8 => {
                    if w.eq_ignore_ascii_case(b"truncate") {
                        return true;
                    }
                }
                _ => {}
            }
        } else {
            i += 1;
        }
    }
    false
}

#[inline]
fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn extract_sql_from_literal(
    text: &str,
    start_line: usize,
    writes: &mut Vec<SqlTableRef>,
    reads: &mut Vec<SqlTableRef>,
    rpc_calls: &mut Vec<SqlRpcCall>,
    pragmas: &mut Vec<AllowPragma>,
) {
    let lex = tokenize_sql(text, start_line);
    pragmas.extend(lex.pragmas);
    let tokens = &lex.tokens;
    if tokens.is_empty() {
        return;
    }

    let mut stmt_start = 0usize;
    for idx in 0..=tokens.len() {
        let is_end = idx == tokens.len() || matches!(tokens[idx].kind, SqlTokenKind::Semi);
        if is_end {
            if idx > stmt_start {
                analyze_sql_statement(&tokens[stmt_start..idx], writes, reads, rpc_calls);
            }
            stmt_start = idx + 1;
        }
    }
}

fn analyze_sql_statement(
    stmt: &[SqlToken<'_>],
    writes: &mut Vec<SqlTableRef>,
    reads: &mut Vec<SqlTableRef>,
    rpc_calls: &mut Vec<SqlRpcCall>,
) {
    // Collect CTE names from `WITH [RECURSIVE] cte_name [(cols)] AS (`
    let ctes = collect_cte_names(stmt);

    // Verify this statement has a real SQL structure so English prose like "Update settings and read from disk" is ignored.
    if !is_likely_sql_statement(stmt) {
        return;
    }

    let mut i = 0usize;
    let n = stmt.len();
    let mut in_select_list = false;

    while i < n {
        let tok = &stmt[i];

        if tok.is_word("SELECT") {
            in_select_list = true;
            i += 1;
            continue;
        }

        // INSERT [OR ...] INTO [ONLY] <table>
        if tok.is_word("INSERT") {
            let line = tok.line;
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("OR")) {
                j += 2;
            }
            if stmt.get(j).is_some_and(|t| t.is_word("INTO")) {
                j += 1;
                if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                    j += 1;
                }
                if let Some((table, next)) = parse_qualified_name(stmt, j) {
                    if is_valid_table_ref(&table, &ctes) {
                        writes.push(SqlTableRef {
                            table,
                            line,
                            op: SqlOp::Insert,
                        });
                    }
                    i = next;
                    continue;
                }
            }
            i += 1;
            continue;
        }

        // UPDATE [ONLY] <table> ... SET
        if tok.is_word("UPDATE") {
            // Skip `ON CONFLICT ... DO UPDATE SET` (that updates the INSERT target, not a new table)
            if i > 0 && stmt[i - 1].is_word("DO") {
                i += 1;
                continue;
            }
            // Skip `FOR UPDATE` locking clause
            if i > 0 && (stmt[i - 1].is_word("FOR") || stmt[i - 1].is_word("KEY")) {
                i += 1;
                continue;
            }
            let line = tok.line;
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                j += 1;
            }
            if let Some((table, next)) = parse_qualified_name(stmt, j) {
                // Require `SET` within next few tokens (table [AS] [alias] SET) to reject English prose
                let has_set = stmt[next..n.min(next + 5)]
                    .iter()
                    .any(|t| t.is_word("SET"));
                if has_set && is_valid_table_ref(&table, &ctes) {
                    writes.push(SqlTableRef {
                        table,
                        line,
                        op: SqlOp::Update,
                    });
                    i = next;
                    continue;
                }
            }
            i += 1;
            continue;
        }

        // DELETE FROM [ONLY] <table>
        if tok.is_word("DELETE") {
            let line = tok.line;
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("FROM")) {
                j += 1;
                if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                    j += 1;
                }
                if let Some((table, next)) = parse_qualified_name(stmt, j) {
                    if is_valid_table_ref(&table, &ctes) {
                        writes.push(SqlTableRef {
                            table,
                            line,
                            op: SqlOp::Delete,
                        });
                    }
                    i = next;
                    continue;
                }
            }
            i += 1;
            continue;
        }

        // TRUNCATE [TABLE] [ONLY] <table> [, <table> ...]
        if tok.is_word("TRUNCATE") {
            let line = tok.line;
            let mut j = i + 1;
            // Ignore trigger/grant syntax `ON`/`OR`
            if stmt
                .get(j)
                .is_some_and(|t| t.is_word("ON") || t.is_word("OR"))
            {
                i += 1;
                continue;
            }
            if stmt.get(j).is_some_and(|t| t.is_word("TABLE")) {
                j += 1;
            }
            loop {
                if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                    j += 1;
                }
                let Some((table, next)) = parse_qualified_name(stmt, j) else {
                    break;
                };
                if is_valid_table_ref(&table, &ctes) {
                    writes.push(SqlTableRef {
                        table,
                        line,
                        op: SqlOp::Truncate,
                    });
                }
                if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::Comma)) {
                    j = next + 1;
                } else {
                    j = next;
                    break;
                }
            }
            i = j;
            continue;
        }

        // FROM [ONLY] <table> (skip `DISTINCT FROM`, `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`, `SUBSTRING(... FROM ...)`)
        if tok.is_word("FROM") {
            in_select_list = false;
            if is_non_table_from(stmt, i) {
                i += 1;
                continue;
            }
            let line = tok.line;
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                j += 1;
            }
            if stmt.get(j).is_some_and(|t| t.is_word("LATERAL")) {
                j += 1;
            }
            // Skip subquery `FROM (`
            if matches!(stmt.get(j).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                i = j + 1;
                continue;
            }
            if let Some((table, next)) = parse_qualified_name(stmt, j) {
                // If immediately followed by `(`, it's a table-valued function / RPC call!
                if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                    if is_rpc_function_name(&table) {
                        rpc_calls.push(SqlRpcCall {
                            function: table,
                            line,
                        });
                    }
                } else if is_valid_table_ref(&table, &ctes) {
                    reads.push(SqlTableRef {
                        table,
                        line,
                        op: SqlOp::From,
                    });
                }
                i = next;
                continue;
            }
            i += 1;
            continue;
        }

        // JOIN [ONLY] <table>
        if tok.is_word("JOIN") {
            in_select_list = false;
            let line = tok.line;
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("ONLY")) {
                j += 1;
            }
            if stmt.get(j).is_some_and(|t| t.is_word("LATERAL")) {
                j += 1;
            }
            if matches!(stmt.get(j).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                i = j + 1;
                continue;
            }
            if let Some((table, next)) = parse_qualified_name(stmt, j) {
                if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                    if is_rpc_function_name(&table) {
                        rpc_calls.push(SqlRpcCall {
                            function: table,
                            line,
                        });
                    }
                } else if is_valid_table_ref(&table, &ctes) {
                    reads.push(SqlTableRef {
                        table,
                        line,
                        op: SqlOp::Join,
                    });
                }
                i = next;
                continue;
            }
            i += 1;
            continue;
        }

        // Clause boundary ends select list
        if tok.is_word("WHERE")
            || tok.is_word("GROUP")
            || tok.is_word("ORDER")
            || tok.is_word("HAVING")
            || tok.is_word("LIMIT")
            || tok.is_word("UNION")
            || tok.is_word("INTERSECT")
            || tok.is_word("EXCEPT")
        {
            in_select_list = false;
        }

        // RPC function calls inside SELECT list: `SELECT [schema.]my_rpc(...)`
        if in_select_list {
            if let Some((fn_name, next)) = parse_qualified_name(stmt, i) {
                if matches!(stmt.get(next).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                    if is_rpc_function_name(&fn_name) {
                        rpc_calls.push(SqlRpcCall {
                            function: fn_name,
                            line: tok.line,
                        });
                    }
                    i = next + 1;
                    continue;
                }
            }
        }

        i += 1;
    }
}

fn is_likely_sql_statement(stmt: &[SqlToken<'_>]) -> bool {
    let n = stmt.len();
    for i in 0..n {
        let t = &stmt[i];
        if t.is_word("SELECT") {
            return true;
        }
        if t.is_word("INSERT")
            && (stmt.get(i + 1).is_some_and(|x| x.is_word("INTO"))
                || (stmt.get(i + 1).is_some_and(|x| x.is_word("OR"))
                    && stmt.get(i + 3).is_some_and(|x| x.is_word("INTO"))))
        {
            return true;
        }
        if t.is_word("DELETE") && stmt.get(i + 1).is_some_and(|x| x.is_word("FROM")) {
            return true;
        }
        if t.is_word("UPDATE") {
            let look_end = n.min(i + 8);
            if stmt[i + 1..look_end].iter().any(|x| x.is_word("SET")) {
                return true;
            }
        }
        if t.is_word("TRUNCATE")
            && !stmt
                .get(i + 1)
                .is_some_and(|x| x.is_word("ON") || x.is_word("OR"))
        {
            return true;
        }
        if t.is_word("WITH") {
            let look_end = n.min(i + 10);
            if stmt[i + 1..look_end].iter().any(|x| x.is_word("AS")) {
                return true;
            }
        }
        if t.is_word("MERGE") && stmt.get(i + 1).is_some_and(|x| x.is_word("INTO")) {
            return true;
        }
    }
    false
}

fn collect_cte_names(stmt: &[SqlToken<'_>]) -> BTreeSet<String> {
    let mut ctes = BTreeSet::new();
    let mut i = 0usize;
    while i < stmt.len() {
        if stmt[i].is_word("WITH") {
            let mut j = i + 1;
            if stmt.get(j).is_some_and(|t| t.is_word("RECURSIVE")) {
                j += 1;
            }
            loop {
                let Some(name_raw) = stmt.get(j).and_then(SqlToken::ident_str) else {
                    break;
                };
                let cte_name = normalize_ident(name_raw);
                j += 1;
                // Optional column list `(col1, col2)`
                if matches!(stmt.get(j).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                    j = skip_balanced_parens(stmt, j);
                }
                if !stmt.get(j).is_some_and(|t| t.is_word("AS")) {
                    break;
                }
                j += 1;
                // Optional MATERIALIZED / NOT MATERIALIZED
                if stmt.get(j).is_some_and(|t| t.is_word("NOT")) {
                    j += 1;
                }
                if stmt.get(j).is_some_and(|t| t.is_word("MATERIALIZED")) {
                    j += 1;
                }
                if !matches!(stmt.get(j).map(|t| &t.kind), Some(SqlTokenKind::LParen)) {
                    break;
                }
                ctes.insert(cte_name);
                j = skip_balanced_parens(stmt, j);
                if matches!(stmt.get(j).map(|t| &t.kind), Some(SqlTokenKind::Comma)) {
                    j += 1;
                } else {
                    break;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    ctes
}

fn skip_balanced_parens(stmt: &[SqlToken<'_>], start: usize) -> usize {
    let mut depth = 0usize;
    let mut i = start;
    while i < stmt.len() {
        match stmt[i].kind {
            SqlTokenKind::LParen => depth += 1,
            SqlTokenKind::RParen => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    i
}

/// Checks if `FROM` at `idx` is part of `DISTINCT FROM`, `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`, `SUBSTRING(... FROM ...)`, or `DELETE FROM`.
fn is_non_table_from(stmt: &[SqlToken<'_>], idx: usize) -> bool {
    if idx > 0 {
        let prev = &stmt[idx - 1];
        if prev.is_word("DISTINCT") || prev.is_word("DELETE") {
            return true;
        }
    }
    // Check if inside parens opened right after EXTRACT / TRIM / SUBSTRING / OVERLAY
    let mut depth = 0isize;
    let mut k = idx;
    while k > 0 {
        k -= 1;
        match stmt[k].kind {
            SqlTokenKind::RParen => depth += 1,
            SqlTokenKind::LParen => {
                if depth == 0 {
                    if k > 0
                        && (stmt[k - 1].is_word("EXTRACT")
                            || stmt[k - 1].is_word("TRIM")
                            || stmt[k - 1].is_word("SUBSTRING")
                            || stmt[k - 1].is_word("OVERLAY"))
                    {
                        return true;
                    }
                    break;
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    false
}

fn is_valid_table_ref(name: &str, ctes: &BTreeSet<String>) -> bool {
    if name.is_empty() || name == EXPR_SENTINEL || name.contains(EXPR_SENTINEL) {
        return false;
    }
    if ctes.contains(name) {
        return false;
    }
    // Ignore PostgreSQL system catalogs (`pg_catalog.*`, `information_schema.*`)
    if name.starts_with("pg_catalog.") || name.starts_with("information_schema.") {
        return false;
    }
    let bare = name.rsplit('.').next().unwrap_or(name);
    if bare.is_empty() || bare.starts_with("pg_") {
        return false;
    }
    !is_sql_reserved_word(bare)
}

fn is_sql_reserved_word(w: &str) -> bool {
    matches!(
        w,
        "select"
            | "from"
            | "where"
            | "join"
            | "inner"
            | "left"
            | "right"
            | "full"
            | "outer"
            | "cross"
            | "on"
            | "as"
            | "and"
            | "or"
            | "not"
            | "in"
            | "is"
            | "null"
            | "true"
            | "false"
            | "set"
            | "values"
            | "into"
            | "table"
            | "only"
            | "default"
            | "returning"
            | "group"
            | "order"
            | "by"
            | "having"
            | "limit"
            | "offset"
            | "union"
            | "all"
            | "distinct"
            | "case"
            | "when"
            | "then"
            | "else"
            | "end"
            | "with"
            | "recursive"
            | "lateral"
            | "unnest"
            | "generate_series"
            | "json_to_recordset"
            | "jsonb_to_recordset"
            | "jsonb_array_elements"
            | "json_array_elements"
            | "jsonb_each"
            | "json_each"
            | "dual"
    )
}

fn is_rpc_function_name(name: &str) -> bool {
    if name.is_empty() || name == EXPR_SENTINEL || name.contains(EXPR_SENTINEL) {
        return false;
    }
    let bare = name.rsplit('.').next().unwrap_or(name);
    if bare.is_empty() || is_sql_reserved_word(bare) {
        return false;
    }
    !matches!(
        bare,
        "count"
            | "sum"
            | "avg"
            | "min"
            | "max"
            | "coalesce"
            | "nullif"
            | "greatest"
            | "least"
            | "now"
            | "clock_timestamp"
            | "statement_timestamp"
            | "transaction_timestamp"
            | "current_timestamp"
            | "current_date"
            | "current_time"
            | "date_trunc"
            | "date_part"
            | "extract"
            | "to_char"
            | "to_date"
            | "to_timestamp"
            | "to_number"
            | "age"
            | "lower"
            | "upper"
            | "initcap"
            | "trim"
            | "ltrim"
            | "rtrim"
            | "btrim"
            | "length"
            | "char_length"
            | "octet_length"
            | "substring"
            | "substr"
            | "replace"
            | "regexp_replace"
            | "regexp_match"
            | "regexp_matches"
            | "split_part"
            | "concat"
            | "concat_ws"
            | "left"
            | "right"
            | "lpad"
            | "rpad"
            | "position"
            | "strpos"
            | "md5"
            | "encode"
            | "decode"
            | "digest"
            | "gen_random_uuid"
            | "uuid_generate_v4"
            | "abs"
            | "ceil"
            | "ceiling"
            | "floor"
            | "round"
            | "trunc"
            | "mod"
            | "power"
            | "sqrt"
            | "random"
            | "cast"
            | "exists"
            | "any"
            | "some"
            | "array"
            | "array_agg"
            | "array_length"
            | "array_remove"
            | "array_append"
            | "array_cat"
            | "array_position"
            | "string_agg"
            | "bool_and"
            | "bool_or"
            | "every"
            | "json_build_object"
            | "jsonb_build_object"
            | "json_build_array"
            | "jsonb_build_array"
            | "json_agg"
            | "jsonb_agg"
            | "json_object_agg"
            | "jsonb_object_agg"
            | "to_json"
            | "to_jsonb"
            | "jsonb_set"
            | "jsonb_extract_path"
            | "jsonb_extract_path_text"
            | "row_to_json"
            | "row_number"
            | "rank"
            | "dense_rank"
            | "ntile"
            | "lag"
            | "lead"
            | "first_value"
            | "last_value"
            | "nth_value"
            | "percent_rank"
            | "cume_dist"
            | "pg_typeof"
            | "pg_try_advisory_lock"
            | "pg_advisory_lock"
            | "pg_advisory_xact_lock"
            | "version"
            | "setval"
            | "nextval"
            | "currval"
            | "lastval"
            | "format"
            | "quote_ident"
            | "quote_literal"
            | "inet_client_addr"
            | "width_bucket"
            | "num_nulls"
            | "num_nonnulls"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_comments_and_extracts_templates_imports_and_rpcs() {
        let ts = r#"
import { db } from './db.ts';
export { helper } from './helper';
const lazy = () => import('./lazy.ts');

// INSERT INTO fake_comment_table VALUES (1)
/* DELETE FROM also_fake_comment */
const regex = /['"`]INSERT INTO regex_fake/;

export async function run(id: string) {
  await db.query(`INSERT INTO orders (id) VALUES (${id})`);
  await db.query(`
    WITH recent AS (SELECT id FROM invoices)
    SELECT r.id, compute_balance(r.id), count(*)
    FROM recent r
    JOIN customers c ON c.id = r.id
    WHERE EXTRACT(EPOCH FROM c.created_at) > 0
  `);
  // seam-xray: allow protected-table-write scheduled rotation
  await db.query('DELETE FROM protected_sessions WHERE expired = true');
  const prose = "Update settings and read from disk";
  return prose;
}
"#;
        let res = scan_ts_file("src/app.ts".into(), ts);
        assert_eq!(res.imports.len(), 3);
        assert_eq!(res.imports[0].specifier, "./db.ts");
        assert_eq!(res.imports[1].specifier, "./helper");
        assert_eq!(res.imports[2].specifier, "./lazy.ts");

        let write_tables: Vec<&str> = res.sql_writes.iter().map(|w| w.table.as_str()).collect();
        assert_eq!(write_tables, vec!["orders", "protected_sessions"]);

        let read_tables: Vec<&str> = res.sql_reads.iter().map(|r| r.table.as_str()).collect();
        // `recent` is a CTE and must not appear; `created_at` in EXTRACT(... FROM ...) must not appear
        assert_eq!(read_tables, vec!["invoices", "customers"]);

        let rpcs: Vec<&str> = res.rpc_calls.iter().map(|r| r.function.as_str()).collect();
        assert_eq!(rpcs, vec!["compute_balance"]);

        assert_eq!(res.pragmas.len(), 1);
        assert_eq!(res.pragmas[0].rule, "protected-table-write");
        assert_eq!(res.pragmas[0].reason, "scheduled rotation");
    }
}
