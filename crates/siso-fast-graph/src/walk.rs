//! Fast iterative POSIX path helpers and directory / git-tree file discovery.

use std::fs;
use std::path::Path;
use std::process::Command;

pub const WIRE_SKIP_DIRS: &[&str] =
    &["node_modules", ".git", ".out", "scratch", ".bedrock", ".siso-kit", ".siso", ".next", "dist", "coverage"];

pub fn posix_basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return if path.is_empty() { "" } else { "/" };
    }
    match trimmed.rsplit_once('/') {
        Some((_, base)) => base,
        None => trimmed,
    }
}

pub fn posix_dirname(path: &str) -> &str {
    if path.is_empty() {
        return ".";
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/";
    }
    match trimmed.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((dir, _)) => {
            let d = dir.trim_end_matches('/');
            if d.is_empty() { "/" } else { d }
        }
        None => ".",
    }
}

pub fn posix_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let is_abs = path.starts_with('/');
    let trailing_slash = path.ends_with('/') && path.len() > 1;
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last()
                && last != ".."
            {
                parts.pop();
                continue;
            }
            if !is_abs {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    let mut out = String::new();
    if is_abs {
        out.push('/');
    }
    for (i, part) in parts.iter().enumerate() {
        if i > 0 {
            out.push('/');
        }
        out.push_str(part);
    }
    if trailing_slash && !out.is_empty() && !out.ends_with('/') {
        out.push('/');
    }
    if out.is_empty() { if is_abs { "/".to_string() } else { ".".to_string() } } else { out }
}

pub fn posix_join(a: &str, b: &str) -> String {
    if a.is_empty() {
        return posix_normalize(b);
    }
    if b.is_empty() {
        return posix_normalize(a);
    }
    let mut combined = String::with_capacity(a.len() + 1 + b.len());
    combined.push_str(a);
    combined.push('/');
    combined.push_str(b);
    posix_normalize(&combined)
}

pub fn list_disk_files(root: &Path, skip_dirs: &[&str], threads: usize) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(root).map_err(|e| format!("read_dir {}: {e}", root.display()))?;
    let mut top_files = Vec::new();
    let mut top_dirs = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("read_dir entry {}: {e}", root.display()))?;
        let ft = entry.file_type().map_err(|e| format!("file_type {}: {e}", entry.path().display()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_dir() {
            if !skip_dirs.contains(&name.as_str()) {
                top_dirs.push(name);
            }
        } else if ft.is_file() {
            top_files.push(name);
        }
    }

    let worker_count = threads.max(1).min(top_dirs.len().max(1));
    if worker_count <= 1 || top_dirs.len() <= 1 {
        let mut out = top_files;
        for dir in top_dirs {
            walk_dir_iterative(root, &dir, skip_dirs, &mut out)?;
        }
        out.sort();
        return Ok(out);
    }

    let next_idx = std::sync::atomic::AtomicUsize::new(0);
    let results: Result<Vec<Vec<String>>, String> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let dirs_ref = &top_dirs;
            let idx_ref = &next_idx;
            handles.push(s.spawn(move || -> Result<Vec<String>, String> {
                let mut local = Vec::new();
                loop {
                    let i = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(dir) = dirs_ref.get(i) else {
                        break;
                    };
                    walk_dir_iterative(root, dir, skip_dirs, &mut local)?;
                }
                Ok(local)
            }));
        }
        let mut collected = Vec::with_capacity(worker_count);
        for h in handles {
            match h.join() {
                Ok(res) => collected.push(res?),
                Err(_) => return Err("directory walk worker panicked".to_string()),
            }
        }
        Ok(collected)
    });

    let mut out = top_files;
    for part in results? {
        out.extend(part);
    }
    out.sort();
    Ok(out)
}

fn walk_dir_iterative(root: &Path, start_rel: &str, skip_dirs: &[&str], out: &mut Vec<String>) -> Result<(), String> {
    let mut stack = vec![start_rel.to_string()];
    while let Some(rel) = stack.pop() {
        let full = root.join(&rel);
        let entries = fs::read_dir(&full).map_err(|e| format!("read_dir {}: {e}", full.display()))?;
        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("read_dir entry {}: {e}", full.display()))?;
            let ft = entry.file_type().map_err(|e| format!("file_type {}: {e}", entry.path().display()))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if ft.is_dir() {
                if !skip_dirs.contains(&name.as_str()) {
                    let mut child = String::with_capacity(rel.len() + 1 + name.len());
                    child.push_str(&rel);
                    child.push('/');
                    child.push_str(&name);
                    stack.push(child);
                }
            } else if ft.is_file() {
                let mut child = String::with_capacity(rel.len() + 1 + name.len());
                child.push_str(&rel);
                child.push('/');
                child.push_str(&name);
                out.push(child);
            }
        }
    }
    Ok(())
}

/// Lists repo files via `git ls-files -z -co --exclude-standard` filtered to existing files on disk,
/// Falls back to disk walk outside git repos.
pub fn list_git_tree_files(root: &Path, threads: usize) -> Result<Vec<String>, String> {
    let output = Command::new("git").arg("-C").arg(root).args(["ls-files", "-z", "-co", "--exclude-standard"]).output();
    if let Ok(out) = output
        && out.status.success()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let candidates: Vec<&str> = stdout.split('\0').filter(|s| !s.is_empty()).collect();
        let mut files: Vec<String> = if candidates.len() >= 1024 && threads > 1 {
            let worker_count = threads.min(8);
            let chunk_size = candidates.len().div_ceil(worker_count);
            std::thread::scope(|s| {
                let mut handles = Vec::with_capacity(worker_count);
                for chunk in candidates.chunks(chunk_size) {
                    handles.push(s.spawn(move || -> Vec<String> {
                        let mut local = Vec::with_capacity(chunk.len());
                        for &rel in chunk {
                            if root.join(rel).exists() {
                                local.push(rel.to_string());
                            }
                        }
                        local
                    }));
                }
                let mut merged = Vec::with_capacity(candidates.len());
                for h in handles {
                    if let Ok(part) = h.join() {
                        merged.extend(part);
                    }
                }
                merged
            })
        } else {
            candidates.into_iter().filter(|rel| root.join(rel).exists()).map(str::to_string).collect()
        };
        files.sort();
        files.dedup();
        return Ok(files);
    }
    list_disk_files(root, &["node_modules", ".git", ".out", ".work", "scratch"], threads)
}
