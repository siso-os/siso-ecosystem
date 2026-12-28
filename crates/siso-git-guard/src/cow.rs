// A fixture is writable independently of its source, even after chmod. Never share inodes.
use crate::{Result, invalid};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
fn reflink(src: &Path, dst: &Path) -> io::Result<bool> {
    use std::ffi::{c_int, c_ulong};
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn ioctl(fd: c_int, op: c_ulong, ...) -> c_int;
    }
    const FICLONE: c_ulong = 0x40049409;
    let input = fs::File::open(src)?;
    let output = fs::File::create_new(dst)?;
    // SAFETY: FICLONE takes a source fd by value. Both descriptors remain open.
    if unsafe { ioctl(output.as_raw_fd(), FICLONE, input.as_raw_fd()) } == 0 {
        return Ok(true);
    }
    drop(output);
    fs::remove_file(dst)?;
    Ok(false)
}

#[cfg(target_os = "macos")]
fn reflink(src: &Path, dst: &Path) -> io::Result<bool> {
    use std::ffi::{CString, c_char, c_int};
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn clonefile(src: *const c_char, dst: *const c_char, flags: u32) -> c_int;
    }
    let src = CString::new(src.as_os_str().as_bytes())?;
    let dst = CString::new(dst.as_os_str().as_bytes())?;
    // SAFETY: both NUL-terminated paths remain live throughout the call.
    Ok(unsafe { clonefile(src.as_ptr(), dst.as_ptr(), 0) } == 0)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn reflink(_src: &Path, _dst: &Path) -> io::Result<bool> {
    Ok(false)
}

fn populate(
    root: &Path,
    src: &Path,
    dst: &Path,
    links: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<()> {
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ty = entry.file_type()?;
        if ty.is_dir() {
            fs::create_dir(&to)?;
            populate(root, &from, &to, links)?;
        } else if ty.is_file() {
            if !reflink(&from, &to)? {
                fs::copy(&from, &to)?;
            }
            fs::set_permissions(&to, entry.metadata()?.permissions())?;
        } else if ty.is_symlink() {
            let target = fs::read_link(&from)?;
            if target.is_absolute() {
                return invalid("unsafe fixture symlink");
            }
            let relative = from.canonicalize()?.strip_prefix(root)?.to_owned();
            std::os::unix::fs::symlink(target, &to)?;
            links.push((to, relative));
        } else {
            return invalid("unsupported fixture entry");
        }
    }
    fs::set_permissions(dst, fs::metadata(src)?.permissions())?;
    Ok(())
}

pub fn run(src: &Path, dst: &Path) -> Result<()> {
    let root = src.canonicalize()?;
    let parent = std::path::absolute(dst)?
        .parent()
        .ok_or("invalid destination")?
        .canonicalize()?;
    if !root.is_dir() || parent.starts_with(&root) {
        return invalid("invalid fixture directories");
    }
    fs::create_dir(dst)?;
    let copy = (|| -> Result<()> {
        let dest = dst.canonicalize()?;
        let mut links = vec![];
        populate(&root, &root, &dest, &mut links)?;
        // A relative link can climb out and re-enter through the original fixture name.
        // Check the relocated graph after all forward references are in place.
        for (link, relative) in links {
            if link.canonicalize()? != dest.join(relative) {
                return invalid("fixture link changed target");
            }
        }
        Ok(())
    })();
    if let Err(e) = copy {
        let _ = fs::remove_dir_all(dst);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Temp;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    #[test]
    fn independent_files_and_no_recursive_destination() {
        let temp = Temp::new();
        let src = temp.0.join("src");
        let dst = temp.0.join("dst");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("x"), b"data").unwrap();
        fs::set_permissions(src.join("x"), fs::Permissions::from_mode(0o751)).unwrap();
        assert!(run(&src, &src.join("nested")).is_err());
        run(&src, &dst).unwrap();
        assert!(run(&src, &dst).is_err());
        let file = dst.join("x");
        assert_ne!(
            file.metadata().unwrap().ino(),
            src.join("x").metadata().unwrap().ino()
        );
        assert_eq!(file.metadata().unwrap().mode() & 0o777, 0o751);
        fs::write(file, b"changed").unwrap();
        assert_eq!(fs::read(src.join("x")).unwrap(), b"data");
    }

    #[test]
    fn cloned_relative_link_cannot_point_back_to_original() {
        let temp = Temp::new();
        let src = temp.0.join("src");
        let dst = temp.0.join("dst");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("x"), b"original").unwrap();
        symlink("../src/x", src.join("alias")).unwrap();
        assert!(run(&src, &dst).is_err());
        assert!(!dst.exists());
    }

    #[test]
    fn removes_partial_clone_on_escape() {
        let temp = Temp::new();
        let src = temp.0.join("src");
        let dst = temp.0.join("dst");
        fs::create_dir(&src).unwrap();
        symlink("..", src.join("bad")).unwrap();
        assert!(run(&src, &dst).is_err());
        assert!(!dst.exists());
    }
}
