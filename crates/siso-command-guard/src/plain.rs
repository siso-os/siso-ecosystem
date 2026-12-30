//! Which commands are plain. Every list here is an allowlist, and every text check looks for a piece of a name where the rules
//! look for the whole name, so this can only be stricter than `command-guard.ts`. Its parity test asks both about each probe.

use std::io::ErrorKind;
use std::path::Path;

use crate::json::{self, Value};
use crate::shell::{Word, split};

/// Longer than this and the rules read it.
const MAX_COMMAND: usize = 32 * 1024;

/// A piece of every name `secretPath` knows, in lower case.
const SECRET: &[&str] = &[
    "credential",
    "secret",
    ".env",
    ".dev.vars",
    "siso-cache-key",
    "_history",
    ".history",
    ".ssh",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".pem",
    ".p12",
    ".pfx",
    ".key",
    ".jks",
    ".kdbx",
    ".ppk",
    ".aws",
    "npmrc",
    "netrc",
    "pgpass",
    "pypirc",
    ".docker",
    ".kube",
    "hosts.yml",
    "vault-token",
    ".boto",
    ".s3cfg",
    ".my.cnf",
    "htpasswd",
    "auth.json",
    "oauth_creds",
    "gcloud",
    ".azure",
    ".gnupg",
    "password-store",
    "terraform.d",
    "service-account",
    "service_account",
    "serviceaccount",
    "/proc/",
    "shadow",
    "sudoers",
];
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "yash", "posh", "rbash"];
/// No secret file and no bulk data file ends in one of these, so a glob for them can reach neither.
const CODE: &[&str] = &[
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "c", "h", "sh", "sql", "css", "html", "md",
    "svg", "png",
];
/// Programs for which clean words are enough: no rule names them, or it names them only for what their words touch.
const SIMPLE: &[&str] = &[
    "ls",
    "cat",
    "head",
    "tail",
    "wc",
    "stat",
    "file",
    "du",
    "df",
    "tree",
    "pwd",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "sort",
    "uniq",
    "cut",
    "tr",
    "nl",
    "tac",
    "column",
    "diff",
    "cmp",
    "comm",
    "md5sum",
    "sha1sum",
    "sha256sum",
    "shasum",
    "date",
    "uname",
    "nproc",
    "uptime",
    "free",
    "whoami",
    "id",
    "hostname",
    "sleep",
    "true",
    "false",
    "which",
    "seq",
    "test",
    "[",
    "[[",
    "wait",
    "mkdir",
    "touch",
    "cp",
    "mv",
    "ln",
    "tee",
    "chmod",
    "cd",
    "pushd",
    "popd",
    "sed",
    "tsc",
    "cargo",
    "rustc",
    "rustfmt",
    "make",
    "npx",
    "systemctl",
    "journalctl",
    "shellcheck",
    "agent-history",
    "siso",
];
/// A variable whose name holds one of these may hold a secret, which `echo` would print.
const SECRET_NAME: &[&str] = &[
    "TOKEN",
    "SECRET",
    "PASS",
    "KEY",
    "CREDENTIAL",
    "AUTH",
    "COOKIE",
    "DSN",
    "DATABASE_URL",
    "CONN",
    "WEBHOOK",
    "JWT",
    "BEARER",
];
/// Assignments that switch the commit hooks off.
const HOOK_SWITCH: &[&str] = &["HUSKY", "LEFTHOOK", "SKIP", "PRE_COMMIT_ALLOW_NO_CONFIG"];

/// Names of LIVE hosts, and the ssh names that may lead to one.
#[derive(Debug, Default)]
pub struct Hosts {
    pub live: Vec<String>,
    pub aliases: Vec<String>,
}

pub struct Place {
    root: String,
    home: String,
}

fn read(path: &Path) -> Option<Option<String>> {
    match std::fs::read(path) {
        Ok(bytes) => String::from_utf8(bytes).ok().map(Some),
        Err(e) if e.kind() == ErrorKind::NotFound => Some(None),
        Err(_) => None,
    }
}

