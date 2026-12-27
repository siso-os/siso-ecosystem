use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

use crate::json::{JsonValue, JsonWriter, parse_json};
use crate::sql_catalog::{AllowPragma, SqlCatalog, normalize_ident};
use crate::ts_scan::{ScannedTsFile, SqlOp};

#[derive(Debug, Clone)]
pub struct SeamConfig {
    pub sql_dirs: Vec<String>,
    pub code_dirs: Vec<String>,
    pub entrypoints: Vec<String>,
    pub protected_tables: BTreeSet<String>,
    pub allowed_writers: BTreeMap<String, Vec<String>>,
    pub use_default_protected: bool,
    pub ignore_tables: BTreeSet<String>,
    pub ignore_unreachable: BTreeSet<String>,
    pub path_aliases: BTreeMap<String, String>,
}

impl Default for SeamConfig {
    fn default() -> Self {
        Self {
            sql_dirs: Vec::new(),
            code_dirs: Vec::new(),
            entrypoints: Vec::new(),
            protected_tables: BTreeSet::new(),
            allowed_writers: BTreeMap::new(),
            use_default_protected: true,
            ignore_tables: BTreeSet::new(),
            ignore_unreachable: BTreeSet::new(),
            path_aliases: BTreeMap::new(),
        }
    }
}

pub fn parse_config_json(src: &str) -> Result<SeamConfig, String> {
    let val = parse_json(src)?;
    let obj = val
        .as_object()
        .ok_or_else(|| "config JSON must be an object".to_string())?;
    let mut cfg = SeamConfig::default();

    if let Some(arr) = obj.get("sql_dirs").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.sql_dirs.push(s.to_string());
            }
        }
    }
    if let Some(arr) = obj.get("code_dirs").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.code_dirs.push(s.to_string());
            }
        }
    }
    if let Some(arr) = obj.get("entrypoints").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.entrypoints.push(normalize_rel_path(s));
            }
        }
    }
    if let Some(b) = obj
        .get("use_default_protected")
        .and_then(JsonValue::as_bool)
    {
        cfg.use_default_protected = b;
    }
    if let Some(arr) = obj.get("protected_tables").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.protected_tables.insert(canonical_table_key(s));
            } else if let Some(entry_obj) = item.as_object() {
                if let Some(tbl) = entry_obj.get("table").and_then(JsonValue::as_str) {
                    let key = canonical_table_key(tbl);
                    cfg.protected_tables.insert(key.clone());
                    if let Some(writers) = entry_obj
                        .get("allowed_writers")
                        .and_then(JsonValue::as_array)
                    {
                        let list = cfg.allowed_writers.entry(key).or_default();
                        for w in writers {
                            if let Some(ws) = w.as_str() {
                                list.push(normalize_rel_path(ws));
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(map) = obj.get("allowed_writers").and_then(JsonValue::as_object) {
        for (tbl, val) in map {
            let key = canonical_table_key(tbl);
            if let Some(arr) = val.as_array() {
                let list = cfg.allowed_writers.entry(key).or_default();
                for w in arr {
                    if let Some(ws) = w.as_str() {
                        list.push(normalize_rel_path(ws));
                    }
                }
            }
        }
    }
    if let Some(arr) = obj.get("ignore_tables").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.ignore_tables.insert(canonical_table_key(s));
            }
        }
    }
    if let Some(arr) = obj.get("ignore_unreachable").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                cfg.ignore_unreachable.insert(normalize_rel_path(s));
            }
        }
    }
    if let Some(map) = obj.get("path_aliases").and_then(JsonValue::as_object) {
        for (k, v) in map {
            if let Some(vs) = v.as_str() {
                cfg.path_aliases.insert(k.clone(), vs.to_string());
            }
        }
    }

    Ok(cfg)
}

pub fn canonical_table_key(raw: &str) -> String {
    let norm = normalize_ident(raw);
    if let Some(rest) = norm.strip_prefix("public.") {
        rest.to_string()
    } else {
        norm
    }
}

pub fn normalize_rel_path(raw: &str) -> String {
    if !raw.contains('\\') {
        let mut s = raw;
        while let Some(stripped) = s.strip_prefix("./") {
            s = stripped;
        }
        return s.to_string();
    }
    let replaced = raw.replace('\\', "/");
    let mut s = replaced.as_str();
    while let Some(stripped) = s.strip_prefix("./") {
        s = stripped;
    }
    s.to_string()
}

#[derive(Debug, Clone)]
pub struct TableRefOutput {
    pub table: String,
    pub file: String,
    pub line: usize,
    pub operation: &'static str,
    pub reachable: bool,
}

#[derive(Debug, Clone)]
pub struct RpcCallOutput {
    pub function: String,
    pub file: String,
    pub line: usize,
    pub reachable: bool,
}

