mod filter;
use alloc::{format, vec::Vec};
use core::ffi::{CStr, c_char, c_int, c_long};

unsafe extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn prctl(option: c_int, ...) -> c_int;
    fn open(path: *const c_char, flags: c_int, ...) -> c_int;
    fn close(fd: i32) -> i32;
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn poll(fds: *mut PollFd, count: usize, timeout: c_int) -> c_int;
    fn fork() -> i32;
    fn setpgid(pid: i32, group: i32) -> i32;
    fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
    fn execvp(file: *const c_char, argv: *const *const c_char) -> i32;
    fn clearenv() -> i32;
    fn putenv(value: *mut c_char) -> i32;
    fn chdir(path: *const c_char) -> i32;
    fn write(fd: i32, buf: *const core::ffi::c_void, len: usize) -> isize;
}

type Result<T> = core::result::Result<T, &'static str>;
#[derive(Default)]
struct Policy<'a> {
    paths: Vec<(&'a CStr, bool)>,
    deny: bool,
    ports: Vec<u16>,
    clear: bool,
    vars: Vec<&'a CStr>,
    cwd: Option<&'a CStr>,
    timeout: Option<i32>,
    cmd: Vec<&'a CStr>,
}

fn parse<'a>(mut args: impl Iterator<Item = &'a CStr>) -> Result<Policy<'a>> {
    let mut p = Policy::default();
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or("missing-value");
        match flag.to_bytes() {
            b"--" => {
                p.cmd = args.collect();
                break;
            }
            b"--ro" | b"--rw" => p.paths.push((value()?, flag == c"--rw")),
            b"--deny-net" => p.deny = true,
            b"--allow-tcp-port" => p.ports.push(
                value()?
                    .to_str()
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .filter(|n| *n > 0)
                    .ok_or("invalid-port")?,
            ),
            b"--env-clear" => p.clear = true,
            b"--env" => {
                let v = value()?;
                if !matches!(v.to_bytes().iter().position(|b| *b == b'='), Some(1..)) {
                    return Err("invalid-env");
                }
                p.vars.push(v);
            }
            b"--chdir" => p.cwd = Some(value()?),
            b"--timeout-ms" => {
                p.timeout = Some(
                    value()?
                        .to_str()
                        .ok()
                        .and_then(|s| s.parse().ok())
                        .filter(|n| *n > 0)
                        .ok_or("invalid-timeout")?,
                )
            }
            _ => return Err("invalid-option"),
        }
    }
    if p.cmd.is_empty() {
        return Err("missing-command");
    }
    Ok(p)
}
// Linux UAPI numbers shared by x86-64 and arm64.
const CREATE: c_long = 444;
const ADD: c_long = 445;
const RESTRICT: c_long = 446;

fn abi() -> u32 {
    // LANDLOCK_CREATE_RULESET_VERSION
    unsafe { syscall(CREATE, 0usize, 0usize, 1u32).max(0) as u32 }
}

const READ: u64 = 1 | 4 | 8; // EXECUTE | READ_FILE | READ_DIR
fn mask(version: u32) -> u64 {
    match version {
        0 => 0,
        1 => 0x1fff,
        2 => 0x3fff,
        3 | 4 => 0x7fff,
        _ => 0xffff,
    }
}

#[repr(C, packed)]
struct PathRule {
    rights: u64,
    fd: i32,
}

fn restrict(p: &Policy, version: u32) -> Result<()> {
    if version == 0 {
        return Err("landlock-unavailable");
    }
    if !p.ports.is_empty() && version < 4 {
        return Err("tcp-rules-unavailable");
    }
    let fs = mask(version);
    let net = version >= 4 && (p.deny || !p.ports.is_empty());
    let attr = [fs, if net { 3 } else { 0 }]; // BIND_TCP | CONNECT_TCP
    // SAFETY: UAPI buffers live through each synchronous syscall. Successful
    // create/open calls return fresh descriptors closed after use.
    let fd = unsafe {
        syscall(
            CREATE,
            attr.as_ptr(),
            if net { 16usize } else { 8usize },
            0u32,
        )
    };
    if fd < 0 {
        return Err("create-ruleset");
    }
    let rules = fd as i32;
    for (path, write) in &p.paths {
        let fd = unsafe { open(path.as_ptr(), 0o10000000 | 0o2000000) }; // O_PATH | O_CLOEXEC
        if fd < 0 {
            return Err("open-policy-path");
        }
        // statx(AT_EMPTY_PATH) inspects the pinned inode. stx_mode is at byte 28.
        #[cfg(target_arch = "x86_64")]
        const STATX: c_long = 332;
        #[cfg(target_arch = "aarch64")]
        const STATX: c_long = 291;
        let mut stat = [0u64; 32];
        if unsafe { syscall(STATX, fd, c"".as_ptr(), 0x1000, 1, stat.as_mut_ptr()) } < 0 {
            return Err("stat-policy-path");
        }
        let mode = (stat[3] >> 32) as u16;
        let mut rights = if *write { fs } else { READ };
        if mode & 0xf000 != 0x4000 {
            rights &= 1 | 2 | 4 | (1 << 14) | (1 << 15);
        }
        let rule = PathRule { rights, fd };
        if unsafe { syscall(ADD, rules, 1u32, &rule, 0u32) } < 0 {
            return Err("add-path");
        }
        unsafe { close(fd) };
    }
    for port in &p.ports {
        let rule = [2u64, u64::from(*port)]; // outbound only
        if unsafe { syscall(ADD, rules, 2u32, rule.as_ptr(), 0u32) } < 0 {
            return Err("add-port");
        }
    }
    if unsafe { syscall(RESTRICT, rules, 0u32) } < 0 {
        return Err("restrict-self");
    }
    unsafe { close(rules) };
    Ok(())
}

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

