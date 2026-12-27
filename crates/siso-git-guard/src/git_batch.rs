// Git names stay NUL-separated. cat-batch uses Git's native length-framed blob stream.
use crate::{Result, invalid, safe_path};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

fn git(root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.file.allow=never",
            "-c",
            "core.quotepath=off",
            "-c",
            "log.showSignature=false",
        ]);
    cmd
}

fn names(root: &Path, args: &[&str], tree: bool) -> Result<String> {
    let out = git(root).args(args).output()?;
    if !out.status.success() {
        return invalid("git listing failed");
    }
    let listing = String::from_utf8(out.stdout)?;
    for row in listing.split_terminator('\0') {
        let name = if tree {
            row.split_once('\t').ok_or("invalid tree record")?.1
        } else {
            row
        };
        safe_path::check(name)?;
    }
    Ok(listing)
}

pub fn inputs(root: &Path) -> Result<Vec<String>> {
    let list = names(
        root,
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--deduplicate",
        ],
        false,
    )?;
    Ok(list.split_terminator('\0').map(str::to_owned).collect())
}

fn rev(s: &str) -> Result<&str> {
    if s.is_empty()
        || s.starts_with('-')
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/@{}^~-".contains(&b))
    {
        return invalid("invalid revision");
    }
    Ok(s)
}

fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn request(s: &str) -> Result<()> {
    if oid(s) {
        return Ok(());
    }
    let (revision, path) = s.split_once(':').ok_or("expected object ID or rev:path")?;
    rev(revision)?;
    safe_path::check(path)
}

fn cat(root: &Path) -> Result<()> {
    let mut child = git(root)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let stream = (|| -> Result<()> {
        let mut put = child.stdin.take().ok_or("no git input")?;
        let mut get = BufReader::new(child.stdout.take().ok_or("no git output")?);
        let mut out = io::stdout().lock();
        for line in io::stdin().lock().lines() {
            let key = line?;
            request(&key)?;
            writeln!(put, "{key}")?;
            put.flush()?;
            let mut header = String::new();
            get.read_line(&mut header)?;
            let mut fields = header.split_whitespace();
            if !fields.next().is_some_and(oid) || fields.next() != Some("blob") {
                return invalid("missing or non-blob object");
            }
            let n = fields.next().ok_or("missing blob size")?.parse::<u64>()?;
            out.write_all(header.as_bytes())?;
            if io::copy(&mut get.by_ref().take(n), &mut out)? != n {
                return invalid("short blob");
            }
            let mut lf = [0];
            get.read_exact(&mut lf)?;
            if lf[0] != 10 {
                return invalid("bad blob delimiter");
            }
            out.write_all(&lf)?;
            out.flush()?;
        }
        Ok(())
    })();
    if stream.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    stream?;
    if !status.success() {
        return invalid("git cat-file failed");
    }
    Ok(())
}

pub fn run(root: &Path, args: &[String]) -> Result<()> {
    let (op, revs) = args.split_first().ok_or("missing git operation")?;
    let mut refs = vec![];
    for r in revs {
        refs.push(rev(r)?);
    }
    let data = match op.as_str() {
        "ls-tree" if refs.len() <= 1 => names(
            root,
            &[
                "ls-tree",
                "-r",
                "-z",
                "-l",
                "--full-tree",
                refs.first().copied().unwrap_or("HEAD"),
                "--",
            ],
            true,
        )?,
        "diff-names" if refs.len() <= 2 => {
            let mut args = vec![
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--name-only",
                "--no-renames",
                "-z",
            ];
            if refs.is_empty() {
                refs.push("HEAD");
            }
            args.extend(refs);
            args.push("--");
            names(root, &args, false)?
        }
        "cat-batch" if refs.is_empty() => return cat(root),
        _ => return invalid("expected ls-tree [rev], diff-names [base [head]] or cat-batch"),
    };
    io::stdout().write_all(data.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_only_accepts_full_ids_or_checked_paths() {
        request(&"f".repeat(40)).unwrap();
        request(&"0".repeat(64)).unwrap();
        request("HEAD~1:dir/file").unwrap();
        for s in [
            "--help",
            "HEAD",
            ":x",
            "HEAD:../x",
            "HEAD:.git/config",
            "-p:path",
            "HEAD:a\0b",
        ] {
            assert!(request(s).is_err());
        }
    }
}
