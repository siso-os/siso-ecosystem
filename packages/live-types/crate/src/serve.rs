//! One program in memory for a machine, and the command that asks it.
//!
//! `check -p <tsconfig> [--typeRoots <dir>]` prints the errors of the project
//! as `tsc --noEmit --pretty false` does, and exits with 0 or 2. It starts the
//! resident program when there is none. It exits with 75 when the resident
//! program cannot answer; the caller then runs the ordinary compiler.
//! `lint --program <ast-grep> --config <file> [--ignore <name>] <folder>...`
//! says what ast-grep finds in those folders: exit 0 when nothing, with the
//! state of the tree that it is about, else 2 and the files (`lint`).
//! `oxlint --node <node> --script <oxlint> --library <file> --config <file>
//! [--ignore-pattern <pattern>] <folder>...` says what oxlint finds in them:
//! exit 0, the state of the tree, and each finding as oxlint's JSON has it.
//! Or `read just now` and why, when oxlint was run over all of it for this
//! question (`lint_ox`).
//! `status` and `stop` do what they say.
//!
//! It holds every project that somebody asks for. The worktrees of a repo share
//! what is the same in them (`lane`). A project that nobody asked for in
//! LIVE_LANE_MIN minutes (20) is dropped, and the one that waits longest when
//! the memory runs short. The program ends by itself after LIVE_IDLE_MIN
//! minutes without a question (20), above LIVE_MAX_MB of memory (2000), and
//! when anything in it fails.
//!
//! A machine that is short of memory comes first. While it says so, a project
//! that comes in takes the place of the one that waits longest, and those
//! that nobody asked for in LIVE_PRESSED_S seconds (60) are dropped. When it
//! is critical only the last one stays. Nearly all the memory is what they
//! share, so the program also ends sooner: after five times those seconds
//! without a question, and after those seconds when it is critical. What was
//! dropped costs a first check again.

use super::lane::{self, Pool};
use super::lint::{LintLane, Said, Setup, Verdicts};
use super::lint_ox::{Ox, OxSetup};
use super::{Engine, options, scan, threads};
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant, SystemTime};
use ts_goport::fswatch::{self, WatchCallback};

const CANNOT: i32 = 75;

fn number(name: &str, or: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(or)
}

fn home() -> PathBuf {
    if let Some(dir) = std::env::var_os("LIVE_HOME") {
        return dir.into();
    }
    let base = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()).map(PathBuf::from);
    base.or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir)
        .join("live-types")
}

fn cannot(why: &str) -> i32 {
    eprintln!("live-types: {why}");
    CANNOT
}

/// What a resident program is for: its own build, the folder that paths are
/// printed from, the config and the type roots.
fn project(args: &[String]) -> Option<String> {
    let mut config = PathBuf::from("tsconfig.json");
    let mut roots = String::new();
    let mut rest = args.iter();
    while let Some(a) = rest.next() {
        match a.as_str() {
            "-p" => config = PathBuf::from(rest.next()?),
            "--typeRoots" => roots = rest.next()?.clone(),
            _ => return None,
        }
    }
    let cwd = std::env::current_dir().ok()?;
    lines(&[cwd.to_str()?, cwd.join(config).to_str()?, &roots])
}

/// The same for a linter: the folder, what it is made of, the config, what is
/// left out and the folders to judge. `tools` are the options that name its
/// files: one for ast-grep, three for oxlint.
fn lint_project(args: &[String], tools: &[&str]) -> Option<String> {
    let (mut programs, mut config, mut ignore, mut roots) = (vec![None; tools.len()], None, Vec::new(), Vec::new());
    let mut rest = args.iter();
    while let Some(a) = rest.next() {
        if let Some(i) = tools.iter().position(|t| t == a) {
            programs[i] = Some(PathBuf::from(rest.next()?));
            continue;
        }
        match a.as_str() {
            "--config" => config = Some(PathBuf::from(rest.next()?)),
            "--ignore" | "--ignore-pattern" => ignore.push(rest.next()?.as_str()),
            _ if a.starts_with('-') || a.contains('\t') => return None,
            _ => roots.push(a.trim_end_matches('/')),
        }
    }
    // One folder in another would be judged twice, and one outside is not looked at.
    let plain = |r: &&str| !r.is_empty() && r.split('/').all(|p| !matches!(p, "" | "." | ".."));
    let apart = roots.iter().all(|a| roots.iter().filter(|b| *b == a || b.starts_with(&format!("{a}/"))).count() == 1);
    if roots.is_empty() || !roots.iter().all(plain) || !apart {
        return None;
    }
    let cwd = std::env::current_dir().ok()?;
    let programs: Vec<PathBuf> = programs.into_iter().map(|p| cwd.join(p?).canonicalize().ok()).collect::<Option<_>>()?;
    let mut parts = vec![cwd.to_str()?];
    parts.extend(programs.iter().map(|p| p.to_str()).collect::<Option<Vec<_>>>()?);
    let (config, ignore, roots) = (cwd.join(config?), ignore.join("\t"), roots.join("\t"));
    parts.extend([config.to_str()?, &ignore, &roots]);
    lines(&parts)
}

