mod graph;
mod json;
mod sql_catalog;
mod ts_scan;

use std::collections::HashSet;
use std::env;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Instant;

use crate::graph::{
    SeamConfig, analyze_seams, canonical_table_key, normalize_rel_path, parse_config_json,
};
use crate::sql_catalog::{ParsedSqlFile, SqlCatalog, parse_sql_file};
use crate::ts_scan::{ScannedTsFile, scan_ts_file};

const VERSION: &str = env!("CARGO_PKG_VERSION");

const USAGE: &str = "\
siso-seam-xray — Zero-dependency pure-Rust TS/JS + PostgreSQL Static Seam X-Ray

Usage:
  siso-seam-xray [OPTIONS]

Options:
  --root <dir>                  Repository root for relative paths (default: .)
  --sql-dirs <dir>[,<dir>...]   SQL migration directory (repeatable or comma-separated)
  --code-dirs <dir>[,<dir>...]  TS/JS source directory (repeatable or comma-separated)
  --entrypoints <file>[,...]    Entrypoint module path(s) for BFS reachability (repeatable)
  --config <json-file>          Optional JSON configuration file
  --protect <table>             Mark table as protected (repeatable)
  --allow-writer <table>=<path> Allow file/prefix to write to a protected table (repeatable)
  --no-default-protected        Disable built-in auth/session protected table guard
  --fail-on-findings            Exit 1 when blocking findings are present
  --pretty                      Pretty-print JSON output
  --threads <n>                 Worker thread count (default: available parallelism)
  -h, --help                    Print usage
  -V, --version                 Print version
";

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".out",
    "target",
    "dist",
    "build",
    "coverage",
    ".siso",
    "scratch",
];

#[derive(Debug, Default)]
struct CliArgs {
    root: PathBuf,
    sql_dirs: Vec<String>,
    code_dirs: Vec<String>,
    entrypoints: Vec<String>,
    config_path: Option<PathBuf>,
    protect: Vec<String>,
    allow_writers: Vec<(String, String)>,
    no_default_protected: bool,
    fail_on_findings: bool,
    pretty: bool,
    threads: Option<usize>,
    show_help: bool,
    show_version: bool,
}

fn parse_args(args: &[String]) -> Result<CliArgs, String> {
    let mut cli = CliArgs {
        root: PathBuf::from("."),
        ..Default::default()
    };
    let mut i = 0usize;
    while i < args.len() {
        let flag = args[i].as_str();
        match flag {
            "-h" | "--help" => {
                cli.show_help = true;
                return Ok(cli);
            }
            "-V" | "--version" => {
                cli.show_version = true;
                return Ok(cli);
            }
            "--fail-on-findings" => {
                cli.fail_on_findings = true;
                i += 1;
            }
            "--pretty" => {
                cli.pretty = true;
                i += 1;
            }
            "--no-default-protected" => {
                cli.no_default_protected = true;
                i += 1;
            }
            "--root" => {
                let val = next_arg(args, &mut i, flag)?;
                cli.root = PathBuf::from(val);
            }
            "--config" => {
                let val = next_arg(args, &mut i, flag)?;
                cli.config_path = Some(PathBuf::from(val));
            }
            "--threads" => {
                let val = next_arg(args, &mut i, flag)?;
                let parsed = val
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --threads value: {val}"))?;
                if parsed == 0 {
                    return Err("--threads must be >= 1".to_string());
                }
                cli.threads = Some(parsed);
            }
            "--sql-dirs" => {
                let vals = collect_flag_values(args, &mut i, flag)?;
                cli.sql_dirs.extend(vals);
            }
            "--code-dirs" => {
                let vals = collect_flag_values(args, &mut i, flag)?;
                cli.code_dirs.extend(vals);
            }
            "--entrypoints" => {
                let vals = collect_flag_values(args, &mut i, flag)?;
                cli.entrypoints.extend(vals);
            }
            "--protect" => {
                let vals = collect_flag_values(args, &mut i, flag)?;
                cli.protect.extend(vals);
            }
            "--allow-writer" => {
                let val = next_arg(args, &mut i, flag)?;
                let (tbl, path) = val.split_once('=').ok_or_else(|| {
                    format!("--allow-writer expects <table>=<path>, got '{val}'")
                })?;
                cli.allow_writers
                    .push((tbl.to_string(), path.to_string()));
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }
    Ok(cli)
}

fn next_arg<'a>(args: &'a [String], i: &mut usize, flag: &str) -> Result<&'a str, String> {
    if *i + 1 >= args.len() {
        return Err(format!("missing value for {flag}"));
    }
    let val = args[*i + 1].as_str();
    if val.starts_with("--") {
        return Err(format!("missing value for {flag}"));
    }
    *i += 2;
    Ok(val)
}

