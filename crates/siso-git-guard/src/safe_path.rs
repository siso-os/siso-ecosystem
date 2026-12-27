use crate::{Result, invalid};
use std::path::{Path, PathBuf};

/// Keep the lexical check in sync with packages/host/git-read.ts, before Path normalizes it.
pub fn check(name: &str) -> Result<()> {
    if name.contains(['\0', '\\'])
        || name
            .split('/')
            .any(|s| matches!(s, "" | "." | "..") || s.eq_ignore_ascii_case(".git"))
    {
        return invalid("unsafe repository path");
    }
    Ok(())
}

pub fn text(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(|| "non-UTF-8 path".into())
}

/// Check both the spelling and the resolved target, including intermediate symlinks.
pub fn resolve(root: &Path, name: &str) -> Result<PathBuf> {
    check(name)?;
    let real = root.join(name).canonicalize()?;
    check(text(real.strip_prefix(root)?)?)?;
    Ok(real)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lexical_parity() {
        for p in [
            "",
            ".",
            "..",
            "./x",
            "a/../b",
            ".GiT/config",
            "a/.git",
            "a//b",
            "/a",
            "a/",
            "a\\b",
            "a\0b",
        ] {
            assert!(check(p).is_err());
        }
        for p in [".github", "a/.gitignore", "..a", "a\nb", "x\ty", "x y/λ"] {
            check(p).unwrap();
        }
    }
}