/// A line for each part, this build first.
fn lines(parts: &[&str]) -> Option<String> {
    let build = std::env::current_exe().ok()?.canonicalize().ok()?;
    let parts = [&[build.to_str()?], parts].concat();
    (!parts.iter().any(|p| p.contains('\n'))).then(|| parts.join("\n"))
}

pub fn client(args: &[String]) -> i32 {
    match args.first().map(String::as_str) {
        Some("version") => println!("live-types {}", env!("CARGO_PKG_VERSION")),
        Some("status") => match ask("status") {
            Some((0, text)) => print!("{text}"),
            _ => println!("not running"),
        },
        Some("stop") => {
            ask("stop");
        }
        Some("check") => return put("check", project(&args[1..])),
        Some("lint") => return put("lint", lint_project(&args[1..], &["--program"])),
        Some("oxlint") => return put("oxlint", lint_project(&args[1..], &["--node", "--script", "--library"])),
        _ => {
            eprintln!("use: {CHECK} | {LINT} | {OXLINT} | status | stop | version");
            return 64;
        }
    }
    0
}

/// The answer to a question: a code and a text. `None` when nobody is there.
fn ask(question: &str) -> Option<(i32, String)> {
    let s = UnixStream::connect(home().join("sock")).ok()?;
    Some(talk(s, question).unwrap_or((BROKEN, String::new())))
}

fn talk(mut s: UnixStream, question: &str) -> Option<(i32, String)> {
    s.set_read_timeout(Some(Duration::from_secs(number("LIVE_WAIT_S", 120)))).ok()?;
    s.write_all(question.as_bytes()).ok()?;
    s.shutdown(std::net::Shutdown::Write).ok()?;
    let mut text = String::new();
    s.read_to_string(&mut text).ok()?;
    // An answer ends with its own length: half of one is none.
    let (text, tail) = text.trim_end_matches('\n').rsplit_once('\n')?;
    let (code, len) = tail.split_once(' ')?;
    (len.parse() == Ok(text.len())).then(|| (code.parse().unwrap_or(CANNOT), text.to_string()))
}

const CHECK: &str = "check [-p <tsconfig>] [--typeRoots <dir>]";
const LINT: &str = "lint --program <ast-grep> --config <file> [--ignore <name>] <folder>...";
const OXLINT: &str = "oxlint --node <node> --script <oxlint> --library <file> --config <file> [--ignore-pattern <pattern>] <folder>...";

