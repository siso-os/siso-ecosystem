//! Zero-dependency parallel Rust import lexer, module resolver, wire-graph, and impact-graph builder.

#![forbid(unsafe_code)]

pub mod config;
pub mod impact_graph;
pub mod json;
pub mod lexer;
pub mod resolve;
pub mod walk;
pub mod wire_graph;

use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read as _;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::json::{push_json_str, push_str_array};
use crate::lexer::{RefKind, ScanResult, scan_imports_opts};
use crate::walk::{WIRE_SKIP_DIRS, list_disk_files};
use crate::wire_graph::is_source;

const CHUNK_SIZE: usize = 64;

pub fn default_threads() -> usize {
    std::thread::available_parallelism().map_or(1, usize::from)
}

/// Scans all TS/JS source files in `repo_root` and emits deterministic sorted JSON:
/// `{ "file": { "static": [...], "type": [...], "reexport": [...], "reexportType": [...], "dynamic": [...], "url": [...], "require": [...], "opaqueDynamic": [...] } }`.
pub fn scan_imports_repo(repo_root: &Path, threads: usize) -> Result<BTreeMap<String, ScanResult>, String> {
    let all_files = list_disk_files(repo_root, WIRE_SKIP_DIRS, threads)?;
    let source_files: Vec<String> = all_files.into_iter().filter(|p| is_source(p)).collect();
    let n = source_files.len();
    if n == 0 {
        return Ok(BTreeMap::new());
    }
    let total_chunks = n.div_ceil(CHUNK_SIZE);
    let worker_count = threads.max(1).min(total_chunks.max(1));
    let next_chunk = AtomicUsize::new(0);

    let files_ref = &source_files;
    let per_worker: Result<Vec<Vec<(usize, ScanResult)>>, String> = std::thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let idx_ref = &next_chunk;
            handles.push(s.spawn(move || -> Result<Vec<(usize, ScanResult)>, String> {
                let mut local = Vec::new();
                let mut buf = Vec::with_capacity(16 * 1024);
                loop {
                    let chunk_id = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if chunk_id >= total_chunks {
                        break;
                    }
                    let start = chunk_id * CHUNK_SIZE;
                    let end = (start + CHUNK_SIZE).min(n);
                    for idx in start..end {
                        let Some(rel) = files_ref.get(idx) else {
                            break;
                        };
                        buf.clear();
                        let mut f = File::open(repo_root.join(rel)).map_err(|e| format!("open {rel}: {e}"))?;
                        f.read_to_end(&mut buf).map_err(|e| format!("read {rel}: {e}"))?;
                        let scan = match std::str::from_utf8(&buf) {
                            Ok(text) => scan_imports_opts(text, true),
                            Err(_) => {
                                let lossy = String::from_utf8_lossy(&buf);
                                scan_imports_opts(lossy.as_ref(), true)
                            }
                        };
                        local.push((idx, scan));
                    }
                }
                Ok(local)
            }));
        }
        let mut collected = Vec::with_capacity(worker_count);
        for h in handles {
            match h.join() {
                Ok(res) => collected.push(res?),
                Err(_) => return Err("scan-imports worker panicked".to_string()),
            }
        }
        Ok(collected)
    });

    let mut ordered: Vec<ScanResult> = vec![ScanResult::default(); n];
    for batch in per_worker? {
        for (idx, scan) in batch {
            if let Some(slot) = ordered.get_mut(idx) {
                *slot = scan;
            }
        }
    }
    let mut out = BTreeMap::new();
    for (file, scan) in source_files.into_iter().zip(ordered) {
        out.insert(file, scan);
    }
    Ok(out)
}

pub fn format_scan_imports_json(map: &BTreeMap<String, ScanResult>) -> String {
    let mut out = String::with_capacity(4096);
    out.push('{');
    for (idx, (file, scan)) in map.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        push_json_str(&mut out, file);
        out.push(':');
        let mut stat = Vec::new();
        let mut ty = Vec::new();
        let mut reexp = Vec::new();
        let mut reexp_ty = Vec::new();
        let mut dyn_imp = Vec::new();
        let mut url = Vec::new();
        for r in &scan.refs {
            match r.kind {
                RefKind::Static => stat.push(r.spec.clone()),
                RefKind::Type => ty.push(r.spec.clone()),
                RefKind::Reexport => reexp.push(r.spec.clone()),
                RefKind::ReexportType => reexp_ty.push(r.spec.clone()),
                RefKind::Dynamic => dyn_imp.push(r.spec.clone()),
                RefKind::Url => url.push(r.spec.clone()),
            }
        }
        let reqs: Vec<String> = scan.requires.iter().map(|r| r.spec.clone()).collect();
        out.push_str("{\"static\":");
        push_str_array(&mut out, &stat);
        out.push_str(",\"type\":");
        push_str_array(&mut out, &ty);
        out.push_str(",\"reexport\":");
        push_str_array(&mut out, &reexp);
        out.push_str(",\"reexportType\":");
        push_str_array(&mut out, &reexp_ty);
        out.push_str(",\"dynamic\":");
        push_str_array(&mut out, &dyn_imp);
        out.push_str(",\"url\":");
        push_str_array(&mut out, &url);
        out.push_str(",\"require\":");
        push_str_array(&mut out, &reqs);
        out.push_str(",\"opaqueDynamic\":[");
        for (i, line) in scan.opaque_dynamic.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&line.to_string());
        }
        out.push_str("]}");
    }
    out.push_str("}\n");
    out
}
