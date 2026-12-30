//! CLI entry point for `siso-fast-graph`.
//! Subcommands: `wire-graph`, `impact-graph`, `scan-imports`, `bench`.

#![forbid(unsafe_code)]

use std::io::{self, Write as _};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use siso_fast_graph::config::{GraphConfig, Layer};
use siso_fast_graph::default_threads;
use siso_fast_graph::impact_graph::build_impact_graph_disk;
use siso_fast_graph::wire_graph::run_wire_graph;
use siso_fast_graph::{format_scan_imports_json, scan_imports_repo};

const USAGE: &str = "\
usage: siso-fast-graph <subcommand> [options]

subcommands:
  wire-graph    [--strict] [--format json|text] [--explain FILE]
  impact-graph  [--summary]
  scan-imports
  bench         [--runs N]

options for every subcommand:
  --repo DIR | --root DIR       the repository (default: .)
  --threads N
  --config FILE                 default: fast-graph.json in the repository, when there is one

options that replace a key of the config (a, b are top-level folders):
  --roots FILE,...              files production starts (default: main, bin and exports of every package.json)
  --scope a,b                   folders that hold the code that ships (default: all)
  --isolate a,b                 folders whose direct children may not import each other
  --layer LOWER:UPPER,...       LOWER may not import UPPER; repeat for more
  --test-paths PREFIX,...       more paths that hold test code
  --impact-roots a,b            folders of the impact graph (default: all)
  --max-unused N                fail when more files than this are used by nothing but tests
";

struct Opts {
    repo: PathBuf,
    strict: bool,
    format_text: bool,
    summary_only: bool,
    explain: Option<String>,
    threads: usize,
    cfg: GraphConfig,
    runs: usize,
}

fn list(val: &str) -> Vec<String> {
    val.split(',').filter(|s| !s.is_empty()).map(str::to_string).collect()
}

fn number(flag: &str, val: &str, min: usize) -> Result<usize, String> {
    val.parse().ok().filter(|n| *n >= min).ok_or_else(|| format!("{flag} needs a whole number from {min}: {val}"))
}

fn parse_opts(args: &[String]) -> Result<Opts, String> {
    let mut opts = Opts {
        repo: PathBuf::from("."),
        strict: false,
        format_text: false,
        summary_only: false,
        explain: None,
        threads: default_threads(),
        cfg: GraphConfig::default(),
        runs: 3,
    };
    let mut config: Option<PathBuf> = None;
    let mut over: Vec<(&str, &str)> = Vec::new();
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--strict" => opts.strict = true,
            "--summary" => opts.summary_only = true,
            flag => {
                let known = [
                    "--repo",
                    "--root",
                    "--format",
                    "--explain",
                    "--threads",
                    "--runs",
                    "--config",
                    "--roots",
                    "--scope",
                    "--isolate",
                    "--layer",
                    "--test-paths",
                    "--impact-roots",
                    "--max-unused",
                ];
                if !known.contains(&flag) {
                    return Err(format!("unknown argument: {flag}"));
                }
                let val = it.next().ok_or_else(|| format!("missing value for {flag}"))?;
                match flag {
                    "--repo" | "--root" => opts.repo = PathBuf::from(val),
                    "--format" => match val.as_str() {
                        "json" => opts.format_text = false,
                        "text" => opts.format_text = true,
                        other => return Err(format!("invalid --format value: {other}")),
                    },
                    "--explain" => opts.explain = Some(val.clone()),
                    "--threads" => opts.threads = number(flag, val, 1)?,
                    "--runs" => opts.runs = number(flag, val, 1)?,
                    "--config" => config = Some(PathBuf::from(val)),
                    _ => over.push((flag, val)),
                }
            }
        }
    }
    if !opts.repo.exists() {
        return Err(format!("repo directory does not exist: {}", opts.repo.display()));
    }
    let mut cfg = GraphConfig::load(&opts.repo, config.as_deref())?;
    if over.iter().any(|(flag, _)| *flag == "--layer") {
        cfg.layers.clear();
    }
    for (flag, val) in over {
        match flag {
            "--roots" => cfg.roots = list(val),
            "--scope" => cfg.scope = list(val),
            "--isolate" => cfg.isolated = list(val),
            "--test-paths" => cfg.test_paths = list(val),
            "--impact-roots" => cfg.impact_roots = list(val),
            "--max-unused" => cfg.max_unused = Some(number(flag, val, 0)?),
            _ => {
                let (lower, upper) =
                    val.split_once(':').ok_or_else(|| format!("--layer needs LOWER:UPPER,...: {val}"))?;
                cfg.layers.push(Layer { lower: lower.to_string(), upper: list(upper) });
            }
        }
    }
    opts.cfg = cfg;
    Ok(opts)
}

