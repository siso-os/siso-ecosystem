//! `lint.rs` alone, so that a mistake planted in it is built in seconds.
#[path = "../../crate/src/lint.rs"]
mod lint;
#[path = "../../crate/src/lint_ox.rs"]
mod lint_ox;

use lint::{LintLane, Said, Setup, Verdicts};
use lint_ox::{Ox, OxSetup};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(stdio(&args));
}

/// For the race, one lane for each folder: `ask <n>`, `hear <n>` or
/// `drop <n>` for each line on the input.
/// `<program> <config> <roots> <ignore> <folder>...`, where the program is
/// ast-grep, or `<node>,<script>,<library>` for oxlint.
fn stdio(args: &[String]) -> i32 {
    let [program, config, roots, ignore, trees @ ..] = args else { return 64 };
    let list = |s: &str| s.split(',').filter(|p| !p.is_empty()).map(str::to_string).collect::<Vec<_>>();
    let kept = Arc::new(Verdicts::default());
    let mut lanes: Vec<Option<LintLane>> = trees
        .iter()
        .map(|t| {
            let root = Path::new(t);
            if let [node, script, library] = &program.split(',').map(Into::into).collect::<Vec<_>>()[..] {
                let (node, script, library) = (PathBuf::clone(node), PathBuf::clone(script), PathBuf::clone(library));
                return Some(Ox::start(root, OxSetup { node, script, library, config: root.join(config), roots: list(roots), ignore: list(ignore) }));
            }
            let setup = Setup { program: program.into(), config: root.join(config), roots: list(roots), ignore: list(ignore) };
            Some(LintLane::start(root, setup, &kept))
        })
        .collect();
    for line in std::io::stdin().lines().map_while(Result::ok) {
        let Some((what, n, lane)) = line.split_once(' ').and_then(|(w, n)| Some((w, n, lanes.get_mut(n.parse::<usize>().ok()?)?))) else { return 64 };
        match (what, &lane) {
            ("ask", Some(l)) => {
                let (t, n) = (Instant::now(), n.to_string());
                l.ask(Box::new(move |said, judged| {
                    let said = match said {
                        Said::Clean { state, files } => format!("clean {state:032x} {files}"),
                        Said::Found(f) => format!("found {}", f.join(" ")),
                        Said::Listed { state: Ok(state), files, lines } => format!("listed {state:032x} {files} [{}]", lines.join(",")),
                        Said::Listed { state: Err(why), files, lines } => format!("listed {} {files} [{}]", why.replace(' ', "·"), lines.join(",")),
                        Said::Cannot(why) => format!("cannot {why}"),
                    };
                    println!("{n} {} {judged} {said}", t.elapsed().as_micros());
                }));
            }
            ("hear", Some(l)) => l.hear(),
            ("drop", _) => *lane = None,
            _ => return 64,
        }
    }
    0
}
