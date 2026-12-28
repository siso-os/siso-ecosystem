//! Single directory walk skipping `.git`, `node_modules`, `target`, `.next`, `dist`, `.out`.
//!
//! Uses `DirEntry::file_type()` (Linux `d_type`, zero extra `stat` syscalls) and parallelises
//! top-level directory traversal inside `std::thread::scope` so walking ~13k files takes a few ms.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".next", "dist", ".out"];

#[derive(Debug, Clone)]
pub struct WalkedFile {
    /// Repo-relative POSIX path (`a/b/c.ts`).
    pub rel_path: String,
    /// Absolute/joined filesystem path ready for `File::open`.
    pub abs_path: PathBuf,
}

fn is_skipped_dir(name: &str) -> bool {
    SKIP_DIRS.contains(&name)
}

fn walk_dir_serial(dir: &Path, rel_prefix: &str, out: &mut Vec<WalkedFile>) -> Result<(), String> {
    let mut stack: Vec<(PathBuf, String)> = vec![(dir.to_path_buf(), rel_prefix.to_owned())];
    while let Some((cur_dir, cur_rel)) = stack.pop() {
        let entries = fs::read_dir(&cur_dir)
            .map_err(|err| format!("failed to read directory {}: {err}", cur_dir.display()))?;
        for entry_res in entries {
            let entry = entry_res.map_err(|err| {
                format!(
                    "failed to read entry in directory {}: {err}",
                    cur_dir.display()
                )
            })?;
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            let os_name = entry.file_name();
            let name = os_name.to_str().ok_or("non-UTF8 path")?;
            if ft.is_dir() {
                if is_skipped_dir(name) {
                    continue;
                }
                let next_rel = if cur_rel.is_empty() {
                    name.to_owned()
                } else {
                    let mut s = String::with_capacity(cur_rel.len() + 1 + name.len());
                    s.push_str(&cur_rel);
                    s.push('/');
                    s.push_str(name);
                    s
                };
                stack.push((entry.path(), next_rel));
            } else if ft.is_file() {
                let rel_path = if cur_rel.is_empty() {
                    name.to_owned()
                } else {
                    let mut s = String::with_capacity(cur_rel.len() + 1 + name.len());
                    s.push_str(&cur_rel);
                    s.push('/');
                    s.push_str(name);
                    s
                };
                out.push(WalkedFile {
                    rel_path,
                    abs_path: entry.path(),
                });
            }
        }
    }
    Ok(())
}

/// Walks `repo` once, returning every regular file outside skipped directories.
/// Uses `std::thread::scope` work-stealing over top-level directories for maximum I/O throughput.
pub fn walk_repo(repo: &Path, threads: usize) -> Result<Vec<WalkedFile>, String> {
    let entries = fs::read_dir(repo)
        .map_err(|err| format!("failed to read repo root {}: {err}", repo.display()))?;

    let mut root_files: Vec<WalkedFile> = Vec::new();
    let mut subdirs: Vec<(PathBuf, String)> = Vec::new();

    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            format!(
                "failed to read entry in repo root {}: {err}",
                repo.display()
            )
        })?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        let os_name = entry.file_name();
        let name = os_name.to_str().ok_or("non-UTF8 path")?;
        if ft.is_dir() {
            if !is_skipped_dir(name) {
                subdirs.push((entry.path(), name.to_owned()));
            }
        } else if ft.is_file() {
            root_files.push(WalkedFile {
                rel_path: name.to_owned(),
                abs_path: entry.path(),
            });
        }
    }

    if threads <= 1 {
        for (dir, rel) in subdirs {
            walk_dir_serial(&dir, &rel, &mut root_files)?;
        }
        return Ok(root_files);
    }

    // Expand one level deeper so large subtrees spread across cores.
    let mut work_dirs: Vec<(PathBuf, String)> = Vec::with_capacity(subdirs.len() * 4);
    for (dir, rel) in subdirs {
        let children = fs::read_dir(&dir).map_err(|e| e.to_string())?;
        for child_res in children {
            let child = child_res.map_err(|e| e.to_string())?;
            let ft = child.file_type().map_err(|e| e.to_string())?;
            let os_name = child.file_name();
            let name = os_name.to_str().ok_or("non-UTF8 path")?;
            let mut next_rel = String::with_capacity(rel.len() + 1 + name.len());
            next_rel.push_str(&rel);
            next_rel.push('/');
            next_rel.push_str(name);
            if ft.is_dir() {
                if !is_skipped_dir(name) {
                    work_dirs.push((child.path(), next_rel));
                }
            } else if ft.is_file() {
                root_files.push(WalkedFile {
                    rel_path: next_rel,
                    abs_path: child.path(),
                });
            }
        }
    }

    let queue = Mutex::new(work_dirs);
    let worker_count = threads.clamp(1, 16);
    let mut results: Vec<Result<Vec<WalkedFile>, String>> = Vec::with_capacity(worker_count);

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let queue_ref = &queue;
            handles.push(scope.spawn(move || -> Result<Vec<WalkedFile>, String> {
                let mut local = Vec::with_capacity(1024);
                loop {
                    let next_item = {
                        let Ok(mut guard) = queue_ref.lock() else {
                            return Err("directory walk queue poisoned".to_owned());
                        };
                        guard.pop()
                    };
                    let Some((dir, rel)) = next_item else {
                        break;
                    };
                    walk_dir_serial(&dir, &rel, &mut local)?;
                }
                Ok(local)
            }));
        }
        for handle in handles {
            match handle.join() {
                Ok(res) => results.push(res),
                Err(_) => results.push(Err("directory walk worker thread panicked".to_owned())),
            }
        }
    });

    for res in results {
        let mut chunk = res?;
        root_files.append(&mut chunk);
    }

    Ok(root_files)
}