/// Supports both `--sql-dirs a,b` and `--sql-dirs a b` (consumes non-flag tokens after the flag).
fn collect_flag_values(args: &[String], i: &mut usize, flag: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut j = *i + 1;
    while j < args.len() && !args[j].starts_with('-') {
        for part in args[j].split(',') {
            let p = part.trim();
            if !p.is_empty() {
                out.push(p.to_string());
            }
        }
        j += 1;
    }
    if out.is_empty() {
        return Err(format!("missing value for {flag}"));
    }
    *i = j;
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileKind {
    Sql,
    TsJs,
}

#[derive(Debug, Clone)]
struct WorkItem {
    abs_path: PathBuf,
    rel_path: String,
    kind: FileKind,
}

fn resolve_dir(root: &Path, dir: &str) -> PathBuf {
    let p = Path::new(dir);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    }
}

fn rel_posix_path(root: &Path, abs: &Path) -> String {
    let rel = abs.strip_prefix(root).unwrap_or(abs);
    normalize_rel_path(&rel.to_string_lossy())
}

fn is_ts_js_file(name: &str) -> bool {
    if name.ends_with(".d.ts") || name.ends_with(".d.mts") || name.ends_with(".d.cts") {
        return false;
    }
    name.ends_with(".ts")
        || name.ends_with(".tsx")
        || name.ends_with(".mts")
        || name.ends_with(".cts")
        || name.ends_with(".js")
        || name.ends_with(".jsx")
        || name.ends_with(".mjs")
        || name.ends_with(".cjs")
}

fn walk_dir_collect(
    root: &Path,
    dir: &Path,
    kind: FileKind,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<WorkItem>,
) -> Result<(), String> {
    if !dir.exists() {
        return Err(format!("directory does not exist: {}", dir.display()));
    }
    let meta = fs::metadata(dir)
        .map_err(|e| format!("cannot stat {}: {e}", dir.display()))?;
    if meta.is_file() {
        let name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let matches = match kind {
            FileKind::Sql => name.ends_with(".sql"),
            FileKind::TsJs => is_ts_js_file(name),
        };
        if matches && seen.insert(dir.to_path_buf()) {
            out.push(WorkItem {
                rel_path: rel_posix_path(root, dir),
                abs_path: dir.to_path_buf(),
                kind,
            });
        }
        return Ok(());
    }

    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let entries = fs::read_dir(&cur)
            .map_err(|e| format!("cannot read directory {}: {e}", cur.display()))?;
        for entry_res in entries {
            let entry = entry_res
                .map_err(|e| format!("error reading entry in {}: {e}", cur.display()))?;
            let path = entry.path();
            let ft = entry
                .file_type()
                .map_err(|e| format!("cannot read file type for {}: {e}", path.display()))?;
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name_str) {
                    stack.push(path);
                }
            } else if ft.is_file() {
                let matches = match kind {
                    FileKind::Sql => name_str.ends_with(".sql"),
                    FileKind::TsJs => is_ts_js_file(name_str),
                };
                if matches && seen.insert(path.clone()) {
                    out.push(WorkItem {
                        rel_path: rel_posix_path(root, &path),
                        abs_path: path,
                        kind,
                    });
                }
            }
        }
    }
    Ok(())
}