/// Asks the resident program, and starts one when there is none.
fn put(what: &str, project: Option<String>) -> i32 {
    let Some(project) = project else {
        return cannot(&format!("use: {}", match what {
            "lint" => LINT,
            "oxlint" => OXLINT,
            _ => CHECK,
        }));
    };
    let question = format!("{what}\n{project}");
    let mut own: Option<Child> = None;
    let mut broken = 0;
    let until = Instant::now() + Duration::from_secs(10);
    while Instant::now() < until {
        match ask(&question) {
            Some((GONE, _)) => {}
            // One that was ending when it was asked. The second time it is the
            // question that ends it.
            Some((BROKEN, _)) if broken == 0 => broken = 1,
            Some((BROKEN, _)) => {
                return cannot("the resident program ended before it answered; see its log");
            }
            Some((CANNOT, why)) => return cannot(&why),
            Some((code, text)) => {
                print!("{text}");
                return code;
            }
            None => {}
        }
        match own.as_mut().map(Child::try_wait) {
            // It runs, and will listen soon.
            Some(Ok(None)) => {}
            Some(Ok(Some(end))) if !end.success() => {
                return cannot("the resident program failed; see its log");
            }
            // None yet, or another had the lock: one that starts or one that ends.
            _ => match start(&project) {
                Ok(child) => own = Some(child),
                Err(why) => return cannot(&why),
            },
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    cannot("the resident program did not start; see its log")
}

/// The resident program was another build and has ended for this one.
const GONE: i32 = 76;
/// It ended in the middle of the question.
const BROKEN: i32 = 77;

fn start(project: &str) -> Result<Child, String> {
    if let Some(free) = free_percent()
        && free < number("LIVE_MIN_FREE", 15)
    {
        return Err(format!("only {free}% of this machine's memory is free"));
    }
    let home = home();
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    // It would load, end and load again.
    let note = std::fs::read_to_string(home.join("too-big")).unwrap_or_default();
    if let Some((used, of)) = note.split_once('\n')
        && of == project
        && used.parse().is_ok_and(|used: u64| used > most_mb())
    {
        return Err(format!("this project needed {used} MB, and the limit is {} MB", most_mb()));
    }
    let log = File::options().create(true).append(true).open(home.join("log"));
    let log = log.map_err(|e| e.to_string())?;
    let mut parts = project.split('\n');
    let exe = parts.next().unwrap_or_default();
    std::process::Command::new(exe)
        .arg("serve")
        .args(parts)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(log)
        .process_group(0)
        .spawn()
        .map_err(|e| e.to_string())
}

fn most_mb() -> u64 {
    number("LIVE_MAX_MB", 2000)
}

enum Event {
    Ask(UnixStream, String),
    /// Something was written in the project with this number.
    Touched(u64),
    /// Time to see which projects nobody needs.
    Tidy,
}

/// What ast-grep says about a folder. It has a thread of its own and looks at
/// the disk itself, so nobody waits for it here.
struct Linted {
    of: String,
    tool: &'static str,
    lane: LintLane,
    asked: Instant,
}

impl Linted {
    fn start(of: &str, kept: &Arc<Verdicts>) -> Option<Linted> {
        let parts: Vec<&str> = of.split('\n').collect();
        let list = |s: &str| s.split('\t').filter(|p| !p.is_empty()).map(str::to_string).collect();
        let (tool, lane) = match parts[..] {
            [cwd, program, config, ignore, roots] => {
                let setup = Setup { program: program.into(), config: config.into(), roots: list(roots), ignore: list(ignore) };
                ("ast-grep", LintLane::start(Path::new(cwd), setup, kept))
            }
            [cwd, node, script, library, config, ignore, roots] => {
                let (node, script, library) = (node.into(), script.into(), library.into());
                let setup = OxSetup { node, script, library, config: config.into(), roots: list(roots), ignore: list(ignore) };
                ("oxlint", Ox::start(Path::new(cwd), setup))
            }
            _ => return None,
        };
        Some(Linted { of: of.to_string(), tool, lane, asked: Instant::now() })
    }
}

/// The folder that a question is about.
fn folder(of: &str) -> &str {
    of.split('\n').next().unwrap_or_default()
}

/// A project in memory.
struct Lane {
    number: u64,
    /// What a question for it says: folder, config and type roots.
    of: String,
    engine: Engine,
    tree: scan::Tree,
    _watch: Option<Box<dyn fswatch::Watch>>,
    /// The answer, or why there is none.
    report: Result<String, String>,
    load: u128,
    edits: usize,
    asked: Instant,
    /// The next look for a write: whoever writes a lot of files pays for it.
    quiet_until: Instant,
    /// A look waits for the end of the quiet time.
    put_off: bool,
}

impl Lane {
    fn load(
        of: &str,
        lanes: &[Lane],
        pool: &Rc<Pool>,
        send: &mpsc::Sender<Event>,
    ) -> Result<Lane, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let start = Instant::now();
        let parts: Vec<&str> = of.split('\n').collect();
        let [cwd, config, roots] = parts[..] else {
            return Err("a question that this build does not know".to_string());
        };
        let config = ts_goport::frontend::tspath::resolve_path(cwd, &[config]);
        let roots: Vec<String> = Some(roots).filter(|r| !r.is_empty()).map(str::to_string).into_iter().collect();
        let began = SystemTime::now();
        let text = scan::content(Path::new(&config));
        let others: Vec<&Engine> = lanes.iter().map(|l| &l.engine).collect();
        let place = lane::place_of(cwd, &config);
        let engine = Engine::load(place, &config, options, roots, threads(), pool, &others)?;
        let (files, configs) = engine.inputs();
        let tree = scan::Tree::new(Path::new(cwd), files, configs, (Path::new(&config), text), began);
        let mut lane = Lane {
            number,
            of: of.to_string(),
            report: Ok(String::new()),
            engine,
            tree,
            _watch: watch(cwd, number, send.clone()),
            load: start.elapsed().as_millis(),
            edits: 0,
            asked: Instant::now(),
            quiet_until: Instant::now(),
            put_off: false,
        };
        lane.read();
        Ok(lane)
    }

    /// A worktree that was removed.
    fn is_gone(&self) -> bool {
        !Path::new(folder(&self.of)).is_dir()
    }

    fn read(&mut self) {
        self.report = self.engine.cannot().map_or_else(|| self.engine.report(), Err);
    }

    /// Takes in what was written, until nothing changes any more.
    fn look(&mut self) {
        loop {
            let began = SystemTime::now();
            let changes = self.tree.look();
            if !changes.config && changes.files.is_empty() {
                return;
            }
            self.edits += 1;
            self.engine.change(&changes.files, changes.config);
            self.tree.set_files(self.engine.inputs().0, began);
            self.read();
        }
    }
}

fn answer(mut s: UnixStream, code: i32, text: &str) {
    let _ = s.write_all(format!("{text}\n{code} {}\n", text.len()).as_bytes());
}

/// `serve <cwd> <config> <type roots>`
pub fn serve(args: &[String]) {
    let home = home();
    // One for a machine. Whoever has the lock is the one.
    let lock = File::create(home.join("lock")).expect("lock");
    if lock.try_lock().is_err() {
        return;
    }
    let _ = File::create(home.join("log"));
    let sock = home.join("sock");
    let _ = std::fs::remove_file(&sock);
    let listener = UnixListener::bind(&sock).expect("socket");
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_hook(info);
        std::process::exit(70);
    }));
    let build = std::env::current_exe().expect("exe").canonicalize().expect("exe");
    let build = build.to_str().expect("exe").to_string() + "\n";
    let me = build.clone() + &args.join("\n");

    // When the last question came, in ms after the start.
    let start = Instant::now();
    let asked = Arc::new(AtomicU64::new(0));
    let since = {
        let asked = asked.clone();
        move || start.elapsed().saturating_sub(Duration::from_millis(asked.load(Ordering::Relaxed)))
    };
    let (idle, most) = (Duration::from_secs(number("LIVE_IDLE_MIN", 20) * 60), most_mb());
    let quiet = since.clone();
    let gone = sock.clone();
    let note = (home.join("too-big"), me);
    let held = Arc::new(AtomicUsize::new(0));
    let count = held.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let used = used_mb();
        // The text that all projects share is most of it, and goes only then.
        let idle = match pressure() {
            CRITICAL.. => patience(),
            SHORT.. => patience() * 5,
            _ => idle,
        };
        if quiet() >= idle || used > most {
            eprintln!("ends: {} s without a question, {used} MB", quiet().as_secs());
            // Alone it is too big. Several can come back one by one.
            if used > most && count.load(Ordering::Relaxed) < 2 {
                let _ = std::fs::write(&note.0, format!("{used}\n{}", note.1));
            }
            let _ = std::fs::remove_file(&gone);
            std::process::exit(0);
        }
    });

    let (send, events) = mpsc::channel();
    let gone = sock.clone();
    let tidy = send.clone();
    std::thread::spawn(move || {
        while tidy.send(Event::Tidy).is_ok() {
            std::thread::sleep(Duration::from_secs(if pressure() < SHORT { 20 } else { 5 }));
        }
    });
    let asks = send.clone();
    std::thread::spawn(move || {
        for mut s in listener.incoming().flatten() {
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let mut question = String::new();
            if s.read_to_string(&mut question).is_err() {
                continue;
            }
            // Another build of this program.
            let of = question.strip_prefix("check\n").or_else(|| question.strip_prefix("lint\n")).or_else(|| question.strip_prefix("oxlint\n"));
            let other = of.is_some_and(|p| !p.starts_with(&build));
            if other || question == "stop" {
                let _ = std::fs::remove_file(&gone);
                answer(s, if other { GONE } else { 0 }, "");
                std::process::exit(0);
            }
            if question != "status" {
                asked.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
            }
            let _ = asks.send(Event::Ask(s, question));
        }
    });

    // The folder that it was started in can go away.
    let _ = std::env::set_current_dir("/");
    let pool = Rc::new(Pool::default());
    let keep = Duration::from_secs(number("LIVE_LANE_MIN", 20) * 60);
    let mut lanes: Vec<Lane> = Vec::new();
    let kept = Arc::new(Verdicts::default());
    let mut linted: Vec<Linted> = Vec::new();
    for event in events {
        // A look at a removed one would find an empty project.
        lanes.retain(|l| !l.is_gone());
        linted.retain(|l| Path::new(folder(&l.of)).is_dir());
        match event {
            Event::Touched(number) => {
                let Some(l) = lanes.iter_mut().find(|l| l.number == number) else { continue };
                let t = Instant::now();
                if t >= l.quiet_until {
                    if pressure() < SHORT {
                        linted.iter().filter(|x| folder(&x.of) == folder(&l.of)).for_each(|x| x.lane.hear());
                    }
                    l.look();
                    l.quiet_until = Instant::now() + (t.elapsed() * 10).min(Duration::from_secs(1));
                    l.put_off = false;
                } else if !l.put_off {
                    // The last write of a burst is taken in too, before anyone asks.
                    l.put_off = true;
                    let (wait, send) = (l.quiet_until - t, send.clone());
                    std::thread::spawn(move || {
                        std::thread::sleep(wait);
                        let _ = send.send(Event::Touched(number));
                    });
                }
            }
            Event::Tidy => {
                let keep = match pressure() {
                    CRITICAL.. => Duration::ZERO,
                    SHORT.. => patience(),
                    _ => keep,
                };
                let (last, had) = (lanes.iter().map(|l| l.asked).max(), lanes.len());
                lanes.retain(|l| l.asked.elapsed() < keep || Some(l.asked) == last);
                // A question may still wait for its answer. The verdicts stay.
                linted.retain(|l| l.asked.elapsed() < keep.max(Duration::from_secs(120)));
                if lanes.len() < had {
                    give_back();
                }
            }
            Event::Ask(s, q) if q == "status" => {
                let mut text = format!("{} MB, up {} s\n", used_mb(), start.elapsed().as_secs());
                for l in &lanes {
                    text += &format!(
                        "{}: {} files, loaded in {} ms, {} changes, asked {} s ago\n",
                        folder(&l.of),
                        l.engine.np.files.len(),
                        l.load,
                        l.edits,
                        l.asked.elapsed().as_secs(),
                    );
                }
                for l in &linted {
                    text += &format!("{}: {}, asked {} s ago\n", folder(&l.of), l.tool, l.asked.elapsed().as_secs());
                }
                answer(s, 0, &text);
            }
            Event::Ask(s, q) if q.starts_with("lint\n") || q.starts_with("oxlint\n") => {
                let of = q.splitn(3, '\n').nth(2).unwrap_or_default();
                let at = linted.iter().position(|l| l.of == of);
                let at = at.or_else(|| {
                    linted.push(Linted::start(of, &kept)?);
                    Some(linted.len() - 1)
                });
                let Some(at) = at else {
                    answer(s, CANNOT, "a question that this build does not know");
                    continue;
                };
                linted[at].asked = Instant::now();
                linted[at].lane.ask(Box::new(move |said, _| match said {
                    Said::Clean { state, files } => answer(s, 0, &format!("{files} files, state {state:032x}\n")),
                    Said::Listed { state, files, lines } => {
                        let more: String = lines.iter().map(|l| format!("{l}\n")).collect();
                        let state = state.map_or_else(|why| format!("read just now: {why}"), |k| format!("state {k:032x}"));
                        answer(s, 0, &format!("{files} files, {state}\n{more}"));
                    }
                    Said::Found(files) => answer(s, 2, &(files.join("\n") + "\n")),
                    Said::Cannot(why) => answer(s, CANNOT, &why),
                }));
            }
            Event::Ask(s, q) => {
                let of = q.splitn(3, '\n').nth(2).unwrap_or_default();
                let at = lanes.iter().position(|l| l.of == of);
                let l = if let Some(at) = at {
                    lanes[at].look();
                    &mut lanes[at]
                } else {
                    let mut short = pressure() >= SHORT;
                    while lanes.len() > 1 && (short || used_mb() > most * 7 / 10) {
                        let oldest = (0..lanes.len()).min_by_key(|&i| lanes[i].asked);
                        lanes.remove(oldest.unwrap_or(0));
                        short = false;
                    }
                    match Lane::load(of, &lanes, &pool, &send) {
                        Ok(l) => lanes.push(l),
                        Err(why) => {
                            answer(s, CANNOT, &why);
                            continue;
                        }
                    }
                    lanes.last_mut().expect("the new one")
                };
                l.asked = Instant::now();
                match &l.report {
                    Ok(text) => answer(s, if text.is_empty() { 0 } else { 2 }, text),
                    Err(why) => answer(s, CANNOT, why),
                }
            }
        }
        held.store(lanes.len(), Ordering::Relaxed);
    }
}