#[derive(Debug, Clone)]
pub struct PhantomTableFinding {
    pub table: String,
    pub file: String,
    pub line: usize,
    pub operation: &'static str,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct OrphanTableFinding {
    pub table: String,
    pub file: String,
    pub line: usize,
    pub rls_enabled: bool,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct WriteOnlyTableFinding {
    pub table: String,
    pub file: String,
    pub line: usize,
    pub writers: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct UnreachableModuleFinding {
    pub file: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct ProtectedTableWriteFinding {
    pub table: String,
    pub file: String,
    pub line: usize,
    pub operation: &'static str,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct AllowedFinding {
    pub rule: String,
    pub file: String,
    pub line: usize,
    pub target: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct SeamStats {
    pub sql_files: usize,
    pub sql_statements: usize,
    pub code_files: usize,
    pub import_edges: usize,
    pub reachable_modules: usize,
    pub tables: usize,
    pub views: usize,
    pub materialized_views: usize,
    pub functions: usize,
    pub triggers: usize,
    pub writers: usize,
    pub readers: usize,
    pub rpc_calls: usize,
    pub threads: usize,
}

#[derive(Debug, Clone)]
pub struct SeamFindings {
    pub phantom_tables: Vec<PhantomTableFinding>,
    pub orphan_tables: Vec<OrphanTableFinding>,
    pub write_only_tables: Vec<WriteOnlyTableFinding>,
    pub unreachable_modules: Vec<UnreachableModuleFinding>,
    pub protected_table_writes: Vec<ProtectedTableWriteFinding>,
    pub allowed: Vec<AllowedFinding>,
}

impl SeamFindings {
    pub fn blocking_count(&self) -> usize {
        self.phantom_tables.len()
            + self.orphan_tables.len()
            + self.unreachable_modules.len()
            + self.protected_table_writes.len()
    }
}

#[derive(Debug, Clone)]
pub struct SeamReport {
    pub stats: SeamStats,
    pub catalog: SqlCatalog,
    pub writers: Vec<TableRefOutput>,
    pub readers: Vec<TableRefOutput>,
    pub rpc_calls: Vec<RpcCallOutput>,
    pub findings: SeamFindings,
    pub elapsed_ms: u64,
}

pub fn analyze_seams(
    catalog: SqlCatalog,
    sql_files_count: usize,
    has_sql_scope: bool,
    mut ts_files: Vec<ScannedTsFile>,
    config: &SeamConfig,
    threads: usize,
    elapsed_ms: u64,
) -> SeamReport {
    ts_files.sort_by(|a, b| a.path.cmp(&b.path));

    let code_files_count = ts_files.len();
    let mut path_to_idx: HashMap<&str, usize> = HashMap::with_capacity(code_files_count * 2);
    for (idx, f) in ts_files.iter().enumerate() {
        path_to_idx.insert(f.path.as_str(), idx);
    }

    // Build resolved adjacency list
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); code_files_count];
    let mut import_edges = 0usize;
    for (idx, f) in ts_files.iter().enumerate() {
        for imp in &f.imports {
            if let Some(target_idx) =
                resolve_import(&f.path, &imp.specifier, &path_to_idx, &config.path_aliases)
            {
                adj[idx].push(target_idx);
                import_edges += 1;
            }
        }
    }

    // BFS reachability from entrypoints
    let mut reachable = vec![false; code_files_count];
    let has_entrypoints = !config.entrypoints.is_empty();
    if has_entrypoints {
        let mut queue = VecDeque::new();
        for ep in &config.entrypoints {
            let norm_ep = normalize_rel_path(ep);
            if let Some(&idx) = path_to_idx.get(norm_ep.as_str()) {
                if !reachable[idx] {
                    reachable[idx] = true;
                    queue.push_back(idx);
                }
            } else {
                // Fallback suffix match (e.g. `index.ts` matching `src/index.ts` if unambiguous)
                let suffix = format!("/{norm_ep}");
                for (idx, f) in ts_files.iter().enumerate() {
                    if (f.path == norm_ep || f.path.ends_with(&suffix)) && !reachable[idx] {
                        reachable[idx] = true;
                        queue.push_back(idx);
                    }
                }
            }
        }
        while let Some(u) = queue.pop_front() {
            for &v in &adj[u] {
                if !reachable[v] {
                    reachable[v] = true;
                    queue.push_back(v);
                }
            }
        }
    } else {
        reachable.fill(true);
    }

    let reachable_modules = reachable.iter().filter(|&&r| r).count();

    let mut writers = Vec::new();
    let mut readers = Vec::new();
    let mut rpc_calls = Vec::new();

    let mut phantom_tables = Vec::new();
    let mut protected_table_writes = Vec::new();
    let mut unreachable_modules = Vec::new();
    let mut allowed = Vec::new();

    // Track reachable reads and writes per canonical catalog table name
    let mut reachable_written_tables: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut reachable_read_tables: BTreeSet<String> = BTreeSet::new();

    // Precompute bare -> canonical catalog table lookup for non-public schemas
    let mut bare_to_catalog: HashMap<&str, Vec<&str>> = HashMap::new();
    for k in catalog.tables.keys() {
        let bare = k.rsplit('.').next().unwrap_or(k.as_str());
        bare_to_catalog.entry(bare).or_default().push(k.as_str());
    }

    for (idx, f) in ts_files.iter().enumerate() {
        let is_reach = reachable[idx];

        if has_entrypoints && !is_reach && !config.ignore_unreachable.contains(&f.path) {
            if let Some(p) = find_file_pragma(&f.pragmas, "unreachable-module", &f.path) {
                allowed.push(AllowedFinding {
                    rule: "unreachable-module".to_string(),
                    file: f.path.clone(),
                    line: p.line,
                    target: f.path.clone(),
                    reason: p.reason.clone(),
                });
            } else {
                unreachable_modules.push(UnreachableModuleFinding {
                    file: f.path.clone(),
                    message: format!(
                        "module '{}' is unreachable from configured entrypoints",
                        f.path
                    ),
                });
            }
        }

        // Writers
        for w in &f.sql_writes {
            writers.push(TableRefOutput {
                table: w.table.clone(),
                file: f.path.clone(),
                line: w.line,
                operation: w.op.as_str(),
                reachable: is_reach,
            });

            if is_reach {
                record_table_usage(&w.table, &catalog, &bare_to_catalog, |cat_name| {
                    reachable_written_tables
                        .entry(cat_name.to_string())
                        .or_default()
                        .insert(f.path.clone());
                });
            }

            // Phantom table check
            if has_sql_scope
                && !config.ignore_tables.contains(&w.table)
                && !catalog.has_relation(&w.table)
            {
                if let Some(p) = find_near_pragma(
                    &f.pragmas,
                    &f.comment_lines,
                    w.line,
                    &["phantom-table", "phantom-tables"],
                    &w.table,
                ) {
                    allowed.push(AllowedFinding {
                        rule: "phantom-table".to_string(),
                        file: f.path.clone(),
                        line: w.line,
                        target: w.table.clone(),
                        reason: p.reason.clone(),
                    });
                } else {
                    phantom_tables.push(PhantomTableFinding {
                        table: w.table.clone(),
                        file: f.path.clone(),
                        line: w.line,
                        operation: w.op.as_str(),
                        message: format!(
                            "table '{}' is written ({}) in TS/JS but absent from SQL catalog",
                            w.table,
                            w.op.as_str()
                        ),
                    });
                }
            }

            // Protected table write check
            if is_protected_table(&w.table, config) && !is_writer_allowlisted(&w.table, &f.path, config)
            {
                let mut rule_names = vec!["protected-table-write", "protected-table-writes"];
                match w.op {
                    SqlOp::Delete => rule_names.push("protected-delete"),
                    SqlOp::Update => rule_names.push("protected-update"),
                    SqlOp::Truncate => rule_names.push("truncate"),
                    _ => {}
                }
                if let Some(p) = find_near_pragma(
                    &f.pragmas,
                    &f.comment_lines,
                    w.line,
                    &rule_names,
                    &w.table,
                ) {
                    allowed.push(AllowedFinding {
                        rule: "protected-table-write".to_string(),
                        file: f.path.clone(),
                        line: w.line,
                        target: w.table.clone(),
                        reason: p.reason.clone(),
                    });
                } else {
                    protected_table_writes.push(ProtectedTableWriteFinding {
                        table: w.table.clone(),
                        file: f.path.clone(),
                        line: w.line,
                        operation: w.op.as_str(),
                        message: format!(
                            "write ({}) to protected table '{}' outside allowlisted writer files",
                            w.op.as_str(),
                            w.table
                        ),
                    });
                }
            }
        }

        // Readers
        for r in &f.sql_reads {
            readers.push(TableRefOutput {
                table: r.table.clone(),
                file: f.path.clone(),
                line: r.line,
                operation: r.op.as_str(),
                reachable: is_reach,
            });

            if is_reach {
                record_table_usage(&r.table, &catalog, &bare_to_catalog, |cat_name| {
                    reachable_read_tables.insert(cat_name.to_string());
                });
            }

            if has_sql_scope
                && !config.ignore_tables.contains(&r.table)
                && !catalog.has_relation(&r.table)
            {
                if let Some(p) = find_near_pragma(
                    &f.pragmas,
                    &f.comment_lines,
                    r.line,
                    &["phantom-table", "phantom-tables"],
                    &r.table,
                ) {
                    allowed.push(AllowedFinding {
                        rule: "phantom-table".to_string(),
                        file: f.path.clone(),
                        line: r.line,
                        target: r.table.clone(),
                        reason: p.reason.clone(),
                    });
                } else {
                    phantom_tables.push(PhantomTableFinding {
                        table: r.table.clone(),
                        file: f.path.clone(),
                        line: r.line,
                        operation: r.op.as_str(),
                        message: format!(
                            "table '{}' is read ({}) in TS/JS but absent from SQL catalog",
                            r.table,
                            r.op.as_str()
                        ),
                    });
                }
            }
        }

        // RPC calls
        for rpc in &f.rpc_calls {
            rpc_calls.push(RpcCallOutput {
                function: rpc.function.clone(),
                file: f.path.clone(),
                line: rpc.line,
                reachable: is_reach,
            });
        }
    }

    // Orphan tables & write-only tables
    let mut orphan_tables = Vec::new();
    let mut write_only_tables = Vec::new();

    for (name, entry) in &catalog.tables {
        if config.ignore_tables.contains(name) {
            continue;
        }
        let is_read = reachable_read_tables.contains(name);
        let writers_set = reachable_written_tables.get(name);
        let is_written = writers_set.is_some_and(|s| !s.is_empty());

        if !is_read && !is_written {
            let sql_file_pragmas = catalog.sql_pragmas.get(&entry.file);
            if let Some(p) = sql_file_pragmas
                .and_then(|ps| find_sql_pragma(ps, entry.line, &["orphan-table", "orphan-tables"], name))
            {
                allowed.push(AllowedFinding {
                    rule: "orphan-table".to_string(),
                    file: entry.file.clone(),
                    line: entry.line,
                    target: name.clone(),
                    reason: p.reason.clone(),
                });
            } else {
                orphan_tables.push(OrphanTableFinding {
                    table: name.clone(),
                    file: entry.file.clone(),
                    line: entry.line,
                    rls_enabled: entry.rls_enabled,
                    message: format!(
                        "table '{}' is defined in SQL but never read or written by reachable TS/JS",
                        name
                    ),
                });
            }
        } else if is_written && !is_read {
            let writer_files: Vec<String> = writers_set
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();
            write_only_tables.push(WriteOnlyTableFinding {
                table: name.clone(),
                file: entry.file.clone(),
                line: entry.line,
                writers: writer_files,
                message: format!(
                    "table '{}' is written by reachable TS/JS but never read",
                    name
                ),
            });
        }
    }

    // Deterministic sorting for all arrays
    writers.sort_by(|a, b| {
        a.table
            .cmp(&b.table)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.operation.cmp(b.operation))
    });
    readers.sort_by(|a, b| {
        a.table
            .cmp(&b.table)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.operation.cmp(b.operation))
    });
    rpc_calls.sort_by(|a, b| {
        a.function
            .cmp(&b.function)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });
    phantom_tables.sort_by(|a, b| {
        a.table
            .cmp(&b.table)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });
    protected_table_writes.sort_by(|a, b| {
        a.table
            .cmp(&b.table)
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });
    unreachable_modules.sort_by(|a, b| a.file.cmp(&b.file));
    allowed.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.rule.cmp(&b.rule))
    });

    let stats = SeamStats {
        sql_files: sql_files_count,
        sql_statements: catalog.total_statements,
        code_files: code_files_count,
        import_edges,
        reachable_modules,
        tables: catalog.tables.len(),
        views: catalog.views.len(),
        materialized_views: catalog.materialized_views.len(),
        functions: catalog.functions.len(),
        triggers: catalog.triggers.len(),
        writers: writers.len(),
        readers: readers.len(),
        rpc_calls: rpc_calls.len(),
        threads,
    };

    SeamReport {
        stats,
        catalog,
        writers,
        readers,
        rpc_calls,
        findings: SeamFindings {
            phantom_tables,
            orphan_tables,
            write_only_tables,
            unreachable_modules,
            protected_table_writes,
            allowed,
        },
        elapsed_ms,
    }
}

