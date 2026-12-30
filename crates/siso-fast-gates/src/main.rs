//! `siso-fast-gates` CLI:
//!   siso-fast-gates --repo <path> [--json] [--only <gate,...>] [--now YYYY-MM-DD] [--threads N]
//!   siso-fast-gates --repo <path> --queue <file.json> [--json]

use std::io::{self, Write as _};
use std::path::PathBuf;
use std::process::ExitCode;

use siso_fast_gates::{EngineReport, GateId, QueueReport, RunOptions, run_engine, run_queue};

const USAGE: &str = "\
usage: siso-fast-gates --repo <path> [--json] [--only <gate,...>] [--now YYYY-MM-DD] [--threads N]
       siso-fast-gates --repo <path> --queue <file.json> [--json]

--queue checks the migration numbers of the open pull requests against trunk and each other:
  {\"trunk\": [\"path\"], \"queue\": [{\"pr\": 1, \"files\": [\"path\"]}]}   (no trunk: the files of the checkout)

Gates:
  migration-collisions  configured SQL numbering, duplicates, and invalid filenames
  wildcard-barrels      JS/TS anonymous `export * from` vs wildcard-barrel-baseline.json
  no-prod-stubs         production stub throws, notImplemented() calls, @stub/STUB:/FIXME tags
  live-host-wall        LIVE host literals from gates.config.json outside allowlisted config/docs
  doc-gc                DOC-GC-POLICY.json inbox frontmatter/expiry, permanent caps, shrink-only baseline
  unsourced-numbers     unsourced multipliers, bounds, and percentages in Markdown prose
  conformance-lock      verify a configured SHA-256 lock
  doc-links             check local Markdown links and images
  secrets               redact and report forbidden content";

struct CliArgs {
    opts: RunOptions,
    json: bool,
    help: bool,
    queue: Option<PathBuf>,
}

fn parse_args(args: &[String]) -> Result<CliArgs, String> {
    let mut repo = PathBuf::from(".");
    let mut json = false;
    let mut only: Vec<GateId> = Vec::new();
    let mut now_iso: Option<String> = None;
    let mut threads: Option<usize> = None;
    let mut queue: Option<PathBuf> = None;

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok(CliArgs {
                    opts: RunOptions::for_repo(repo),
                    json: false,
                    help: true,
                    queue: None,
                });
            }
            "--json" => {
                json = true;
                i += 1;
            }
            "--repo" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--repo requires a path argument".to_owned())?;
                repo = PathBuf::from(val);
                i += 2;
            }
            "--queue" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--queue requires a path argument".to_owned())?;
                queue = Some(PathBuf::from(val));
                i += 2;
            }
            "--only" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--only requires a comma-separated gate list".to_owned())?;
                for part in val.split(',') {
                    only.push(GateId::parse(part)?);
                }
                i += 2;
            }
            "--now" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--now requires YYYY-MM-DD".to_owned())?;
                now_iso = Some(val.clone());
                i += 2;
            }
            "--threads" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--threads requires a positive integer".to_owned())?;
                let parsed: usize = val
                    .parse()
                    .map_err(|_| format!("--threads must be a positive integer, got `{val}`"))?;
                if !(1..=64).contains(&parsed) {
                    return Err("--threads must be between 1 and 64".to_owned());
                }
                threads = Some(parsed);
                i += 2;
            }
            other => {
                return Err(format!("unknown argument `{other}`"));
            }
        }
    }

    if queue.is_some() && !only.is_empty() {
        return Err("--queue is a check of its own: leave out --only".to_owned());
    }
    let mut opts = RunOptions::for_repo(repo);
    if !only.is_empty() {
        opts.only = Some(only);
    }
    opts.now_iso = now_iso;
    opts.threads = threads;

    Ok(CliArgs {
        opts,
        json,
        help: false,
        queue,
    })
}

fn render_human(report: &EngineReport) -> String {
    let mut out = String::new();
    for gate in &report.gates {
        let status = if gate.ok { "PASS" } else { "FAIL" };
        out.push_str(&format!(
            "[{status}] {:<20} ({}) — {}\n",
            gate.id.as_str(),
            gate.findings.len(),
            gate.detail
        ));
        for f in &gate.findings {
            out.push_str(&format!(
                "  {}:{}: [{}] {}\n",
                f.file, f.line, f.rule, f.message
            ));
        }
    }
    let passed = report.gates.iter().filter(|g| g.ok).count();
    let total = report.gates.len();
    out.push_str(&format!(
        "siso-fast-gates: {}/{} passed | walked {} files (read {}) across {} threads in {:.2} ms (walk {:.2} ms, scan {:.2} ms)\n",
        passed,
        total,
        report.files_walked,
        report.files_read,
        report.threads,
        report.elapsed_ms,
        report.walk_ms,
        report.scan_ms,
    ));
    out
}

fn render_queue(report: &QueueReport, json: bool) -> Result<String, String> {
    if json {
        return serde_json::to_string_pretty(report).map_err(|e| format!("json error: {e}"));
    }
    if report.ok {
        return Ok("migration queue: no number is taken twice".to_owned());
    }
    let lines = report.collisions.iter().map(|c| {
        let fix = c
            .next_free
            .map_or_else(String::new, |n| format!("; renumber it to {n:04}"));
        format!("PR {} {} collides with {}{fix}", c.pr, c.file, c.against)
    });
    Ok(lines.collect::<Vec<_>>().join("\n"))
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if raw_args == ["--version"] {
        let _ = writeln!(
            io::stdout(),
            concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION"))
        );
        return ExitCode::SUCCESS;
    }
    let parsed = match parse_args(&raw_args) {
        Ok(c) => c,
        Err(msg) => {
            let _ = writeln!(io::stderr(), "siso-fast-gates: {msg}\n{USAGE}");
            return ExitCode::from(2);
        }
    };

    if parsed.help {
        let _ = writeln!(io::stdout(), "{USAGE}");
        return ExitCode::SUCCESS;
    }

    if let Some(queue) = &parsed.queue {
        return match run_queue(&parsed.opts, queue)
            .and_then(|r| Ok((render_queue(&r, parsed.json)?, r.ok)))
        {
            Ok((text, ok)) => {
                let _ = writeln!(io::stdout(), "{text}");
                ExitCode::from(u8::from(!ok))
            }
            Err(msg) => {
                let _ = writeln!(io::stderr(), "siso-fast-gates: {msg}");
                ExitCode::from(2)
            }
        };
    }

    let report = match run_engine(&parsed.opts) {
        Ok(r) => r,
        Err(msg) => {
            let _ = writeln!(io::stderr(), "siso-fast-gates: {msg}");
            return ExitCode::from(2);
        }
    };

    if parsed.json {
        match serde_json::to_string_pretty(&report) {
            Ok(serialized) => {
                let _ = writeln!(io::stdout(), "{serialized}");
            }
            Err(err) => {
                let _ = writeln!(io::stderr(), "siso-fast-gates: json error: {err}");
                return ExitCode::from(2);
            }
        }
    } else {
        let _ = write!(io::stdout(), "{}", render_human(&report));
    }

    if report.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}