/// Docs the generator and the prover write: naming either folder is enough for a doubt.
pub fn machine_written(text: &str) -> bool {
    text.contains("generated") || text.contains("receipts")
}

fn straight(path: &str) -> bool {
    path == "/" || path.strip_prefix('/').is_some_and(|p| p.split('/').all(|s| !matches!(s, "" | "." | "..")))
}

impl Place {
    /// The folders the rules would read, when each is an ordinary absolute path. The agent sandbox rewrites calls: the rules do that.
    pub fn find(cwd: &str, env: &dyn Fn(&str) -> Option<String>) -> Option<Self> {
        let var = |name: &str| env(name).unwrap_or_default();
        if var("SISO_AGENT_SANDBOX") == "1" {
            return None;
        }
        let named = var("CLAUDE_PROJECT_DIR");
        let root = if named.is_empty() {
            let marked = |d: &&Path| d.join(".git").exists() || d.join("gates.config.json").exists();
            let from = Path::new(cwd);
            from.ancestors().find(marked).unwrap_or(from).to_string_lossy().into_owned()
        } else {
            named
        };
        let place = Self { root, home: var("HOME") };
        let ok = [cwd, &place.root, &place.home].iter().all(|p| straight(p) && clean(p) && !machine_written(p));
        ok.then_some(place)
    }

    /// None when a list cannot be read: the rules decide what that means.
    pub fn load_hosts(&self, env: &dyn Fn(&str) -> Option<String>) -> Option<Hosts> {
        let mut live = Vec::new();
        if let Some(text) = read(&Path::new(&self.root).join("gates.config.json"))? {
            let config = json::parse(&text).ok()?;
            if let Some(Value::Array(items)) = config.get("liveHosts") {
                live.extend(items.iter().filter_map(Value::as_str).map(str::to_string));
            }
        }
        let more = env("SISO_LIVE_HOSTS").unwrap_or_default();
        live.extend(more.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';')).map(str::to_string));
        live.retain(|h| !h.is_empty());
        if !live.iter().all(|h| h.is_ascii()) {
            return None;
        }
        live.iter_mut().for_each(|h| h.make_ascii_lowercase());
        let mut aliases = Vec::new();
        if !live.is_empty()
            && let Some(text) = read(&Path::new(&self.home).join(".ssh/config"))?
        {
            // Every name on a Host line, whichever machine it leads to.
            for line in text.to_lowercase().lines().filter_map(|l| l.trim().strip_prefix("host")) {
                let names = line.split(|c: char| c.is_whitespace() || c == '=');
                aliases.extend(names.filter(|n| !n.is_empty()).map(str::to_string));
            }
        }
        Some(Hosts { live, aliases })
    }
}

/// Whether the text can name no secret file, is no glob and holds nothing the shell or the rules would unpack.
pub fn clean(text: &str) -> bool {
    !text.contains(['*', '?', '[', '{', '\\', '\'', '"', '`']) && names_nothing(text)
}

fn names_nothing(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    !low.contains("$(") && !SECRET.iter().any(|s| low.contains(s))
}

/// A glob that can only reach code (`src/*.ts`), or a quoted one for whole folders (`'*/node_modules/*'`), which is never expanded.
fn code_glob(text: &str, quoted: bool) -> bool {
    let (dir, base) = text.rsplit_once('/').unwrap_or(("", text));
    if !clean(&text.replace('*', "x"))
        || !names_nothing(text)
        || base.starts_with('.')
        || (dir.contains('*') && !quoted)
    {
        return false;
    }
    if !base.is_empty() && base.bytes().all(|b| b == b'*') {
        return quoted;
    }
    base.rsplit_once('.').is_some_and(|(_, ext)| CODE.contains(&ext))
}

fn fine(w: &Word) -> bool {
    clean(&w.text) || code_glob(&w.text, w.quoted)
}

/// The file filter of the harness's own search tools.
pub fn filter(glob: &str) -> bool {
    let low = glob.to_ascii_lowercase();
    glob.is_empty() || (!low.contains("token") && (clean(glob) || code_glob(glob, true)))
}

fn letters(flag: &str, allowed: &str) -> bool {
    flag.strip_prefix('-').is_some_and(|f| !f.is_empty() && f.chars().all(|c| allowed.contains(c)))
}

