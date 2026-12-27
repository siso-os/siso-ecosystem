// SPDX-License-Identifier: MIT
//! Clone a stopped snapshot into a fresh directory. Never follow tablespace links.
use std::os::unix::fs::DirBuilderExt;
use std::{fmt, fs, io, path::Path, time::Instant};

#[cfg(target_os = "linux")]
fn native(src: &Path, dst: &Path) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::{
        ffi::{c_int, c_ulong},
        os::fd::AsRawFd,
    };
    unsafe extern "C" {
        fn ioctl(fd: c_int, request: c_ulong, ...) -> c_int;
    }
    const FICLONE: c_ulong = 0x40049409;
    let from = fs::File::open(src)?;
    let to = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dst)?;
    // SAFETY: both descriptors stay open for the call. FICLONE takes the source fd by value.
    if unsafe { ioctl(to.as_raw_fd(), FICLONE, from.as_raw_fd()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn native(src: &Path, dst: &Path) -> io::Result<()> {
    use std::{
        ffi::{CString, c_char, c_int},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn clonefile(src: *const c_char, dst: *const c_char, flags: u32) -> c_int;
    }
    let from = CString::new(src.as_os_str().as_bytes())?;
    let to = CString::new(dst.as_os_str().as_bytes())?;
    // SAFETY: both nul-terminated paths are live for the call.
    if unsafe { clonefile(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn native(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[derive(Default)]
pub struct Stats {
    copied: bool,
    files: u64,
    bytes: u64,
    elapsed_ms: f64,
}
impl fmt::Display for Stats {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mode = if self.copied || self.files == 0 {
            "copy"
        } else if cfg!(target_os = "macos") {
            "clonefile"
        } else {
            "reflink"
        };
        write!(
            f,
            r#"{{"mode":"{}","files":{},"bytes":{},"elapsed_ms":{:.3}}}"#,
            mode, self.files, self.bytes, self.elapsed_ms
        )
    }
}

fn create(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)
}

fn walk(src: &Path, dst: &Path, stats: &mut Stats) -> io::Result<()> {
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let info = entry.metadata()?;
        if info.is_dir() {
            create(&to)?;
            walk(&from, &to, stats)?;
        } else if info.is_file() {
            if let Err(err) = native(&from, &to) {
                if !matches!(
                    err.kind(),
                    io::ErrorKind::Unsupported
                        | io::ErrorKind::CrossesDevices
                        | io::ErrorKind::InvalidInput
                ) && !matches!(err.raw_os_error(), Some(25 | 45 | 95 | 102))
                {
                    return Err(err);
                }
                fs::copy(&from, &to)?;
                stats.copied = true;
            }
            stats.files += 1;
            stats.bytes += info.len();
            fs::set_permissions(&to, info.permissions())?;
        } else {
            return Err(io::Error::other(
                "symlinks and special files are unsupported",
            ));
        }
    }
    fs::set_permissions(dst, fs::metadata(src)?.permissions())
}

pub fn clone_dir(src: &Path, dst: &Path) -> io::Result<Stats> {
    let started = Instant::now();
    if !src.symlink_metadata()?.is_dir() {
        return Err(io::Error::other("expected a directory"));
    }
    let src = src.canonicalize()?;
    let parent = dst
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .canonicalize()?;
    if parent.starts_with(&src) {
        return Err(io::Error::other("destination inside source"));
    }
    create(dst)?;
    let mut stats = Stats::default();
    if let Err(err) = walk(&src, dst, &mut stats) {
        let _ = fs::remove_dir_all(dst);
        return Err(err);
    }
    stats.elapsed_ms = started.elapsed().as_secs_f64() * 1000.;
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_copy_and_safe_failure() -> io::Result<()> {
        let root = std::env::temp_dir().join(format!("siso-clone-{}", std::process::id()));
        create(&root)?;
        let src = root.join("src");
        let dst = root.join("dst");
        create(&src)?;
        create(&src.join("empty"))?;
        fs::write(src.join("data"), [0, 1, 255])?;
        let stats = clone_dir(&src, &dst)?;
        assert_eq!((stats.files, stats.bytes), (1, 3));
        assert!(dst.join("empty").is_dir());
        assert_eq!(fs::read(dst.join("data"))?, [0, 1, 255]);
        fs::write(dst.join("data"), "other")?;
        assert_eq!(fs::read(src.join("data"))?, [0, 1, 255]);
        assert!(clone_dir(&src, &dst).is_err());
        assert!(clone_dir(&src, &src.join("sub")).is_err());
        std::os::unix::fs::symlink(&dst, src.join("link"))?;
        assert!(clone_dir(&src, &root.join("bad")).is_err());
        assert!(!root.join("bad").exists());
        fs::remove_dir_all(root)
    }
}