fn write_stdout(s: &str) -> Result<(), String> {
    let mut out = io::stdout().lock();
    out.write_all(s.as_bytes()).map_err(|e| format!("stdout write failed: {e}"))
}

fn run_cli() -> Result<u8, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first() else {
        let _ = io::stderr().write_all(USAGE.as_bytes());
        return Ok(2);
    };
    let rest = args.get(1..).unwrap_or(&[]);
    if cmd == "--version" && rest.is_empty() {
        write_stdout(concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION"), "\n"))?;
        return Ok(0);
    }
    let opts = parse_opts(rest)?;
    match cmd.as_str() {
        "wire-graph" => {
            let report = run_wire_graph(&opts.repo, opts.threads, &opts.cfg)?;
            if let Some(file) = &opts.explain {
                write_stdout(&report.explain(file))?;
                return Ok(0);
            }
            let body = if opts.format_text { report.to_text() } else { report.to_json() };
            write_stdout(&body)?;
            Ok(if opts.strict && !report.failures.is_empty() { 1 } else { 0 })
        }
        "impact-graph" => {
            let graph = build_impact_graph_disk(&opts.repo, opts.threads, &opts.cfg)?;
            let body = if opts.summary_only { graph.to_summary_json() } else { graph.to_json() };
            write_stdout(&body)?;
            Ok(0)
        }
        "scan-imports" => {
            let scanned = scan_imports_repo(&opts.repo, opts.threads)?;
            write_stdout(&format_scan_imports_json(&scanned))?;
            Ok(0)
        }
        "bench" => {
            let mut wire_ms = Vec::with_capacity(opts.runs);
            let mut impact_ms = Vec::with_capacity(opts.runs);
            let mut scan_ms = Vec::with_capacity(opts.runs);
            let mut last_wire = None;
            let mut last_impact = None;
            let mut last_scan_count = 0usize;
            for _ in 0..opts.runs {
                let t0 = Instant::now();
                let w = run_wire_graph(&opts.repo, opts.threads, &opts.cfg)?;
                wire_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
                last_wire = Some(w);

                let t1 = Instant::now();
                let imp = build_impact_graph_disk(&opts.repo, opts.threads, &opts.cfg)?;
                impact_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
                last_impact = Some(imp);

                let t2 = Instant::now();
                let sc = scan_imports_repo(&opts.repo, opts.threads)?;
                scan_ms.push(t2.elapsed().as_secs_f64() * 1000.0);
                last_scan_count = sc.len();
            }
            let fmt_arr =
                |vals: &[f64]| -> String { vals.iter().map(|v| format!("{v:.2}")).collect::<Vec<_>>().join(",") };
            let min_of = |vals: &[f64]| -> f64 { vals.iter().copied().fold(f64::INFINITY, f64::min) };
            let (roots, loaded, product, test_only, failures) = match last_wire {
                Some(w) => {
                    (w.prod_roots.len(), w.reachable_count, w.product_count, w.test_only.len(), w.failures.len())
                }
                None => (0, 0, 0, 0, 0),
            };
            let (imp_files, imp_edges, imp_tests) = match last_impact {
                Some(g) => (g.files.len(), g.edge_count, g.tests.len()),
                None => (0, 0, 0),
            };
            let out = format!(
                "{{\"threads\":{},\"runs\":{},\"wireGraphMs\":[{}],\"wireGraphMinMs\":{:.2},\"impactGraphMs\":[{}],\"impactGraphMinMs\":{:.2},\"scanImportsMs\":[{}],\"scanImportsMinMs\":{:.2},\"wire\":{{\"roots\":{},\"loaded\":{},\"product\":{},\"testOnly\":{},\"failures\":{}}},\"impact\":{{\"files\":{},\"edges\":{},\"tests\":{}}},\"scanFiles\":{}}}\n",
                opts.threads,
                opts.runs,
                fmt_arr(&wire_ms),
                min_of(&wire_ms),
                fmt_arr(&impact_ms),
                min_of(&impact_ms),
                fmt_arr(&scan_ms),
                min_of(&scan_ms),
                roots,
                loaded,
                product,
                test_only,
                failures,
                imp_files,
                imp_edges,
                imp_tests,
                last_scan_count
            );
            write_stdout(&out)?;
            Ok(0)
        }
        "-h" | "--help" | "help" => {
            write_stdout(USAGE)?;
            Ok(0)
        }
        other => Err(format!("unknown subcommand: {other}")),
    }
}

fn main() -> ExitCode {
    match run_cli() {
        Ok(code) => ExitCode::from(code),
        Err(msg) => {
            let _ = writeln!(io::stderr(), "siso-fast-graph: {msg}");
            ExitCode::from(2)
        }
    }
}
