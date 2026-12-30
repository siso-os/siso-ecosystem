//! siso-sqlcheck [--additive] [--require-rls] [--rls-exempt a,b]
//!               [--protected-tables a,b] FILE_OR_DIRECTORY...
//! Explicit inputs retain argument order. Directory entries sort by path.
mod lexer;
mod parser;
mod rules;

use rules::{Migration, Options, Report};
use std::{env, fmt::Write, fs, path::Path, process::ExitCode, thread, time::Instant};

fn collect(path: &Path, paths: &mut Vec<String>) -> Result<(), String> {
    let error = |e: std::io::Error| format!("{}: {e}", path.display());
    let metadata = path.symlink_metadata().map_err(error)?;
    if metadata.is_dir() {
        let mut children = fs::read_dir(path)
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        children.sort_by_key(|child| child.file_name());
        for child in children {
            let kind = child.file_type().map_err(error)?;
            let path = child.path();
            if kind.is_dir() {
                collect(&path, paths)?;
            } else if path.extension().is_some_and(|e| e == "sql") {
                if !kind.is_file() {
                    return Err(format!("{}: expected regular file", path.display()));
                }
                paths.push(path.to_str().ok_or("non-UTF8 path")?.into());
            }
        }
    } else if metadata.is_file() {
        paths.push(path.to_str().ok_or("non-UTF8 path")?.into());
    } else {
        return Err(format!(
            "{}: expected regular file or directory",
            path.display()
        ));
    }
    Ok(())
}
fn args() -> Result<(Options, Vec<String>), String> {
    let mut opt = Options::default();
    let mut paths = Vec::new();
    let mut args = env::args().skip(1);
    let mut positional = false;
    while let Some(arg) = args.next() {
        if positional || !arg.starts_with('-') {
            collect(Path::new(&arg), &mut paths)?;
            continue;
        }
        match arg.as_str() {
            "--" => positional = true,
            "--require-rls" => opt.require_rls = true,
            "--additive" => opt.additive = true,
            "--protected-tables" | "--rls-exempt" => {
                let set = if arg == "--rls-exempt" {
                    &mut opt.exempt
                } else {
                    &mut opt.protected
                };
                let names = args.next().ok_or("expected table names")?;
                for name in names.split(',') {
                    let name = name.trim().replace('"', "").to_ascii_lowercase();
                    if name.is_empty() || name.starts_with('-') {
                        return Err("invalid table list".into());
                    }
                    set.insert(name);
                }
            }
            _ => return Err(format!("unknown option {arg}")),
        }
    }
    if paths.is_empty() {
        return Err("expected SQL files or a migrations directory".into());
    }
    Ok((opt, paths))
}

fn parse(path: &str) -> Result<Migration, String> {
    let source = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let lexed = lexer::lex(&source).map_err(|e| format!("{path}: {e}"))?;
    let mut statements = Vec::with_capacity(lexed.statements.len());
    for (line, tokens) in lexed.statements {
        let node = parser::parse(&tokens).map_err(|e| format!("{path}:{line}: {e}"))?;
        statements.push((line, node));
    }
    Ok(Migration {
        path: path.into(),
        statements,
        markers: lexed.markers,
        comments: lexed.comments,
    })
}

fn migrations(paths: &[String]) -> Result<Vec<Migration>, String> {
    let workers = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(16)
        .min(paths.len());
    if workers == 1 {
        return paths.iter().map(|path| parse(path)).collect();
    }
    thread::scope(|scope| {
        let jobs = paths
            .chunks(paths.len().div_ceil(workers))
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|p| parse(p))
                        .collect::<Result<Vec<_>, _>>()
                })
            })
            .collect::<Vec<_>>();
        let mut files = Vec::with_capacity(paths.len());
        for job in jobs {
            files.extend(job.join().map_err(|_| "parser failed")??);
        }
        Ok(files)
    })
}

fn string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\0'..='\x1f' => write!(out, "\\u{:04x}", c as u32).unwrap(),
            _ => out.push(c),
        }
    }
    out.push('"');
}
fn array<T>(
    out: &mut String,
    items: impl IntoIterator<Item = T>,
    mut emit: impl FnMut(&mut String, T),
) {
    out.push('[');
    for (i, item) in items.into_iter().enumerate() {
        if i > 0 {
            out.push(',')
        }
        emit(out, item)
    }
    out.push(']');
}
fn json(files: &[Migration], count: usize, report: &Report, start: Instant) -> String {
    let mut out = format!(
        r#"{{"files":{},"statements":{count},"catalog":{{"tables":"#,
        files.len()
    );
    out.reserve(report.catalog.len() * 512);
    array(&mut out, &report.catalog, |out, (name, t)| {
        out.push_str(r#"{"schema":"#);
        string(out, &name.schema);
        out.push_str(r#","table":"#);
        string(out, &name.table);
        out.push_str(r#","columns":"#);
        array(out, &t.columns, |o, s| string(o, s));
        out.push_str(r#","constraints":"#);
        array(out, &t.constraints, |o, c| {
            o.push_str(r#"{"name":"#);
            if let Some(n) = &c.name {
                string(o, n)
            } else {
                o.push_str("null")
            }
            o.push_str(r#","kind":"#);
            string(o, c.kind);
            write!(o, r#","valid":{}}}"#, c.valid).unwrap();
        });
        out.push_str(r#","policies":"#);
        array(out, &t.policies, |o, s| string(o, s));
        write!(out, r#","rls":{}}}"#, t.rls).unwrap();
    });
    out.push('}');
    for (key, accepted) in [("findings", false), ("allowed", true)] {
        write!(out, r#","{key}":"#).unwrap();
        array(
            &mut out,
            report
                .findings
                .iter()
                .filter(|f| f.reason.is_some() == accepted),
            |out, f| {
                out.push_str(r#"{"tool":"guard","rule":"#);
                string(out, f.rule);
                out.push_str(r#","file":"#);
                string(out, &files[f.file].path);
                write!(out, r#","line":{},"message":"#, f.line).unwrap();
                string(out, &f.message);
                if let Some(reason) = &f.reason {
                    out.push_str(r#","reason":"#);
                    string(out, reason)
                }
                out.push('}');
            },
        );
    }
    write!(
        out,
        r#","elapsed_ms":{:.3}}}"#,
        start.elapsed().as_secs_f64() * 1000.
    )
    .unwrap();
    out
}
fn run() -> Result<u8, String> {
    let start = Instant::now();
    let (options, paths) = args()?;
    let files = migrations(&paths)?;
    let count = files.iter().map(|f| f.statements.len()).sum();
    if count == 0 {
        return Err("no SQL statements checked".into());
    }
    let report = rules::check(&files, &options)?;
    println!("{}", json(&files, count, &report, start));
    Ok(u8::from(report.findings.iter().any(|f| f.reason.is_none())))
}
fn main() -> ExitCode {
    if env::args_os().skip(1).eq(["--version"]) {
        println!(concat!(
            env!("CARGO_PKG_NAME"),
            " ",
            env!("CARGO_PKG_VERSION")
        ));
        return ExitCode::SUCCESS;
    }
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("siso-sqlcheck: {e}");
            ExitCode::from(2)
        }
    }
}