fn run(raw_args: &[String]) -> Result<ExitCode, String> {
    let started = Instant::now();
    let cli = parse_args(raw_args)?;

    if cli.show_help {
        print!("{USAGE}");
        return Ok(ExitCode::SUCCESS);
    }
    if cli.show_version {
        println!("siso-seam-xray {VERSION}");
        return Ok(ExitCode::SUCCESS);
    }

    let root = fs::canonicalize(&cli.root)
        .map_err(|e| format!("invalid --root {}: {e}", cli.root.display()))?;

    let mut config = if let Some(cfg_path) = &cli.config_path {
        let abs_cfg = if cfg_path.is_absolute() {
            cfg_path.clone()
        } else {
            root.join(cfg_path)
        };
        let raw = fs::read_to_string(&abs_cfg)
            .map_err(|e| format!("cannot read config {}: {e}", abs_cfg.display()))?;
        parse_config_json(&raw)
            .map_err(|e| format!("invalid config {}: {e}", abs_cfg.display()))?
    } else {
        SeamConfig::default()
    };

    // Merge CLI flags into config
    config.sql_dirs.extend(cli.sql_dirs);
    config.code_dirs.extend(cli.code_dirs);
    for ep in cli.entrypoints {
        config.entrypoints.push(normalize_rel_path(&ep));
    }
    for tbl in cli.protect {
        config.protected_tables.insert(canonical_table_key(&tbl));
    }
    for (tbl, path) in cli.allow_writers {
        config
            .allowed_writers
            .entry(canonical_table_key(&tbl))
            .or_default()
            .push(normalize_rel_path(&path));
    }
    if cli.no_default_protected {
        config.use_default_protected = false;
    }

    if config.sql_dirs.is_empty() && config.code_dirs.is_empty() {
        return Err("at least one of --sql-dirs or --code-dirs (or --config) is required".to_string());
    }

    let mut work: Vec<WorkItem> = Vec::with_capacity(2048);
    let mut seen_sql = HashSet::with_capacity(512);
    let mut seen_ts = HashSet::with_capacity(2048);

    for d in &config.sql_dirs {
        let abs = resolve_dir(&root, d);
        walk_dir_collect(&root, &abs, FileKind::Sql, &mut seen_sql, &mut work)?;
    }
    let sql_files_count = work.len();

    for d in &config.code_dirs {
        let abs = resolve_dir(&root, d);
        walk_dir_collect(&root, &abs, FileKind::TsJs, &mut seen_ts, &mut work)?;
    }

    let num_threads = cli
        .threads
        .unwrap_or_else(|| {
            thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
        })
        .min(work.len().max(1));

    // ONE single parallel native pass across all SQL migrations AND TS/JS modules via std::thread::scope!
    let next_idx = AtomicUsize::new(0);
    let chunk_size = 16usize;
    let work_ref = &work;

    let mut all_sql: Vec<ParsedSqlFile> = Vec::with_capacity(sql_files_count);
    let mut all_ts: Vec<ScannedTsFile> = Vec::with_capacity(work.len() - sql_files_count);
    let mut read_errors: Vec<String> = Vec::new();

    thread::scope(|s| {
        let mut handles = Vec::with_capacity(num_threads);
        for _ in 0..num_threads {
            let counter = &next_idx;
            handles.push(s.spawn(move || {
                let mut local_sql = Vec::new();
                let mut local_ts = Vec::new();
                let mut local_errs = Vec::new();
                let mut buf = String::with_capacity(16 * 1024);
                let total = work_ref.len();
                loop {
                    let start = counter.fetch_add(chunk_size, Ordering::Relaxed);
                    if start >= total {
                        break;
                    }
                    let end = (start + chunk_size).min(total);
                    for item in &work_ref[start..end] {
                        buf.clear();
                        let read_res = File::open(&item.abs_path)
                            .and_then(|mut f| f.read_to_string(&mut buf));
                        match read_res {
                            Ok(_) => match item.kind {
                                FileKind::Sql => {
                                    local_sql.push(parse_sql_file(item.rel_path.clone(), &buf));
                                }
                                FileKind::TsJs => {
                                    local_ts.push(scan_ts_file(item.rel_path.clone(), &buf));
                                }
                            },
                            Err(e) => {
                                local_errs.push(format!(
                                    "failed to read {}: {e}",
                                    item.abs_path.display()
                                ));
                            }
                        }
                    }
                }
                (local_sql, local_ts, local_errs)
            }));
        }

        for h in handles {
            if let Ok((lsql, lts, lerrs)) = h.join() {
                all_sql.extend(lsql);
                all_ts.extend(lts);
                read_errors.extend(lerrs);
            }
        }
    });

    if !read_errors.is_empty() {
        return Err(read_errors.join("; "));
    }

    let catalog = SqlCatalog::build(all_sql);
    let has_sql_scope = !config.sql_dirs.is_empty();

    let mut report = analyze_seams(
        catalog,
        sql_files_count,
        has_sql_scope,
        all_ts,
        &config,
        num_threads,
        0,
    );
    report.elapsed_ms = started.elapsed().as_millis() as u64;

    let json_out = report.to_json(cli.pretty);
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(json_out.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();

    if cli.fail_on_findings && report.findings.blocking_count() > 0 {
        Ok(ExitCode::from(1))
    } else {
        Ok(ExitCode::SUCCESS)
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(code) => code,
        Err(msg) => {
            eprintln!("siso-seam-xray error: {msg}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse_json;

    #[test]
    fn cli_arg_parsing_and_validation() {
        let ok = parse_args(&[
            "--root".into(),
            ".".into(),
            "--sql-dirs".into(),
            "sql/a,sql/b".into(),
            "--code-dirs".into(),
            "src".into(),
            "--entrypoints".into(),
            "src/index.ts".into(),
            "--protect".into(),
            "protected_sessions".into(),
            "--allow-writer".into(),
            "protected_sessions=src/auth.ts".into(),
            "--fail-on-findings".into(),
        ])
        .expect("valid args");
        assert_eq!(ok.sql_dirs, vec!["sql/a", "sql/b"]);
        assert_eq!(ok.code_dirs, vec!["src"]);
        assert_eq!(ok.entrypoints, vec!["src/index.ts"]);
        assert_eq!(ok.protect, vec!["protected_sessions"]);
        assert_eq!(
            ok.allow_writers,
            vec![("protected_sessions".into(), "src/auth.ts".into())]
        );
        assert!(ok.fail_on_findings);

        assert!(parse_args(&["--unknown-flag".into()]).is_err());
        assert!(parse_args(&["--allow-writer".into(), "missing_eq".into()]).is_err());
    }

    #[test]
    fn report_json_roundtrips_cleanly_and_is_deterministic() {
        let sql = parse_sql_file(
            "migrations/001.sql".into(),
            "CREATE TABLE items (id UUID PRIMARY KEY, title TEXT);\nALTER TABLE items ENABLE ROW LEVEL SECURITY;",
        );
        let cat = SqlCatalog::build(vec![sql]);
        let ts = scan_ts_file(
            "src/index.ts".into(),
            "export const q = `SELECT id FROM items`; export const w = `INSERT INTO items (id) VALUES ($1)`;",
        );
        let mut cfg = SeamConfig::default();
        cfg.entrypoints.push("src/index.ts".into());
        let report = analyze_seams(cat, 1, true, vec![ts], &cfg, 2, 7);
        let json_str = report.to_json(false);
        let parsed = parse_json(&json_str).expect("valid emitted json");
        let obj = parsed.as_object().expect("root object");
        assert_eq!(
            obj.get("schema").and_then(|v| v.as_str()),
            Some("siso.seam-xray/1")
        );
        assert_eq!(report.findings.blocking_count(), 0);
        // Byte-for-byte determinism check
        assert_eq!(json_str, report.to_json(false));
    }

    #[test]
    fn dropped_table_becomes_phantom_in_ts() {
        let m1 = parse_sql_file(
            "001_create.sql".into(),
            "CREATE TABLE legacy_cards (id INT PRIMARY KEY); CREATE TABLE active_cards (id INT PRIMARY KEY);",
        );
        let m2 = parse_sql_file("002_drop.sql".into(), "DROP TABLE legacy_cards;");
        let cat = SqlCatalog::build(vec![m2, m1]); // intentionally unsorted input
        assert!(!cat.tables.contains_key("legacy_cards"));
        assert!(cat.tables.contains_key("active_cards"));

        let ts = scan_ts_file(
            "src/cards.ts".into(),
            "export const a = `SELECT * FROM active_cards`; export const b = `SELECT * FROM legacy_cards`;",
        );
        let cfg = SeamConfig::default();
        let report = analyze_seams(cat, 2, true, vec![ts], &cfg, 1, 0);
        assert_eq!(report.findings.phantom_tables.len(), 1);
        assert_eq!(report.findings.phantom_tables[0].table, "legacy_cards");
    }

    #[test]
    fn nested_template_literals_and_inline_sql_safety_pragma() {
        let sql = parse_sql_file(
            "001.sql".into(),
            "CREATE TABLE protected_sessions (id UUID PRIMARY KEY); CREATE TABLE orders (id UUID PRIMARY KEY);",
        );
        let cat = SqlCatalog::build(vec![sql]);
        let ts = scan_ts_file(
            "src/nested.ts".into(),
            r#"
            const filter = `status = 'open'`;
            export async function run(db: any, id: string) {
                await db.query(`SELECT id FROM orders WHERE ${filter} AND id = ${id}`);
                await db.query(`
                    -- sql-safety: allow protected-delete scheduled session purge
                    DELETE FROM protected_sessions WHERE id = ${id}
                `);
                await db.query(`SELECT id FROM protected_sessions WHERE id = ${id}`);
            }
            "#,
        );
        let cfg = SeamConfig::default();
        let report = analyze_seams(cat, 1, true, vec![ts], &cfg, 1, 0);
        assert_eq!(report.findings.protected_table_writes.len(), 0);
        assert_eq!(report.findings.allowed.len(), 1);
        assert_eq!(report.findings.phantom_tables.len(), 0);
        assert_eq!(report.findings.orphan_tables.len(), 0);
    }
}
