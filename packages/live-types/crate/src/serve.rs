//! One program in memory for a machine, and the command that asks it.
//!
//! `check -p <tsconfig> [--typeRoots <dir>]` prints the errors of the project
//! as `tsc --noEmit --pretty false` does, and exits with 0 or 2. It starts the
//! resident program when there is none. It exits with 75 when the resident
//! program cannot answer; the caller then runs the ordinary compiler.
//! `status` and `stop` do what they say.
//!
//! The resident program ends by itself after LIVE_IDLE_MIN minutes without a
//! question (20), above LIVE_MAX_MB of memory (1500), and when anything in it
//! fails. It serves one project; another project gets it after two minutes
//! without a question.

use super::{Engine, options, scan, threads};
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant, SystemTime};
use ts_goport::fswatch::{self, WatchCallback};

const CANNOT: i32 = 75;
/// How long a project keeps the resident program from another one.
const KEEP: Duration = Duration::from_secs(120);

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
    let build = std::env::current_exe().ok()?.canonicalize().ok()?;
    let cwd = std::env::current_dir().ok()?;
    let config = cwd.join(config);
    let parts = [build.to_str()?, cwd.to_str()?, config.to_str()?, &roots];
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
        Some("check") => return check(&args[1..]),
        _ => {
            eprintln!("use: check [-p <tsconfig>] [--typeRoots <dir>] | status | stop | version");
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

fn check(args: &[String]) -> i32 {
    let Some(project) = project(args) else {
        return cannot("use: check [-p <tsconfig>] [--typeRoots <dir>]");
    };
    let question = format!("check\n{project}");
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

/// The resident program was for something else and has ended for this one.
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
    number("LIVE_MAX_MB", 1500)
}

enum Event {
    Ask(UnixStream, String),
    Touched,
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
    let (cwd, config) = (args[0].clone(), args[1].clone());
    let build = std::env::current_exe().expect("exe").canonicalize().expect("exe");
    let me = [&[build.to_str().expect("exe").to_string()], args].concat().join("\n");

    // When the last question came, in ms after the start.
    let start = Instant::now();
    let asked = Arc::new(AtomicU64::new(0));
    let since = {
        let asked = asked.clone();
        move || start.elapsed().saturating_sub(Duration::from_millis(asked.load(Ordering::Relaxed)))
    };
    let (idle, most) = (number("LIVE_IDLE_MIN", 20) * 60, most_mb());
    let quiet = since.clone();
    let gone = sock.clone();
    let note = (home.join("too-big"), me.clone());
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let used = used_mb();
        if quiet().as_secs() >= idle || used > most {
            eprintln!("ends: {} s without a question, {used} MB", quiet().as_secs());
            if used > most {
                let _ = std::fs::write(&note.0, format!("{used}\n{}", note.1));
            }
            let _ = std::fs::remove_file(&gone);
            std::process::exit(0);
        }
    });

    let (send, events) = mpsc::channel();
    let touched = send.clone();
    let gone = sock.clone();
    let of = me.clone();
    std::thread::spawn(move || {
        for mut s in listener.incoming().flatten() {
            let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
            let mut question = String::new();
            if s.read_to_string(&mut question).is_err() {
                continue;
            }
            // Another project, or another build of this program.
            let other = question.strip_prefix("check\n").is_some_and(|p| p != of);
            if other && since() < KEEP {
                let whose = of.split('\n').nth(1).unwrap_or_default();
                answer(s, CANNOT, &format!("the resident program is in use for {whose}"));
                continue;
            }
            if other || question == "stop" {
                let _ = std::fs::remove_file(&gone);
                answer(s, if other { GONE } else { 0 }, "");
                std::process::exit(0);
            }
            if question != "status" {
                asked.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
            }
            let _ = send.send(Event::Ask(s, question));
        }
    });

    std::env::set_current_dir(&cwd).expect("the project's folder");
    let began = SystemTime::now();
    let text = scan::content(Path::new(&config));
    let roots: Vec<String> = args[2..].iter().filter(|r| !r.is_empty()).cloned().collect();
    let mut engine = Engine::load(&config, options, roots, threads());
    let load = start.elapsed().as_millis();
    let (files, configs) = engine.inputs();
    let mut tree = scan::Tree::new(Path::new(&cwd), files, configs, (Path::new(&config), text), began);
    let _watch = watch(&cwd, touched);
    let mut report = engine.report();
    let mut edits = 0;
    let mut quiet_until = Instant::now();
    for event in events {
        if matches!(event, Event::Touched) && Instant::now() < quiet_until {
            continue;
        }
        let t = Instant::now();
        // Written while it was read: look again until nothing changed.
        loop {
            let began = SystemTime::now();
            let changes = tree.look();
            if !changes.config && changes.files.is_empty() {
                break;
            }
            edits += 1;
            engine.change(&changes.files, changes.config);
            tree.set_files(engine.inputs().0, began);
            report = engine.report();
        }
        match event {
            Event::Touched => {
                // The look is paid for by whoever writes a lot of files.
                quiet_until = Instant::now() + (t.elapsed() * 10).min(Duration::from_secs(1));
            }
            Event::Ask(s, q) if q == "status" => {
                let files = engine.np.files.len();
                answer(s, 0, &format!(
                    "{cwd}\n{files} files, loaded in {load} ms, {edits} changes, {} MB, up {} s\n",
                    used_mb(), start.elapsed().as_secs(),
                ));
            }
            Event::Ask(s, _) if engine.cannot().is_some() => {
                answer(s, CANNOT, &engine.cannot().unwrap_or_default());
            }
            Event::Ask(s, _) => {
                let bad = !report.is_empty();
                answer(s, if bad { 2 } else { 0 }, &report);
            }
        }
    }
}

/// Without a watcher every question still gets a right answer, only later.
fn watch(root: &str, send: mpsc::Sender<Event>) -> Option<Box<dyn fswatch::Watch>> {
    let send = std::sync::Mutex::new(send);
    let told: WatchCallback = Arc::new(move |_, _| {
        let _ = send.lock().expect("watch").send(Event::Touched);
    });
    let skip = ["/node_modules", "/.git", "/.out"];
    let ignore = fswatch::with_ignore(Arc::new(move |p: &str| {
        skip.iter().any(|s| p.ends_with(s) || p.contains(&format!("{s}/")))
    }));
    fswatch::default().watch_directory(root, told, &[fswatch::with_recursive(), ignore]).ok()
}

#[cfg(target_os = "macos")]
fn used_mb() -> u64 {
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
fn used_mb() -> u64 {
    let text = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    kb(&text, "VmRSS:").unwrap_or(0) / 1024
}

#[cfg(not(target_os = "macos"))]
fn kb(text: &str, name: &str) -> Option<u64> {
    text.lines().find(|l| l.starts_with(name))?.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(target_os = "macos")]
fn free_percent() -> Option<u64> {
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
    let name = c"kern.memorystatus_level".as_ptr();
    let ok = unsafe { sysctlbyname(name, &mut level, &mut len, std::ptr::null(), 0) };
    (ok == 0).then_some(level as u64)
}

#[cfg(not(target_os = "macos"))]
fn free_percent() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    Some(kb(&text, "MemAvailable:")? * 100 / kb(&text, "MemTotal:")?.max(1))
}