fn record_table_usage<'a, F: FnMut(&'a str)>(
    table: &str,
    catalog: &'a SqlCatalog,
    bare_to_catalog: &HashMap<&str, Vec<&'a str>>,
    mut f: F,
) {
    if let Some((k, _)) = catalog.tables.get_key_value(table) {
        f(k.as_str());
        return;
    }
    if !table.contains('.') {
        if let Some(matches) = bare_to_catalog.get(table) {
            for &cat_name in matches {
                f(cat_name);
            }
        }
    }
}

/// Checks if a table is protected (explicitly configured or matching built-in auth/session guard).
pub fn is_protected_table(table: &str, config: &SeamConfig) -> bool {
    let bare = table.rsplit('.').next().unwrap_or(table);
    if config.protected_tables.contains(table) || config.protected_tables.contains(bare) {
        return true;
    }
    if !config.use_default_protected {
        return false;
    }
    if table.starts_with("auth.") {
        return true;
    }
    is_default_protected_name(bare)
}

fn is_default_protected_name(bare: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        "session",
        "sessions",
        "session_token",
        "session_tokens",
        "refresh_token",
        "refresh_tokens",
        "auth_token",
        "auth_tokens",
        "access_token",
        "access_tokens",
        "api_key",
        "api_keys",
        "credential",
        "credentials",
        "identities",
        "mfa_factors",
    ];
    for suf in SUFFIXES {
        if bare == *suf {
            return true;
        }
        if bare.len() > suf.len() && bare.ends_with(suf) {
            let prefix_end = bare.len() - suf.len();
            if bare.as_bytes()[prefix_end - 1] == b'_' {
                return true;
            }
        }
    }
    false
}