/// Without a watcher every question still gets a right answer, only later.
fn watch(root: &str, number: u64, send: mpsc::Sender<Event>) -> Option<Box<dyn fswatch::Watch>> {
    let send = std::sync::Mutex::new(send);
    let told: WatchCallback = Arc::new(move |_, _| {
        let _ = send.lock().expect("watch").send(Event::Touched(number));
    });
    let skip = ["/node_modules", "/.git", "/.out"];
    let ignore = fswatch::with_ignore(Arc::new(move |p: &str| {
        skip.iter().any(|s| p.ends_with(s) || p.contains(&format!("{s}/")))
    }));
    fswatch::default().watch_directory(root, told, &[fswatch::with_recursive(), ignore]).ok()
}

#[cfg(target_os = "macos")]
pub fn used_mb() -> u64 {
    unsafe extern "C" {
        fn proc_pid_rusage(pid: i32, flavor: i32, out: *mut u64) -> i32;
    }
    // struct rusage_info_v0: a uuid, then eight numbers. The footprint is the
    // eighth; it counts the memory that was compressed or swapped out.
    let mut info = [0u64; 32];
    let ok = unsafe { proc_pid_rusage(std::process::id() as i32, 0, info.as_mut_ptr()) };
    if ok == 0 { info[9] / 1_048_576 } else { 0 }
}

