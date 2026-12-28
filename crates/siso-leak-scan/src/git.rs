use crate::{Job, Result, Source};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
};

fn cmd(root: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(root)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.quotepath=off",
            "-c",
            "log.showSignature=false",
        ])
        .stderr(Stdio::null());
    c
}
fn valid(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}
pub fn resolve(root: &Path, name: &str) -> Result<(String, bool)> {
    let r = cmd(root)
        .args([
            "rev-parse",
            "--is-shallow-repository",
            "--verify",
            "--end-of-options",
            &format!("{name}^{{commit}}"),
        ])
        .output()?;
    let record = String::from_utf8(r.stdout)?;
    let (shallow, s) = record
        .trim()
        .split_once('\n')
        .ok_or("cannot resolve revision")?;
    if !r.status.success() || !valid(s) {
        return Err("cannot resolve revision".into());
    }
    Ok((s.to_owned(), shallow != "false"))
}

// Pipe stdin concurrently to avoid deadlock when both pipes exceed the OS buffer.
fn stream(
    root: &Path,
    args: &[&str],
    input: &[String],
    consume: impl FnOnce(&mut dyn BufRead) -> Result<()>,
) -> Result<()> {
    let mut child = cmd(root)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or("missing git stdin")?;
    let stdout = child.stdout.take().ok_or("missing git stdout")?;
    thread::scope(|scope| -> Result<()> {
        let writer = scope.spawn(move || -> std::io::Result<()> {
            for sha in input {
                writeln!(stdin, "{sha}")?
            }
            Ok(())
        });
        let result = consume(&mut BufReader::new(stdout));
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        result?;
        writer.join().map_err(|_| "git writer failed")??;
        if !status.success() {
            return Err(format!("git {} failed", args[0]).into());
        }
        Ok(())
    })
}
fn objects(
    root: &Path,
    shas: &[String],
    kind: &str,
    mut send: impl FnMut(usize, Vec<u8>) -> Result<()>,
) -> Result<()> {
    if shas.is_empty() {
        return Ok(());
    }
    stream(root, &["cat-file", "--batch"], shas, |r| {
        let mut header = String::new();
        for (i, sha) in shas.iter().enumerate() {
            header.clear();
            r.read_line(&mut header)?;
            let mut fields = header.split_ascii_whitespace();
            if fields.next() != Some(sha) || fields.next() != Some(kind) {
                return Err("git object unavailable".into());
            }
            let n = fields
                .next()
                .ok_or("missing object size")?
                .parse::<usize>()?;
            let mut data = Vec::new();
            data.try_reserve_exact(n)?;
            data.resize(n, 0);
            r.read_exact(&mut data)?;
            let mut end = [0];
            r.read_exact(&mut end)?;
            if end != *b"\n" {
                return Err("invalid batch record".into());
            }
            send(i, data)?
        }
        Ok(())
    })
}
pub fn tree(root: &Path, head: &str, send: &mut impl FnMut(Job) -> Result<()>) -> Result<()> {
    let mut entries = Vec::new();
    let mut shas = Vec::new();
    stream(
        root,
        &["ls-tree", "-r", "-z", "--full-tree", head],
        &[],
        |r| {
            for row in r.split(0) {
                let row = String::from_utf8(row?)?;
                let (meta, path) = row.split_once('\t').ok_or("invalid tree entry")?;
                let mut fields = meta.split(' ');
                let mode = fields.next().ok_or("missing mode")?;
                let kind = fields.next().ok_or("missing type")?;
                let sha = fields
                    .next()
                    .filter(|s| valid(s))
                    .ok_or("invalid object id")?;
                let link = mode == "120000";
                let module = kind == "commit";
                if !module {
                    shas.push(sha.to_owned())
                }
                entries.push((path.to_owned(), link, module));
            }
            Ok(())
        },
    )?;
    let mut entries = entries.into_iter().peekable();
    let modules = |entries: &mut std::iter::Peekable<std::vec::IntoIter<(String, bool, bool)>>,
                   emit: &mut dyn FnMut(Job) -> Result<()>|
     -> Result<()> {
        while let Some((path, _, _)) = entries.next_if(|e| e.2) {
            emit(Job::file(path, Vec::new(), false, true, 0))?
        }
        Ok(())
    };
    objects(root, &shas, "blob", |_, data| {
        modules(&mut entries, send)?;
        let (path, link, _) = entries.next().ok_or("unexpected blob")?;
        let size = data.len();
        send(Job::file(path, data, link, false, size))
    })?;
    modules(&mut entries, send)
}
pub fn paths(root: &Path, range: &str, send: &mut impl FnMut(Job) -> Result<()>) -> Result<()> {
    stream(
        root,
        &[
            "log",
            "--format=",
            "--name-only",
            "--no-renames",
            "-z",
            range,
            "--",
        ],
        &[],
        |r| {
            let mut seen = std::collections::HashSet::new();
            for path in r.split(0) {
                let path = String::from_utf8(path?)?;
                if !path.is_empty() && seen.insert(path.clone()) {
                    send(Job {
                        at: path,
                        data: Vec::new(),
                        source: Source::Path,
                    })?
                }
            }
            Ok(())
        },
    )
}
fn hunk(line: &str) -> Option<(usize, usize, usize)> {
    let (old, new) = line.strip_prefix("@@ -")?.split_once(" +")?;
    let new = new.split_once(" @@")?.0;
    let (num, n) = new.split_once(',').unwrap_or((new, "1"));
    Some((
        old.split_once(',').map_or("1", |t| t.1).parse().ok()?,
        num.parse().ok()?,
        n.parse().ok()?,
    ))
}
pub fn history(root: &Path, rev: &str, send: &mut impl FnMut(Job) -> Result<()>) -> Result<usize> {
    let mut commits = Vec::new();
    stream(root, &["rev-list", rev, "--"], &[], |r| {
        for row in r.lines() {
            let sha = row?;
            if !valid(&sha) {
                return Err("invalid commit".into());
            }
            commits.push(sha)
        }
        Ok(())
    })?;
    objects(root, &commits, "commit", |i, data| {
        send(Job {
            at: format!("commit {}", &commits[i][..12]),
            data,
            source: Source::Commit,
        })
    })?;
    if commits.is_empty() {
        return Ok(0);
    }
    stream(
        root,
        &[
            "log",
            "--no-walk=unsorted",
            "--stdin",
            "-p",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--unified=0",
            "--format=%x00commit %H",
        ],
        &commits,
        |r| {
            let mut sha = String::new();
            let mut file = String::new();
            let (mut removed, mut start, mut added) = (0, 0usize, 0);
            let mut first = true;
            let mut data = Vec::new();
            let mut line = Vec::new();
            loop {
                line.clear();
                if r.read_until(b'\n', &mut line)? == 0 {
                    break;
                }
                if line.last() == Some(&b'\n') {
                    line.pop();
                }
                if removed > 0 || added > 0 {
                    match line.first() {
                        Some(b'-') if removed > 0 => removed -= 1,
                        Some(b'+') if added > 0 => {
                            if !first {
                                data.push(b'\n')
                            }
                            first = false;
                            data.extend_from_slice(&line[1..]);
                            added -= 1;
                            if added == 0 && !file.is_empty() {
                                send(Job {
                                    at: format!("history {sha} {file}"),
                                    data: std::mem::take(&mut data),
                                    source: Source::Patch(start.saturating_sub(1), file.clone()),
                                })?
                            }
                        }
                        Some(b'\\') => (),
                        _ => return Err("incomplete diff hunk".into()),
                    }
                    continue;
                }
                let s = String::from_utf8_lossy(&line);
                if let Some(id) = s.strip_prefix("\0commit ") {
                    if !valid(id) {
                        return Err("bad log record".into());
                    }
                    sha = id[..12].to_owned();
                    file.clear()
                } else if let Some(p) = s.strip_prefix("+++ ") {
                    file = if p == "/dev/null" {
                        String::new()
                    } else {
                        p.get(2..).ok_or("bad patch path")?.to_owned()
                    }
                } else if let Some(h) = hunk(&s) {
                    (removed, start, added) = h;
                    first = true;
                    data.clear()
                }
            }
            if removed != 0 || added != 0 {
                return Err("truncated git diff".into());
            }
            Ok(())
        },
    )?;
    Ok(commits.len())
}

