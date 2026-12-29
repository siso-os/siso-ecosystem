// Linux uses the system C entry point to avoid linking Rust's unwinder and
// backtrace runtime into the small release launcher.
#![cfg_attr(all(target_os = "linux", not(test)), no_main)]
#![cfg_attr(all(target_os = "linux", panic = "abort", not(test)), no_std)]

#[cfg(target_os = "linux")]
extern crate alloc;
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod linux;
#[cfg(all(target_os = "linux", panic = "abort", not(test)))]
mod runtime;

#[cfg(all(target_os = "linux", not(test)))]
#[unsafe(no_mangle)]
unsafe extern "C" fn main(argc: i32, argv: *const *const core::ffi::c_char) -> i32 {
    use alloc::{format, vec::Vec};
    use core::ffi::CStr;
    unsafe extern "C" {
        fn write(fd: i32, buf: *const core::ffi::c_void, len: usize) -> isize;
    }
    // libc supplies argc valid NUL-terminated arguments for the life of main.
    let args: Vec<_> = unsafe { core::slice::from_raw_parts(argv, argc as usize) }
        .iter()
        .skip(1)
        .map(|p| unsafe { CStr::from_ptr(*p) })
        .collect();
    if args == [c"--version"] {
        let msg = concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION"), "\n");
        unsafe { write(1, msg.as_ptr().cast(), msg.len()) };
        return 0;
    }
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    let result = linux::run(&args);
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    let result: Result<i32, &str> = if args == [c"--probe-json"] {
        let msg=b"{\"schema\":\"siso.sandbox-probe/1\",\"os\":\"linux\",\"ready\":false,\"reason\":\"unsupported-arch\"}\n";
        unsafe { write(1, msg.as_ptr().cast(), msg.len()) };
        Ok(0)
    } else {
        Err("unsupported-arch")
    };
    match result {
        Ok(code) => code,
        Err(reason) => {
            let msg = format!("{{\"schema\":\"siso.sandbox-error/1\",\"reason\":\"{reason}\"}}\n");
            unsafe { write(2, msg.as_ptr().cast(), msg.len()) };
            78
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn main() -> std::process::ExitCode {
    use std::{env, process::ExitCode};
    if env::args_os().skip(1).eq(["--version"]) {
        println!(concat!(
            env!("CARGO_PKG_NAME"),
            " ",
            env!("CARGO_PKG_VERSION")
        ));
        return ExitCode::SUCCESS;
    }
    if env::args_os().skip(1).eq(["--probe-json"]) {
        println!(
            r#"{{"schema":"siso.sandbox-probe/1","os":"{}","arch":"{}","landlock_abi":0,"seccomp_net_deny":false,"ready":false,"reason":"unsupported-os"}}"#,
            env::consts::OS,
            env::consts::ARCH
        );
        return ExitCode::SUCCESS;
    }
    eprintln!(r#"{{"schema":"siso.sandbox-error/1","reason":"unsupported-os"}}"#);
    ExitCode::from(78)
}