fn is_writer_allowlisted(table: &str, file: &str, config: &SeamConfig) -> bool {
    let bare = table.rsplit('.').next().unwrap_or(table);
    let check = |patterns: &[String]| -> bool {
        patterns.iter().any(|pat| {
            if pat == "*" || pat == file {
                true
            } else if let Some(prefix) = pat.strip_suffix('*') {
                file.starts_with(prefix)
            } else if pat.ends_with('/') {
                file.starts_with(pat.as_str())
            } else {
                false
            }
        })
    };
    if let Some(pats) = config.allowed_writers.get(table) {
        if check(pats) {
            return true;
        }
    }
    if bare != table {
        if let Some(pats) = config.allowed_writers.get(bare) {
            if check(pats) {
                return true;
            }
        }
    }
    false
}

fn pragma_matches_rule(pragma: &AllowPragma, accepted_rules: &[&str], target: &str) -> bool {
    if pragma.reason.trim().is_empty() {
        return false;
    }
    let normalized = pragma
        .rule
        .rsplit('/')
        .next()
        .unwrap_or(pragma.rule.as_str())
        .replace('_', "-");
    for &rule in accepted_rules {
        if normalized == rule || normalized == "*" {
            return true;
        }
        if let Some((r, t)) = normalized.split_once(':') {
            if r == rule && t == target {
                return true;
            }
        }
    }
    false
}