fn execute(p: Policy) -> Result<i32> {
    // Single-threaded launcher. argv storage outlives putenv and execvp.
    if p.clear && unsafe { clearenv() } != 0 {
        return Err("clear-env");
    }
    for v in p.vars {
        if unsafe { putenv(v.as_ptr().cast_mut()) } != 0 {
            return Err("set-env");
        }
    }
    if let Some(dir) = p.cwd
        && unsafe { chdir(dir.as_ptr()) } != 0
    {
        return Err("chdir");
    }
    let mut args: Vec<_> = p.cmd.iter().map(|s| s.as_ptr()).collect();
    args.push(core::ptr::null());
    if let Some(ms) = p.timeout {
        let pid = unsafe { fork() };
        if pid < 0 {
            return Err("fork");
        }
        if pid > 0 {
            return supervise(pid, ms);
        }
        if unsafe { setpgid(0, 0) } != 0 {
            return Err("process-group");
        }
    }
    unsafe { execvp(args[0], args.as_ptr()) };
    Err("exec")
}

fn supervise(pid: i32, ms: i32) -> Result<i32> {
    // Both sides set the group to avoid a race with exec or the deadline.
    unsafe { setpgid(pid, pid) };
    let fd = unsafe { syscall(434, pid, 0u32) } as i32; // pidfd_open
    let result = if fd < 0 {
        -1
    } else {
        let mut fds = PollFd {
            fd,
            events: 1,
            revents: 0,
        };
        unsafe { poll(&mut fds, 1, ms) }
    };
    // Keep the group leader unreaped until the group has been signalled.
    unsafe {
        kill(-pid, 9);
        kill(pid, 9);
    }
    let mut status = 0;
    if unsafe { waitpid(pid, &mut status, 0) } != pid {
        return Err("wait");
    }
    match result {
        -1 => Err("pidfd-poll"),
        0 => Ok(124),
        _ if status & 127 != 0 => Ok(128 + (status & 127)),
        _ => Ok((status >> 8) & 255),
    }
}

pub(super) fn run(args: &[&CStr]) -> Result<i32> {
    let version = abi();
    let nnp = unsafe { prctl(38, 1usize, 0usize, 0usize, 0usize) } == 0;
    let closed = unsafe { syscall(436, 3u32, u32::MAX, 4u32) } == 0; // close_range(CLOEXEC)
    if args == [c"--probe-json"] {
        let fs = nnp && restrict(&Policy::default(), version).is_ok();
        let net = nnp && filter::install(false).is_ok();
        let ready = fs && net && closed;
        let arch = if cfg!(target_arch = "x86_64") {
            "x86_64"
        } else {
            "aarch64"
        };
        let msg = format!(
            concat!(
                r#"{{"schema":"siso.sandbox-probe/1","os":"linux","arch":"{}","#,
                r#""landlock_abi":{},"seccomp_net_deny":{},"ready":{}}}"#,
                "\n"
            ),
            arch, version, net, ready
        );
        unsafe { write(1, msg.as_ptr().cast(), msg.len()) };
        return Ok(0);
    }
    let p = parse(args.iter().copied())?;
    if !nnp {
        return Err("no-new-privs");
    }
    if !closed {
        return Err("close-range");
    }
    restrict(&p, version)?;
    if p.deny || !p.ports.is_empty() {
        filter::install(!p.ports.is_empty())?;
    }
    execute(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn masks() {
        assert_eq!(
            [0, 1, 2, 3, 4, 5, 8].map(mask),
            [0, 8191, 16383, 32767, 32767, 65535, 65535]
        );
    }
    #[test]
    fn arguments() {
        let p = parse(
            [
                c"--env",
                c"A=b=c",
                c"--allow-tcp-port",
                c"443",
                c"--",
                c"--ro",
            ]
            .into_iter(),
        )
        .unwrap();
        assert_eq!(p.vars[0], c"A=b=c");
        assert_eq!(p.cmd[0], c"--ro");
        for (k, v) in [
            (c"--env", c"=x"),
            (c"--timeout-ms", c"-1"),
            (c"--allow-tcp-port", c"65536"),
        ] {
            assert!(parse([k, v, c"--", c"true"].into_iter()).is_err())
        }
        assert_eq!(run(&[c"--ro"]), Err("missing-value"));
    }
}
