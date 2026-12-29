mod cow;
mod git_batch;
mod hash_inputs;
mod safe_path;
mod sha256;

use std::path::Path;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn invalid<T>(message: &'static str) -> Result<T> {
    Err(message.into())
}

fn run() -> Result<()> {
    let args = std::env::args_os()
        .skip(1)
        .map(|s| s.into_string().map_err(|_| "non-UTF-8 argument"))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    match args.as_slice() {
        [flag] if flag == "--version" => {
            println!(concat!(
                env!("CARGO_PKG_NAME"),
                " ",
                env!("CARGO_PKG_VERSION")
            ));
            Ok(())
        }
        [op, src, dst] if op == "clone-fixture" => cow::run(Path::new(src), Path::new(dst)),
        [op, flag, root, rest @ ..] if flag == "--root" => {
            let root = Path::new(root).canonicalize()?;
            if !root.is_dir() {
                return invalid("expected root directory");
            }
            match op.as_str() {
                "hash-inputs" => hash_inputs::run(&root, rest),
                "git-guard" => git_batch::run(&root, rest),
                _ => invalid("unknown command"),
            }
        }
        _ => invalid(
            "expected hash-inputs --root DIR, git-guard --root DIR or clone-fixture SRC DST",
        ),
    }
}

fn main() -> std::process::ExitCode {
    if let Err(e) = run() {
        eprintln!("siso-git-guard: {e}");
        return std::process::ExitCode::from(2);
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };

    pub struct Temp(pub PathBuf);
    impl Temp {
        pub fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "siso-guard-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
}