#[cfg(not(target_os = "macos"))]
pub fn used_mb() -> u64 {
    let text = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    kb(&text, "VmRSS:").unwrap_or(0) / 1024
}

#[cfg(not(target_os = "macos"))]
fn kb(text: &str, name: &str) -> Option<u64> {
    text.lines().find(|l| l.starts_with(name))?.split_whitespace().nth(1)?.parse().ok()
}

/// How short of memory the machine is, in the numbers of macOS.
const SHORT: u64 = 2;
const CRITICAL: u64 = 4;

fn pressure() -> u64 {
    number("LIVE_PRESSED", machine_pressure())
}

/// How long a project may wait for a question on a machine short of memory.
fn patience() -> Duration {
    Duration::from_secs(number("LIVE_PRESSED_S", 60))
}

#[cfg(target_os = "macos")]
fn machine_pressure() -> u64 {
    sysctl(c"kern.memorystatus_vm_pressure_level").unwrap_or(1)
}

#[cfg(not(target_os = "macos"))]
fn machine_pressure() -> u64 {
    match free_percent() {
        Some(..5) => CRITICAL,
        Some(..10) => SHORT,
        _ => 1,
    }
}

/// The allocator keeps what was freed; the machine needs it now.
#[cfg(target_os = "macos")]
fn give_back() {
    unsafe extern "C" {
        fn malloc_zone_pressure_relief(zone: *mut u8, goal: usize) -> usize;
    }
    unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
}

#[cfg(not(target_os = "macos"))]
fn give_back() {}

#[cfg(target_os = "macos")]
fn sysctl(name: &std::ffi::CStr) -> Option<u64> {
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const std::ffi::c_char,
            old: *mut i32,
            len: *mut usize,
            new: *const u8,
            new_len: usize,
        ) -> i32;
    }
    let (mut level, mut len) = (0i32, size_of::<i32>());
    let ok = unsafe { sysctlbyname(name.as_ptr(), &mut level, &mut len, std::ptr::null(), 0) };
    (ok == 0).then_some(level as u64)
}

#[cfg(target_os = "macos")]
fn free_percent() -> Option<u64> {
    sysctl(c"kern.memorystatus_level")
}

#[cfg(not(target_os = "macos"))]
fn free_percent() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    Some(kb(&text, "MemAvailable:")? * 100 / kb(&text, "MemTotal:")?.max(1))
}
