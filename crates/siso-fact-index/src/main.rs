use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use siso_fact_index::{Query, query_repo};

fn read_n_lines(
    lines: &mut impl Iterator<Item = io::Result<String>>,
    n: usize,
) -> io::Result<Vec<String>> {
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        match lines.next() {
            Some(Ok(l)) => out.push(l),
            Some(Err(e)) => return Err(e),
            None => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated request section",
                ));
            }
        }
    }
    Ok(out)
}

fn parse_header_count(line: &str, prefix: &str) -> io::Result<usize> {
    let rest = line
        .strip_prefix(prefix)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, format!("expected {prefix}")))?;
    rest.trim()
        .parse::<usize>()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn run() -> io::Result<()> {
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();

    let root_line = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing ROOT"))??;
    let root = PathBuf::from(
        root_line
            .strip_prefix("ROOT ")
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "expected ROOT <path>"))?,
    );

    let cache_line = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing CACHE"))??;
    let cache_raw = cache_line
        .strip_prefix("CACHE ")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "expected CACHE <path>"))?;
    let cache = if cache_raw.is_empty() {
        None
    } else {
        Some(PathBuf::from(cache_raw))
    };

    let files_hdr = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing FILES"))??;
    let files = read_n_lines(&mut lines, parse_header_count(&files_hdr, "FILES ")?)?;

    let q1_hdr = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing Q_FILE_SINGLE"))??;
    let file_single = read_n_lines(&mut lines, parse_header_count(&q1_hdr, "Q_FILE_SINGLE ")?)?;

    let q2_hdr = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing Q_FILE_PAIR"))??;
    let file_pair = read_n_lines(&mut lines, parse_header_count(&q2_hdr, "Q_FILE_PAIR ")?)?;

    let q3_hdr = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing Q_TWO_SEG"))??;
    let two_seg = read_n_lines(&mut lines, parse_header_count(&q3_hdr, "Q_TWO_SEG ")?)?;

    let q4_hdr = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "missing Q_ONE_SEG"))??;
    let one_seg = read_n_lines(&mut lines, parse_header_count(&q4_hdr, "Q_ONE_SEG ")?)?;

    let query = Query {
        file_single,
        file_pair,
        two_seg,
        one_seg,
    };

    let matched = query_repo(&root, cache.as_deref(), &files, &query)?;
    let stdout = io::stdout();
    let mut w = BufWriter::new(stdout.lock());
    for rel in matched {
        writeln!(w, "{rel}")?;
    }
    w.flush()
}

fn main() -> ExitCode {
    if std::env::args_os().skip(1).eq(["--version"]) {
        println!(concat!(
            env!("CARGO_PKG_NAME"),
            " ",
            env!("CARGO_PKG_VERSION")
        ));
        return ExitCode::SUCCESS;
    }
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("siso-fact-index: {err}");
            ExitCode::FAILURE
        }
    }
}