// A common cache hit only needs the current immutable snapshot name. Use
// the filesystem for normal loose branch refs and detached HEADs. Anything
// ambiguous goes through rev-parse, including packed refs and shallow clones.
pub fn loose_head(root: &Path) -> Option<String> {
    use std::fs;
    if [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_NAMESPACE",
        "GIT_SHALLOW_FILE",
        "GIT_OBJECT_DIRECTORY",
    ]
    .iter()
    .any(|k| std::env::var_os(k).is_some())
    {
        return None;
    }
    let mut dir = root.join(".git");
    if dir.is_file() {
        let pointer = fs::read_to_string(&dir).ok()?;
        dir = root.join(pointer.trim_end().strip_prefix("gitdir: ")?);
    }
    let common = if dir.join("commondir").try_exists().ok()? {
        dir.join(fs::read_to_string(dir.join("commondir")).ok()?.trim_end())
    } else {
        dir.clone()
    };
    if common.join("shallow").try_exists().ok()? || !common.join("objects").is_dir() {
        return None;
    }
    let head = fs::read_to_string(dir.join("HEAD")).ok()?;
    let id = if let Some(name) = head.trim_end().strip_prefix("ref: refs/heads/") {
        if !Path::new(name)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            return None;
        }
        fs::read_to_string(common.join("refs/heads").join(name)).ok()?
    } else {
        head
    };
    valid(id.trim_end()).then(|| id.trim_end().to_owned())
}