fn find_near_pragma<'a>(
    pragmas: &'a [AllowPragma],
    comment_lines: &[usize],
    line: usize,
    accepted_rules: &[&str],
    target: &str,
) -> Option<&'a AllowPragma> {
    if pragmas.is_empty() {
        return None;
    }
    let mut min_line = line;
    while min_line > 1 && comment_lines.binary_search(&(min_line - 1)).is_ok() {
        min_line -= 1;
    }
    // Also allow pragma on line - 1 (even for inline SQL comments inside a template literal)
    let floor = min_line.min(line.saturating_sub(1));
    pragmas
        .iter()
        .find(|p| p.line >= floor && p.line <= line && pragma_matches_rule(p, accepted_rules, target))
}

fn find_file_pragma<'a>(
    pragmas: &'a [AllowPragma],
    rule: &str,
    target: &str,
) -> Option<&'a AllowPragma> {
    pragmas
        .iter()
        .find(|p| pragma_matches_rule(p, &[rule, "unreachable-modules"], target))
}

fn find_sql_pragma<'a>(
    pragmas: &'a [AllowPragma],
    line: usize,
    accepted_rules: &[&str],
    target: &str,
) -> Option<&'a AllowPragma> {
    let floor = line.saturating_sub(2);
    pragmas
        .iter()
        .find(|p| p.line >= floor && p.line <= line && pragma_matches_rule(p, accepted_rules, target))
}

fn resolve_import(
    importer: &str,
    specifier: &str,
    path_to_idx: &HashMap<&str, usize>,
    aliases: &BTreeMap<String, String>,
) -> Option<usize> {
    // Check path aliases first
    let base_candidate = if specifier.starts_with("./") || specifier.starts_with("../") {
        let dir = match importer.rsplit_once('/') {
            Some((d, _)) => d,
            None => "",
        };
        join_and_normalize(dir, specifier)
    } else {
        let mut aliased = None;
        for (prefix, target) in aliases {
            if let Some(rest) = specifier.strip_prefix(prefix.as_str()) {
                aliased = Some(join_and_normalize(target, rest));
                break;
            }
        }
        aliased?
    };

    if let Some(&idx) = path_to_idx.get(base_candidate.as_str()) {
        return Some(idx);
    }

    // TS ESM extension mapping: `./foo.js` -> `./foo.ts` / `./foo.tsx`
    for (js_ext, ts_exts) in [
        (".js", &[".ts", ".tsx"][..]),
        (".jsx", &[".tsx", ".ts"][..]),
        (".mjs", &[".mts", ".ts"][..]),
        (".cjs", &[".cts", ".ts"][..]),
    ] {
        if let Some(stem) = base_candidate.strip_suffix(js_ext) {
            for ext in ts_exts {
                let mut probe = String::with_capacity(stem.len() + ext.len());
                probe.push_str(stem);
                probe.push_str(ext);
                if let Some(&idx) = path_to_idx.get(probe.as_str()) {
                    return Some(idx);
                }
            }
        }
    }

    const EXTS: &[&str] = &[
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        "/index.ts",
        "/index.tsx",
        "/index.js",
        "/index.jsx",
        "/index.mts",
        "/index.mjs",
    ];
    let mut probe = String::with_capacity(base_candidate.len() + 12);
    for ext in EXTS {
        probe.clear();
        probe.push_str(&base_candidate);
        probe.push_str(ext);
        if let Some(&idx) = path_to_idx.get(probe.as_str()) {
            return Some(idx);
        }
    }
    None
}

