mod fold;
mod git;
mod gzip;
mod license;
mod pattern;
mod scanner;
mod secrets;
mod sha256;
#[cfg(test)]
mod tests;
use pattern::Term;
use scanner::Finding;
use std::{
    collections::{BTreeMap, HashSet},
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, mpsc},
    thread,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Debug, PartialEq)]
enum Mode {
    All,
    Tree,
    History,
    Range(String),
    Paths(String),
}
struct Options {
    root: PathBuf,
    mode: Mode,
    terms: Vec<Term>,
    excluded: Vec<String>,
    accept: Vec<String>,
    old: HashSet<String>,
    file: usize,
    total: usize,
    content: bool,
    json: bool,
    cache: Option<PathBuf>,
    policy: String,
}
fn key(line: &str) -> String {
    let s = line.split_whitespace().collect::<Vec<_>>().join(" ");
    s.strip_prefix("FAIL ").unwrap_or(&s).to_owned()
}
fn lines(s: &str) -> impl Iterator<Item = &str> {
    s.lines()
        .map(str::trim)
        .filter(|v| !v.is_empty() && !v.starts_with('#'))
}
fn old_words(s: &str) -> Result<HashSet<String>> {
    let mut out = HashSet::new();
    for l in lines(s) {
        let (id, n) = l.split_once(':').ok_or("invalid accept.txt")?;
        if !(12..=40).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || n.is_empty()
            || n.starts_with('0')
            || !n.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("invalid accept.txt".into());
        }
        out.insert(format!("{}:{n}", &id[..12]));
    }
    Ok(out)
}
fn options(mut args: impl Iterator<Item = String>) -> Result<Options> {
    let mut root = PathBuf::from(".");
    let mut mode = Mode::All;
    let mut json = false;
    let mut content = false;
    let mut require = false;
    let mut no_history = false;
    let mut file = 2 << 20;
    let mut total = 128 << 20;
    let mut cache = None;
    let mut deny = Vec::new();
    let mut accept = Vec::new();
    let mut old = HashSet::new();
    if let Some(path) = env::var_os("SISO_OSS_DENY_FILE").filter(|p| !p.is_empty()) {
        let p = PathBuf::from(path);
        let sibling = p.with_file_name("accept.txt");
        if sibling.try_exists()? {
            old = old_words(&fs::read_to_string(sibling)?)?
        }
        deny.push(p)
    }
    while let Some(arg) = args.next() {
        let mut val = || {
            args.next()
                .filter(|a| !a.starts_with("--") && !a.is_empty())
                .ok_or("missing option value")
        };
        match arg.as_str() {
            "--tree" | "--git-history" | "--git-range" | "--private-paths" => {
                if mode != Mode::All {
                    return Err("choose one scan mode".into());
                }
                let v = val()?;
                mode = match arg.as_str() {
                    "--tree" => {
                        root = v.into();
                        Mode::Tree
                    }
                    "--git-history" => {
                        root = v.into();
                        Mode::History
                    }
                    "--git-range" => Mode::Range(v),
                    _ => Mode::Paths(v),
                }
            }
            "--repo" => root = val()?.into(),
            "--json" => json = true,
            "--content-only" => content = true,
            "--no-history" => no_history = true,
            "--require-deny" => require = true,
            "--no-cache" => cache = None,
            "--cache-dir" => cache = Some(PathBuf::from(val()?)),
            "--deny-file" => deny.push(PathBuf::from(val()?)),
            "--accept" => {
                for line in lines(&fs::read_to_string(val()?)?) {
                    let k = key(line);
                    if !accept.contains(&k) {
                        accept.push(k)
                    }
                }
            }
            "--max-file-kb" | "--max-total-mb" => {
                let n = val()?.parse::<usize>()?;
                if n == 0 {
                    return Err("invalid size".into());
                }
                if arg == "--max-file-kb" {
                    file = n.checked_mul(1024).ok_or("size overflow")?
                } else {
                    total = n.checked_mul(1 << 20).ok_or("size overflow")?
                }
            }
            _ if !arg.starts_with('-') => root = arg.into(),
            _ => return Err("unknown option".into()),
        }
    }
    if no_history {
        if !matches!(mode, Mode::All | Mode::Tree) {
            return Err("conflicting modes".into());
        }
        mode = Mode::Tree
    }
    root = root.canonicalize()?;
    let mut terms = Vec::new();
    let mut excluded = Vec::new();
    let mut raw = Vec::new();
    for path in deny {
        let s = fs::read_to_string(&path).map_err(|_| "cannot read deny file")?;
        if lines(&s).next().is_none() {
            return Err("empty deny file".into());
        }
        for term in lines(&s) {
            terms.push(Term::new(term, terms.len() + 1)?);
            raw.push(term.to_owned())
        }
        if let Ok(p) = path.canonicalize()?.strip_prefix(&root) {
            excluded.push(p.to_str().ok_or("invalid deny path")?.to_owned())
        }
    }
    if require && terms.is_empty() {
        return Err("no deny term loaded".into());
    }
    let mut sorted: Vec<_> = old.iter().collect();
    sorted.sort();
    let policy=sha256::digest(format!("{} {root:?} {mode:?} {raw:?} {excluded:?} {accept:?} {sorted:?} {file} {total} {content} {json}",env!("RULES_SHA")).as_bytes());
    Ok(Options {
        root,
        mode,
        terms,
        excluded,
        accept,
        old,
        file,
        total,
        content,
        json,
        cache,
        policy,
    })
}
enum Source {
    File {
        link: bool,
        module: bool,
        size: usize,
    },
    Commit,
    Patch(usize, String),
    Path,
}
struct Job {
    at: String,
    data: Vec<u8>,
    source: Source,
}
impl Job {
    fn file(at: String, data: Vec<u8>, link: bool, module: bool, size: usize) -> Self {
        Self {
            at,
            data,
            source: Source::File { link, module, size },
        }
    }
}
#[derive(Default)]
struct Scan {
    hits: Vec<Finding>,
    licenses: Vec<Finding>,
    manifest: bool,
}
fn commit(at: &str, s: &str, terms: &[Term]) -> Result<Vec<Finding>> {
    let (meta, body) = s.split_once("\n\n").ok_or("missing commit metadata")?;
    let mut out = Vec::new();
    for role in ["author", "committer"] {
        let prefix = format!("{role} ");
        let value = meta
            .lines()
            .find_map(|s| s.strip_prefix(&prefix))
            .ok_or("missing identity")?;
        let (name, t) = value.rsplit_once('<').ok_or("invalid identity")?;
        let (address, _) = t.split_once('>').ok_or("invalid identity")?;
        out.extend(scanner::author(
            address,
            name.trim_end(),
            &format!("{at} {role}"),
            terms,
        ))
    }
    out.extend(scanner::text(
        body.trim_end(),
        &format!("{at} message"),
        terms,
        0,
    ));
    Ok(out)
}
fn scan(job: Job, o: &Options) -> Result<Scan> {
    let Job { at, data, source } = job;
    let mut result = Scan::default();
    let out = &mut result.hits;
    let terms = &o.terms;
    if matches!(source, Source::File { .. } | Source::Path) {
        out.extend(
            scanner::text(&at, &format!("{at} (path)"), terms, 0)
                .into_iter()
                .map(|mut f| {
                    f.line = 0;
                    f
                }),
        )
    }
    match source {
        Source::File { link, module, size } => {
            if module {
                out.push(Finding::new(
                    "gitmodules",
                    &at,
                    0,
                    "a submodule (gitlink) entry",
                ))
            }
            if at == ".gitmodules" || at.ends_with("/.gitmodules") {
                out.push(Finding::new("gitmodules",&at,0,"CVE-2025-48384: submodule paths can write outside the clone on git clone --recursive"))
            }
            if size > o.file {
                out.push(Finding::new(
                    "large-file",
                    &at,
                    0,
                    format!("{} KB > {} KB", size.div_ceil(1024), o.file / 1024),
                ))
            }
            if module || o.excluded.contains(&at) {
                return Ok(result);
            }
            if !link && data[..data.len().min(8000)].contains(&0) {
                out.extend(scanner::binary(&data, &at, terms));
            } else {
                let body = String::from_utf8_lossy(&data);
                let target = if link {
                    format!("{at} (symlink target)")
                } else {
                    at.clone()
                };
                out.extend(scanner::text(&body, &target, terms, 0));
                result.manifest = license::scan(&at, &body, &mut result.licenses)
            }
        }
        Source::Patch(n, file) => {
            if !o.excluded.contains(&file) {
                out.extend(scanner::text(
                    &String::from_utf8_lossy(&data),
                    &at,
                    terms,
                    n,
                ))
            }
        }
        Source::Commit => *out = commit(&at, &String::from_utf8_lossy(&data), terms)?,
        Source::Path => (),
    }
    Ok(result)
}
fn walk(root: &Path, dir: &Path, send: &mut impl FnMut(Job) -> Result<()>) -> Result<()> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if entry.file_name() == ".git" || entry.file_name() == "node_modules" {
            continue;
        }
        let p = entry.path();
        let ty = entry.file_type()?;
        if ty.is_dir() {
            walk(root, &p, send)?;
            continue;
        }
        let at = p
            .strip_prefix(root)?
            .to_str()
            .ok_or("invalid path")?
            .to_owned();
        if ty.is_symlink() {
            send(Job::file(
                at,
                fs::read_link(&p)?.as_os_str().as_encoded_bytes().to_vec(),
                true,
                false,
                0,
            ))?
        } else if ty.is_file() {
            let data = fs::read(p)?;
            let n = data.len();
            send(Job::file(at, data, false, false, n))?
        }
    }
    Ok(())
}
#[derive(Default)]
struct Report {
    head: Option<String>,
    files: usize,
    bytes: usize,
    commits: usize,
    manifests: usize,
    accepted: usize,
    hits: Vec<Finding>,
}
fn run(o: &Options, head: Option<String>, rev: &str) -> Result<Report> {
    let mut report = Report {
        head,
        ..Report::default()
    };
    let mut license = false;
    let mut readme = false;
    let workers = thread::available_parallelism().map_or(2, |n| n.get().min(8));
    let (tx, rx) = mpsc::sync_channel::<(usize, Job)>(workers * 2);
    let rx = Mutex::new(rx);
    let mut completed = thread::scope(|scope| -> Result<Vec<(usize, Result<Scan>)>> {
        let mut pool = Vec::new();
        for _ in 0..workers {
            let receiver = &rx;
            pool.push(scope.spawn(move || {
                let mut done = Vec::new();
                loop {
                    let job = receiver.lock().expect("worker queue").recv();
                    let Ok((index, job)) = job else { break };
                    let r = scan(job, o);
                    if !matches!(&r,Ok(v) if v.hits.is_empty()&&!v.manifest) {
                        done.push((index, r))
                    }
                }
                done
            }))
        }
        let mut seq = 0;
        let mut send = |job: Job| -> Result<()> {
            if let Source::File { size, .. } = job.source {
                report.bytes += size;
                license |= matches!(
                    job.at.as_str(),
                    "LICENSE" | "LICENSE.md" | "LICENSE.txt" | "COPYING"
                );
                readme |= job.at == "README.md";
                report.files += 1
            } else if matches!(job.source, Source::Path) {
                report.files += 1
            }
            tx.send((seq, job)).map_err(|_| "worker queue closed")?;
            seq += 1;
            Ok(())
        };
        let result = if matches!(o.mode, Mode::Paths(_)) {
            git::paths(&o.root, rev, &mut send)
        } else {
            if !matches!(o.mode, Mode::Range(_)) {
                if let Some(head) = &report.head {
                    git::tree(&o.root, head, &mut send)?
                } else {
                    walk(&o.root, &o.root, &mut send)?
                }
            }
            if report.head.is_some() && o.mode != Mode::Tree {
                report.commits = git::history(&o.root, rev, &mut send)?
            }
            Ok(())
        };
        drop(tx);
        result?;
        let mut results = Vec::new();
        for h in pool {
            results.extend(h.join().map_err(|_| "worker failed")?)
        }
        Ok(results)
    })?;
    completed.sort_unstable_by_key(|v| v.0);
    let mut lic = Vec::new();
    let mut history = Vec::new();
    for (i, r) in completed {
        let result = r?;
        if i < report.files {
            report.hits.extend(result.hits)
        } else {
            history.extend(result.hits)
        }
        report.manifests += usize::from(result.manifest);
        lic.extend(result.licenses)
    }
    report.hits.extend(lic);
    if report.bytes > o.total {
        report.hits.push(Finding::new(
            "total-size",
            ".",
            0,
            format!(
                "{:.2} MB tracked > {} MB",
                report.bytes as f64 / 1048576.,
                o.total >> 20
            ),
        ))
    }
    if !o.content && !matches!(o.mode, Mode::Range(_) | Mode::Paths(_)) {
        if !license {
            report.hits.push(Finding::new(
                "missing-license",
                ".",
                0,
                "no LICENSE, LICENSE.md, LICENSE.txt or COPYING at the root",
            ))
        }
        if !readme {
            report.hits.push(Finding::new(
                "missing-readme",
                ".",
                0,
                "no README.md at the root",
            ))
        }
    }
    let tree_len = report.hits.len();
    let mut seen: HashSet<_> = report
        .hits
        .iter()
        .map(|f| (f.rule, f.hint.clone()))
        .collect();
    for f in history {
        if f.rule == "private-term"
            && let Some(id) =
                f.at.strip_prefix("commit ")
                    .and_then(|v| v.strip_suffix(" message"))
            && o.old.contains(&format!("{id}:{}", f.line))
        {
            report.accepted += 1;
            continue;
        }
        if seen.insert((f.rule, f.hint.clone())) {
            report.hits.push(f)
        }
    }
    let mut pending = o.accept.clone();
    let mut kept = Vec::new();
    for (i, mut f) in report.hits.into_iter().enumerate() {
        if !o.terms.is_empty() {
            let mut w = fold::fold(&f.at);
            if o.terms.iter().any(|t| t.matches(&w)) {
                for term in &o.terms {
                    w = term.mask(&w)
                }
                f.at = w
            }
        }
        if i >= tree_len
            && let Some(pos) = pending.iter().position(|v| *v == key(&f.formatted()))
        {
            pending.remove(pos);
            report.accepted += 1
        } else {
            kept.push(f)
        }
    }
    kept.extend(
        pending
            .into_iter()
            .map(|k| Finding::new("stale-accept", "accept", 0, k)),
    );
    report.hits = kept;
    Ok(report)
}
fn quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}
impl Report {
    fn render(&self, json: bool, cached: bool) -> String {
        let ok = self.hits.is_empty();
        let cached = if cached { self.commits } else { 0 };
        if !json {
            let mut out = format!(
                "siso-leak-scan: {} files, {} bytes, {} commits, {cached} cached\n",
                self.files, self.bytes, self.commits
            );
            for f in &self.hits {
                out.push_str(&f.formatted());
                out.push('\n')
            }
            out.push_str(if ok { "PASS" } else { "FAIL" });
            return out;
        }
        let mut counts = BTreeMap::new();
        let hits = self
            .hits
            .iter()
            .map(|f| {
                *counts.entry(f.rule).or_insert(0usize) += 1;
                format!(
                    r#"{{"rule":"{}","where":{},"line":{},"hint":{}}}"#,
                    f.rule,
                    quote(&f.at),
                    f.line,
                    quote(&f.hint)
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let counts = counts
            .iter()
            .map(|(k, n)| format!("\"{k}\":{n}"))
            .collect::<Vec<_>>()
            .join(",");
        let mode = if self.head.is_some() { "git" } else { "dir" };
        let head = self.head.as_deref().map_or_else(|| "null".into(), quote);
        format!(
            r#"{{"schema":"siso.oss-check/1","mode":"{mode}","head":{head},"files":{},"bytes":{},"commitsScanned":{},"commitsCached":{cached},"findings":[{hits}],"counts":{{{counts}}},"manifests":{},"notes":[],"accepted":{},"ok":{ok}}}"#,
            self.files, self.bytes, self.commits, self.manifests, self.accepted
        )
    }
}
fn cache_read(file: &Path, key: &str) -> Option<(u8, String)> {
    let body = fs::read_to_string(file).ok()?;
    let (digest, payload) = body.split_once('\n')?;
    if digest != sha256::digest(format!("{key}\0{payload}").as_bytes()) {
        return None;
    }
    let (code, text) = payload.split_once('\n')?;
    Some((
        match code {
            "0" => 0,
            "1" => 1,
            _ => return None,
        },
        text.to_owned(),
    ))
}
fn cache_write(file: &Path, key: &str, code: u8, text: &str) -> Result<()> {
    fs::create_dir_all(file.parent().ok_or("bad cache path")?)?;
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut f = fs::File::create_new(&tmp)?;
    let payload = format!("{code}\n{text}");
    let digest = sha256::digest(format!("{key}\0{payload}").as_bytes());
    writeln!(f, "{digest}")?;
    f.write_all(payload.as_bytes())?;
    fs::rename(tmp, file)?;
    Ok(())
}
fn execute(o: &Options) -> Result<(u8, String)> {
    let is_git = o.root.join(".git").try_exists()? || env::var_os("GIT_DIR").is_some();
    if let Some(dir) = &o.cache
        && matches!(o.mode, Mode::Tree | Mode::All | Mode::History)
        && let Some(sha) = git::loose_head(&o.root)
    {
        let key = format!("{}-{sha}", o.policy);
        if let Some(hit) = cache_read(&dir.join(&key), &key) {
            return Ok(hit);
        }
    }
    let (head, rev, shallow) = match &o.mode {
        Mode::Range(range) | Mode::Paths(range) => {
            let (a, b) = range
                .split_once("..")
                .filter(|(a, b)| !a.is_empty() && !b.is_empty() && !b.starts_with('.'))
                .ok_or("expected base..head")?;
            let (base, _) = git::resolve(&o.root, a)?;
            let (head, shallow) = git::resolve(&o.root, b)?;
            (Some(head.clone()), format!("{base}..{head}"), shallow)
        }
        _ if is_git || o.mode == Mode::History => {
            let (head, shallow) = git::resolve(&o.root, "HEAD")?;
            (Some(head.clone()), head, shallow)
        }
        _ => (None, String::new(), false),
    };
    let key = format!("{}-{rev}", o.policy);
    let cache = o
        .cache
        .as_ref()
        // Fetching more history can change the reachable set without moving HEAD.
        .filter(|_| head.is_some() && (!shallow || o.mode == Mode::Tree))
        .map(|p| p.join(&key));
    if let Some(path) = &cache
        && let Some(result) = cache_read(path, &key)
    {
        return Ok(result);
    }
    let report = run(o, head, &rev)?;
    let code = u8::from(!report.hits.is_empty());
    if let Some(path) = cache {
        cache_write(&path, &key, code, &report.render(o.json, true))?
    }
    Ok((code, report.render(o.json, false)))
}
fn main() -> std::process::ExitCode {
    if env::args_os().skip(1).eq(["--version"]) {
        println!(concat!(
            env!("CARGO_PKG_NAME"),
            " ",
            env!("CARGO_PKG_VERSION")
        ));
        return std::process::ExitCode::SUCCESS;
    }
    match options(env::args().skip(1)).and_then(|o| execute(&o)) {
        Ok((code, out)) => {
            println!("{out}");
            code.into()
        }
        Err(e) => {
            eprintln!("siso-leak-scan: {e}");
            2.into()
        }
    }
}