fn number(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// grep and rg. The pattern is text to look for, so it may hold anything; for that, every flag must be a known one.
fn search(name: &str, args: &[Word]) -> bool {
    let rg = name == "rg";
    let mut pattern = false;
    let mut it = args.iter();
    while let Some(w) = it.next() {
        let a = w.text.as_str();
        if !a.starts_with('-') {
            if pattern && !fine(w) {
                return false;
            }
            pattern = true;
            continue;
        }
        let (short, value) = a.split_at_checked(2).unwrap_or((a, ""));
        let filter = ["--include=", "--exclude=", "--exclude-dir="].iter().any(|f| a.starts_with(f));
        let known = match a {
            "-A" | "-B" | "-C" | "-m" => it.next().is_some_and(|v| number(&v.text)),
            "-g" | "--glob" if rg => it.next().is_some_and(fine),
            "-t" | "--type" if rg => it.next().is_some_and(|v| v.text.bytes().all(|b| b.is_ascii_lowercase())),
            "--hidden" | "--no-heading" | "--line-number" if rg => true,
            "--color=never" | "--count" | "--ignore-case" | "--line-buffered" => true,
            _ if filter => !rg && fine(w),
            _ if letters(a, if rg { "nilcwoHNhqsvFPSuU" } else { "rRnilLcwoHhqsvFEPIaxz" }) => true,
            _ => matches!(short, "-A" | "-B" | "-C" | "-m") && number(value),
        };
        if !known {
            return false;
        }
    }
    pattern
}

/// awk with a program that opens no file and runs nothing, whose text holds no string either.
fn awk(args: &[Word]) -> bool {
    let rest = match args {
        [f, sep, rest @ ..] if f.text == "-F" && clean(&sep.text) => rest,
        [f, rest @ ..] if f.text.starts_with("-F") && f.text.len() > 2 && clean(&f.text) => rest,
        _ => args,
    };
    let Some((program, files)) = rest.split_first() else {
        return false;
    };
    let p = program.text.as_str();
    let low = p.to_ascii_lowercase();
    let calls = ["environ", "argv", "system", "getline", "exec", "spawn", "open", "run", "call"];
    !p.starts_with('-')
        && !p.contains(['\'', '"', '`', '\\', '|', '>', '<', '@'])
        && !calls.iter().any(|s| low.contains(s))
        && files.iter().all(|w| !w.text.starts_with('-') && fine(w))
}

fn git(args: &[Word]) -> bool {
    let mut k = 0;
    while let Some(a) = args.get(k).map(|w| w.text.as_str()).filter(|a| a.starts_with('-')) {
        match a {
            "--no-pager" => k += 1,
            "-C" if args.get(k + 1).is_some_and(|d| clean(&d.text) && !d.text.starts_with('-')) => k += 2,
            _ => return false,
        }
    }
    let Some((sub, rest)) = args.get(k..).and_then(<[Word]>::split_first) else {
        return false;
    };
    let only = |known: &[&str]| rest.iter().all(|w| known.contains(&w.text.as_str()));
    match sub.text.as_str() {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "blame" | "merge-base" | "cat-file"
        | "fetch" | "describe" | "shortlog" | "rev-list" | "ls-tree" | "diff-tree" | "show-ref" | "for-each-ref"
        | "count-objects" => rest.iter().all(fine),
        "branch" => only(&["--show-current", "--list", "--all", "-a", "-r", "-v", "-vv"]),
        "remote" => only(&["-v"]),
        "worktree" => {
            rest.first().is_some_and(|w| w.text == "list") && rest.iter().skip(1).all(|w| w.text == "--porcelain")
        }
        // Named files only: whatever stands for everything is judged by whose checkout this is.
        "add" => {
            let whole = |t: &str| t.starts_with(['-', ':']) || matches!(t, "" | "." | "./");
            !rest.is_empty() && rest.iter().all(|w| !whole(&w.text) && clean(&w.text))
        }
        "commit" => {
            let mut it = rest.iter();
            while let Some(w) = it.next() {
                let known = match w.text.as_str() {
                    "-m" | "--message" => it.next().is_some_and(|m| !m.text.starts_with('-')),
                    "-q" | "--quiet" | "--amend" | "--no-edit" => true,
                    other => !other.starts_with('-') && clean(other),
                };
                if !known {
                    return false;
                }
            }
            true
        }
        _ => false,
    }
}

fn plain(words: &[Word]) -> bool {
    let Some((name, args)) = words.split_first() else {
        return true;
    };
    let has = |bad: &dyn Fn(&str) -> bool| args.iter().any(|w| bad(&w.text));
    let first = |known: &[&str]| args.first().is_some_and(|w| known.contains(&w.text.as_str()));
    match name.text.as_str() {
        "timeout" => match args {
            [limit, rest @ ..] if !rest.is_empty() => {
                number(limit.text.trim_end_matches(['s', 'm', 'h'])) && plain(rest)
            }
            _ => false,
        },
        // They print their own words, and open none of them.
        "echo" | "printf" => args.iter().all(|w| {
            let bare: String = w.text.chars().filter(|c| !matches!(c, '\\' | '\'' | '"')).collect();
            let glob = !w.quoted && w.text.replace("$?", "").contains(['*', '?', '[']);
            !glob && !bare.to_ascii_lowercase().contains("credential")
        }),
        "grep" | "egrep" | "fgrep" | "rg" => search(&name.text, args),
        "awk" | "gawk" => awk(args),
        "git" => git(args),
        "find" => {
            let acts = |a: &str| {
                a == "-delete" || ["-exec", "-ok", "-fprint", "-fls"].iter().any(|action| a.starts_with(action))
            };
            !has(&acts) && args.iter().all(fine)
        }
        "node" => {
            let code = |a: &str| {
                matches!(a, "-" | "-e" | "--eval" | "-p" | "--print" | "-pe" | "-ep")
                    || a.starts_with("--eval=")
                    || a.starts_with("--print=")
            };
            !args.is_empty() && !has(&code) && args.iter().all(fine)
        }
        "python" | "python3" => {
            let code = |a: &str| a == "-" || (a.starts_with('-') && a.ends_with('c'));
            args.first().is_some_and(|w| !w.text.starts_with('-')) && !has(&code) && args.iter().all(fine)
        }
        "npm" => first(&["test", "run", "ci", "install", "ls"]) && args.iter().all(fine),
        "gh" => first(&["pr", "run", "issue", "release", "repo", "workflow", "search"]) && args.iter().all(fine),
        simple => (SIMPLE.contains(&simple) || simple.starts_with("siso-")) && args.iter().all(fine),
    }
}

/// A personal access token is a PAT, and a PATH is not one.
fn secret_name(name: &str) -> bool {
    let up = name.to_ascii_uppercase();
    SECRET_NAME.iter().any(|s| up.contains(s)) || up.replace("PATH", "").contains("PAT")
}

/// Whether no rule can have anything to say about this Bash command.
pub fn command(src: &str, hosts: &Hosts) -> bool {
    if src.len() > MAX_COMMAND {
        return false;
    }
    let Some(cmds) = split(src) else {
        return false;
    };
    cmds.iter().all(|c| {
        let git = c.words.iter().any(|w| w.text == "git");
        let named = |text: &str| {
            let low = text.to_lowercase();
            hosts.live.iter().any(|h| low.contains(h.as_str()))
                || (git && hosts.aliases.iter().any(|a| low.contains(a.as_str())))
        };
        let shell = |w: &Word| SHELLS.contains(&w.text.trim_end_matches('/').rsplit('/').next().unwrap_or(""));
        let ok = |w: &Word| !named(&w.text) && !shell(w) && !machine_written(&w.text);
        c.words.iter().chain(&c.files).all(ok)
            && c.files.iter().all(|f| !f.text.is_empty() && clean(&f.text))
            && c.assigns.iter().all(|(k, v)| !HOOK_SWITCH.contains(&k.as_str()) && !named(v) && !machine_written(v))
            && !c.refs.iter().any(|r| secret_name(r))
            && plain(&c.words)
    })
}