fn join_and_normalize(dir: &str, rel: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in dir.split('/') {
        if !seg.is_empty() && seg != "." {
            parts.push(seg);
        }
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    parts.join("/")
}

impl SeamReport {
    pub fn to_json(&self, pretty: bool) -> String {
        let est_cap = 16 * 1024
            + (self.writers.len() + self.readers.len()) * 96
            + self.catalog.tables.len() * 128;
        let mut w = JsonWriter::with_capacity(est_cap, pretty);
        w.begin_object();

        w.write_key("schema", true);
        w.write_str("siso.seam-xray/1");

        // stats
        w.write_key("stats", false);
        w.begin_object();
        w.write_key("sql_files", true);
        w.write_usize(self.stats.sql_files);
        w.write_key("sql_statements", false);
        w.write_usize(self.stats.sql_statements);
        w.write_key("code_files", false);
        w.write_usize(self.stats.code_files);
        w.write_key("import_edges", false);
        w.write_usize(self.stats.import_edges);
        w.write_key("reachable_modules", false);
        w.write_usize(self.stats.reachable_modules);
        w.write_key("tables", false);
        w.write_usize(self.stats.tables);
        w.write_key("views", false);
        w.write_usize(self.stats.views);
        w.write_key("materialized_views", false);
        w.write_usize(self.stats.materialized_views);
        w.write_key("functions", false);
        w.write_usize(self.stats.functions);
        w.write_key("triggers", false);
        w.write_usize(self.stats.triggers);
        w.write_key("writers", false);
        w.write_usize(self.stats.writers);
        w.write_key("readers", false);
        w.write_usize(self.stats.readers);
        w.write_key("rpc_calls", false);
        w.write_usize(self.stats.rpc_calls);
        w.write_key("threads", false);
        w.write_usize(self.stats.threads);
        w.end_object(true);

        // catalog
        w.write_key("catalog", false);
        w.begin_object();
        w.write_key("tables", true);
        w.begin_array();
        for (i, t) in self.catalog.tables.values().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("name", true);
            w.write_str(&t.name);
            w.write_key("file", false);
            w.write_str(&t.file);
            w.write_key("line", false);
            w.write_usize(t.line);
            w.write_key("rls_enabled", false);
            w.write_bool(t.rls_enabled);
            w.write_key("columns", false);
            w.begin_array();
            for (ci, col) in t.columns.iter().enumerate() {
                w.write_elem_sep(ci == 0);
                w.write_str(col);
            }
            w.end_array(!t.columns.is_empty());
            w.end_object(true);
        }
        w.end_array(!self.catalog.tables.is_empty());

        w.write_key("views", false);
        w.begin_array();
        for (i, v) in self.catalog.views.values().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("name", true);
            w.write_str(&v.name);
            w.write_key("file", false);
            w.write_str(&v.file);
            w.write_key("line", false);
            w.write_usize(v.line);
            w.end_object(true);
        }
        w.end_array(!self.catalog.views.is_empty());

        w.write_key("materialized_views", false);
        w.begin_array();
        for (i, v) in self.catalog.materialized_views.values().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("name", true);
            w.write_str(&v.name);
            w.write_key("file", false);
            w.write_str(&v.file);
            w.write_key("line", false);
            w.write_usize(v.line);
            w.end_object(true);
        }
        w.end_array(!self.catalog.materialized_views.is_empty());

        w.write_key("functions", false);
        w.begin_array();
        for (i, f) in self.catalog.functions.values().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("name", true);
            w.write_str(&f.name);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.end_object(true);
        }
        w.end_array(!self.catalog.functions.is_empty());

        w.write_key("triggers", false);
        w.begin_array();
        for (i, tr) in self.catalog.triggers.values().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("name", true);
            w.write_str(&tr.name);
            w.write_key("table", false);
            w.write_str(&tr.table);
            w.write_key("file", false);
            w.write_str(&tr.file);
            w.write_key("line", false);
            w.write_usize(tr.line);
            w.end_object(true);
        }
        w.end_array(!self.catalog.triggers.is_empty());
        w.end_object(true);

        // writers
        w.write_key("writers", false);
        write_table_refs(&mut w, &self.writers);

        // readers
        w.write_key("readers", false);
        write_table_refs(&mut w, &self.readers);

        // rpc_calls
        w.write_key("rpc_calls", false);
        w.begin_array();
        for (i, rpc) in self.rpc_calls.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("function", true);
            w.write_str(&rpc.function);
            w.write_key("file", false);
            w.write_str(&rpc.file);
            w.write_key("line", false);
            w.write_usize(rpc.line);
            w.write_key("reachable", false);
            w.write_bool(rpc.reachable);
            w.end_object(true);
        }
        w.end_array(!self.rpc_calls.is_empty());

        // findings
        w.write_key("findings", false);
        w.begin_object();

        w.write_key("phantom_tables", true);
        w.begin_array();
        for (i, f) in self.findings.phantom_tables.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("table", true);
            w.write_str(&f.table);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.write_key("operation", false);
            w.write_str(f.operation);
            w.write_key("message", false);
            w.write_str(&f.message);
            w.end_object(true);
        }
        w.end_array(!self.findings.phantom_tables.is_empty());

        w.write_key("orphan_tables", false);
        w.begin_array();
        for (i, f) in self.findings.orphan_tables.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("table", true);
            w.write_str(&f.table);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.write_key("rls_enabled", false);
            w.write_bool(f.rls_enabled);
            w.write_key("message", false);
            w.write_str(&f.message);
            w.end_object(true);
        }
        w.end_array(!self.findings.orphan_tables.is_empty());

        w.write_key("write_only_tables", false);
        w.begin_array();
        for (i, f) in self.findings.write_only_tables.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("table", true);
            w.write_str(&f.table);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.write_key("writers", false);
            w.begin_array();
            for (wi, wf) in f.writers.iter().enumerate() {
                w.write_elem_sep(wi == 0);
                w.write_str(wf);
            }
            w.end_array(!f.writers.is_empty());
            w.write_key("message", false);
            w.write_str(&f.message);
            w.end_object(true);
        }
        w.end_array(!self.findings.write_only_tables.is_empty());

        w.write_key("unreachable_modules", false);
        w.begin_array();
        for (i, f) in self.findings.unreachable_modules.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("file", true);
            w.write_str(&f.file);
            w.write_key("message", false);
            w.write_str(&f.message);
            w.end_object(true);
        }
        w.end_array(!self.findings.unreachable_modules.is_empty());

        w.write_key("protected_table_writes", false);
        w.begin_array();
        for (i, f) in self.findings.protected_table_writes.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("table", true);
            w.write_str(&f.table);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.write_key("operation", false);
            w.write_str(f.operation);
            w.write_key("message", false);
            w.write_str(&f.message);
            w.end_object(true);
        }
        w.end_array(!self.findings.protected_table_writes.is_empty());

        w.write_key("allowed", false);
        w.begin_array();
        for (i, f) in self.findings.allowed.iter().enumerate() {
            w.write_elem_sep(i == 0);
            w.begin_object();
            w.write_key("rule", true);
            w.write_str(&f.rule);
            w.write_key("file", false);
            w.write_str(&f.file);
            w.write_key("line", false);
            w.write_usize(f.line);
            w.write_key("target", false);
            w.write_str(&f.target);
            w.write_key("reason", false);
            w.write_str(&f.reason);
            w.end_object(true);
        }
        w.end_array(!self.findings.allowed.is_empty());

        w.end_object(true); // findings

        w.write_key("elapsed_ms", false);
        w.write_u64(self.elapsed_ms);

        w.end_object(true);
        w.into_string()
    }
}

