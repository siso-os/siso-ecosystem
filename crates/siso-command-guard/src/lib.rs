//! The fast half of the hook guard. `command-guard.ts` holds the rules; this crate proves that a call is so plain that none of
//! them can apply, and says so without starting Node. It never decides that a command is dangerous: what it cannot prove is a
//! doubt, and the rules judge it, with their own words and their own ledger row. The one thing it blocks by itself is input that
//! is not JSON, which the rules block too.

#![forbid(unsafe_code)]

pub mod json;
pub mod plain;
pub mod shell;

use std::path::Path;

use json::{Fault, Value};
use plain::Place;

/// The rules this binary was checked against, byte for byte.
pub const POLICY: [(&str, &[u8]); 2] = [
    ("command-guard.ts", include_bytes!("../../../.agents/hooks/command-guard.ts")),
    ("shell-normalize.ts", include_bytes!("../../../.agents/hooks/shell-normalize.ts")),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Allow,
    /// What to print on stderr.
    Block(String),
    Doubt,
}

/// Whether `dir` holds the rules this binary knows. A checkout with newer, older or edited rules gets those, from Node.
pub fn same_policy(dir: &Path) -> bool {
    POLICY.iter().all(|(name, bytes)| std::fs::read(dir.join(name)).is_ok_and(|got| got == *bytes))
}

/// The guards that must stop a call they cannot read, per entry. None: not an entry this binary answers.
fn walls(entry: &str) -> Option<&'static [&'static str]> {
    match entry {
        "bash-guard" => Some(&["live-and-secret-guard", "tamper-guard"]),
        "live-and-secret-guard" => Some(&["live-and-secret-guard"]),
        "generated-file-guard" => Some(&[]),
        _ => None,
    }
}

fn unreadable(walls: &[&str], why: &str) -> Answer {
    if walls.is_empty() {
        return Answer::Doubt; // this guard lets it through with a ledger row, which the rules write
    }
    let line = |g: &&str| {
        format!(
            "BLOCKED ({g}): the hook input could not be parsed ({why}).\n\
             Fix: the harness sends JSON on stdin; a guard that cannot read it blocks.\n\
             See: .agents/hooks/command-guard.ts\n"
        )
    };
    Answer::Block(walls.iter().map(line).collect())
}

pub fn answer(entry: &str, input: &[u8], env: &dyn Fn(&str) -> Option<String>) -> Answer {
    let Some(walls) = walls(entry) else {
        return Answer::Doubt;
    };
    let Ok(text) = std::str::from_utf8(input) else {
        return Answer::Doubt;
    };
    let payload = match json::parse(text) {
        Ok(v @ Value::Object(_)) => v,
        Ok(_) => return unreadable(walls, "hook input is not a JSON object"),
        Err(Fault::Malformed(at)) => return unreadable(walls, &format!("not JSON at byte {at}")),
        Err(Fault::Unsupported) => return Answer::Doubt,
    };
    let str_of = |v: Option<&Value>| v.and_then(Value::as_str).unwrap_or("").to_string();
    let input = payload.get("tool_input");
    let field = |key: &str| str_of(input.and_then(|i| i.get(key)));
    let command = input.and_then(|i| i.get("command")).and_then(Value::as_str);
    let paths = [field("file_path"), field("notebook_path"), field("path")];
    let Some(place) = Place::find(&str_of(payload.get("cwd")), env) else {
        return Answer::Doubt;
    };
    let ok = match (entry, command) {
        ("bash-guard", Some(command)) => {
            paths.iter().all(String::is_empty)
                && place.load_hosts(env).is_some_and(|hosts| plain::command(command, &hosts))
        }
        ("live-and-secret-guard", None) => {
            let filter = match str_of(payload.get("tool_name")).as_str() {
                "Glob" => field("pattern"),
                "Grep" => field("glob"),
                _ => String::new(),
            };
            paths.iter().all(|p| plain::clean(p)) && plain::filter(&filter)
        }
        ("generated-file-guard", None) => paths.iter().all(|p| !plain::machine_written(p)),
        _ => false,
    };
    if ok { Answer::Allow } else { Answer::Doubt }
}
