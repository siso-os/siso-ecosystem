//! siso-command-guard <entry> <rules folder>...
//! Exit 0 (and `allow` on stdout): no rule can apply. Exit 2: blocked, with the reason on stderr. Exit 3: a doubt; the input
//! is on stdout again, for command-guard.ts to judge. guard.sh takes any other exit as a block.

#![forbid(unsafe_code)]

use std::io::{self, Read as _, Write as _};
use std::path::Path;
use std::process::ExitCode;

use siso_command_guard::{Answer, answer, same_policy};

fn say(bytes: &[u8]) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(bytes)?;
    out.flush()
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    if args == ["--version"] {
        let line = concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION"), "\n");
        return if say(line.as_bytes()).is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE };
    }
    let Some((entry, folders)) = args.split_first().filter(|(_, folders)| !folders.is_empty()) else {
        eprintln!("usage: siso-command-guard <entry> <rules folder>... <hook-input.json");
        return ExitCode::from(64);
    };
    let mut input = Vec::new();
    if let Err(e) = io::stdin().lock().read_to_end(&mut input) {
        eprintln!("siso-command-guard: cannot read stdin: {e}");
        return ExitCode::FAILURE;
    }
    let known = folders.iter().all(|f| same_policy(Path::new(f)));
    let env = |name: &str| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    let (said, code) = match if known { answer(entry, &input, &env) } else { Answer::Doubt } {
        Answer::Allow => (say(b"allow"), 0),
        Answer::Block(why) => (io::stderr().write_all(why.as_bytes()), 2),
        Answer::Doubt => (say(&input), 3),
    };
    if said.is_ok() { ExitCode::from(code) } else { ExitCode::FAILURE }
}