fn write_table_refs(w: &mut JsonWriter, refs: &[TableRefOutput]) {
    w.begin_array();
    for (i, r) in refs.iter().enumerate() {
        w.write_elem_sep(i == 0);
        w.begin_object();
        w.write_key("table", true);
        w.write_str(&r.table);
        w.write_key("file", false);
        w.write_str(&r.file);
        w.write_key("line", false);
        w.write_usize(r.line);
        w.write_key("operation", false);
        w.write_str(r.operation);
        w.write_key("reachable", false);
        w.write_bool(r.reachable);
        w.end_object(true);
    }
    w.end_array(!refs.is_empty());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_catalog::parse_sql_file;
    use crate::ts_scan::scan_ts_file;

    #[test]
    fn planted_bugs_all_caught_and_comments_zero_false_positives() {
        let sql = parse_sql_file(
            "migrations/001.sql".into(),
            r#"
            CREATE TABLE users (id UUID PRIMARY KEY, name TEXT);
            CREATE TABLE protected_sessions (id UUID PRIMARY KEY, user_id UUID);
            CREATE TABLE audit_events (id UUID PRIMARY KEY, payload TEXT);
            CREATE TABLE orphan_archive (id UUID PRIMARY KEY);
            "#,
        );
        let catalog = SqlCatalog::build(vec![sql]);

        let entry = scan_ts_file(
            "src/index.ts".into(),
            r#"
            import { handleUsers } from './users.ts';
            import { cleanSessions } from './auth/session-store.ts';
            export const boot = () => [handleUsers, cleanSessions];
            "#,
        );
        let users = scan_ts_file(
            "src/users.ts".into(),
            r#"
            // INSERT INTO fake_comment_table (id) VALUES (1)
            /* DELETE FROM another_comment_fake */
            export async function handleUsers(db: any, id: string) {
                await db.query(`SELECT id FROM users WHERE id = ${id}`);
                await db.query(`INSERT INTO audit_events (id) VALUES (${id})`);
                await db.query(`SELECT * FROM phantom_widgets WHERE owner = ${id}`);
                await db.query(`DELETE FROM protected_sessions WHERE id = ${id}`);
            }
            "#,
        );
        let allowlisted = scan_ts_file(
            "src/auth/session-store.ts".into(),
            r#"
            export async function cleanSessions(db: any) {
                await db.query('SELECT id FROM protected_sessions WHERE expires_at < now()');
                await db.query('DELETE FROM protected_sessions WHERE expires_at < now()');
            }
            "#,
        );
        let orphan_mod = scan_ts_file(
            "src/dead-module.ts".into(),
            r#"
            export function neverCalled(db: any) {
                return db.query('SELECT * FROM orphan_archive');
            }
            "#,
        );

        let mut cfg = SeamConfig::default();
        cfg.entrypoints.push("src/index.ts".into());
        cfg.protected_tables.insert("protected_sessions".into());
        cfg.allowed_writers.insert(
            "protected_sessions".into(),
            vec!["src/auth/session-store.ts".into()],
        );

        let report = analyze_seams(
            catalog,
            1,
            true,
            vec![entry, users, allowlisted, orphan_mod],
            &cfg,
            1,
            0,
        );

        // 1. Planted phantom table caught; commented-out fake tables produce 0 false positives
        assert_eq!(report.findings.phantom_tables.len(), 1);
        assert_eq!(report.findings.phantom_tables[0].table, "phantom_widgets");

        // 2. Planted DELETE FROM protected_sessions caught in src/users.ts, allowlisted in src/auth/session-store.ts
        assert_eq!(report.findings.protected_table_writes.len(), 1);
        assert_eq!(report.findings.protected_table_writes[0].file, "src/users.ts");
        assert_eq!(
            report.findings.protected_table_writes[0].table,
            "protected_sessions"
        );

        // 3. Planted unreachable module caught
        assert_eq!(report.findings.unreachable_modules.len(), 1);
        assert_eq!(
            report.findings.unreachable_modules[0].file,
            "src/dead-module.ts"
        );

        // 4. orphan_archive is only read by unreachable module -> still flagged as orphan table!
        assert_eq!(report.findings.orphan_tables.len(), 1);
        assert_eq!(report.findings.orphan_tables[0].table, "orphan_archive");

        // 5. audit_events is written by reachable TS but never read -> write_only_tables
        assert_eq!(report.findings.write_only_tables.len(), 1);
        assert_eq!(report.findings.write_only_tables[0].table, "audit_events");
    }

    #[test]
    fn inline_pragma_waives_protected_write_with_reason() {
        let sql = parse_sql_file(
            "migrations/001.sql".into(),
            "CREATE TABLE protected_sessions (id UUID PRIMARY KEY);",
        );
        let catalog = SqlCatalog::build(vec![sql]);
        let ts = scan_ts_file(
            "src/cleanup.ts".into(),
            r#"
            // seam-xray: allow protected-table-write nightly rotation
            export const q1 = `DELETE FROM protected_sessions WHERE expired = true`;
            // seam-xray: allow protected-table-write
            export const q2 = `DELETE FROM protected_sessions WHERE revoked = true`;
            "#,
        );
        let mut cfg = SeamConfig::default();
        cfg.protected_tables.insert("protected_sessions".into());

        let report = analyze_seams(catalog, 1, true, vec![ts], &cfg, 1, 0);
        // q1 is waived (has reason), q2 is NOT waived (missing reason)
        assert_eq!(report.findings.allowed.len(), 1);
        assert_eq!(report.findings.allowed[0].reason, "nightly rotation");
        assert_eq!(report.findings.protected_table_writes.len(), 1);
        assert_eq!(report.findings.protected_table_writes[0].line, 5);
    }
}
