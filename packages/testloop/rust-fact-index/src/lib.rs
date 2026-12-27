//! Zero-dependency parallel lexical fact indexer matching `packages/testloop/fact-index.ts` byte-for-byte.
//!
//! Architecture:
//! - Zero-copy 128-bit double-FNV1a + SplitMix64 token hashing (`u128`): zero per-token `String` heap allocations during cold scan.
//! - Flat binary inverted-index cache (`SFIX0002`) keyed by `(rel_path, size, mtime_sec, mtime_nsec)`:
//!   - Warm hit: parallel stat + binary search directly on sorted `(u128, u32)` posting slices (zero token deserialization).
//!   - Incremental edit: re-parses ONLY modified files in parallel and updates postings cleanly.
//!   - Fail-closed soundness: if any query token exceeds the compact-token filter, falls back to direct parallel raw scan.

use std::collections::HashMap;
use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::UNIX_EPOCH;

const CACHE_MAGIC: &[u8; 8] = b"SFIX0002";
const MAX_INDEXED_SINGLE_LEN: usize = 160;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileFacts {
    pub single: Vec<u128>,
    pub pair: Vec<u128>,
    pub two_seg: Vec<u128>,
    pub one_seg: Vec<u128>,
}

#[derive(Clone, Debug, Default)]
pub struct Query {
    pub file_single: Vec<String>,
    pub file_pair: Vec<String>,
    pub two_seg: Vec<String>,
    pub one_seg: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    size: u64,
    mtime_sec: i64,
    mtime_nsec: u32,
}

/// Fast, deterministic 128-bit hash (two independent 64-bit FNV1a + SplitMix64 avalanche lanes).
#[inline]
pub fn hash_token(bytes: &[u8]) -> u128 {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for &b in bytes {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 = h2.wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ u64::from(b);
    }
    h1 ^= h1 >> 30;
    h1 = h1.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h1 ^= h1 >> 27;
    h1 = h1.wrapping_mul(0x94d0_49bb_1331_11eb);
    h1 ^= h1 >> 31;

    h2 ^= h2 >> 30;
    h2 = h2.wrapping_mul(0x94d0_49bb_1331_11eb);
    h2 ^= h2 >> 27;
    h2 = h2.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h2 ^= h2 >> 31;

    (u128::from(h1) << 64) | u128::from(h2)
}

#[inline]
fn is_compact_token(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > MAX_INDEXED_SINGLE_LEN {
        return false;
    }
    for &b in bytes {
        if matches!(
            b,
            b' ' | b'\t' | b';' | b'{' | b'}' | b'(' | b')' | b'=' | b',' | b'<' | b'>'
        ) {
            return false;
        }
    }
    true
}

#[inline]
fn is_ascii_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_quote(b: u8) -> bool {
    b == b'\'' || b == b'"' || b == b'`'
}

#[inline]
fn is_delim(b: u8) -> bool {
    b == b'/' || is_quote(b)
}

#[inline]
fn is_js_ws_char(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | '\r' | '\x0B' | '\x0C' | '\u{00A0}' | '\u{FEFF}'
    ) || c.is_whitespace()
}

#[inline]
fn skip_js_ws(s: &str, mut idx: usize) -> usize {
    let bytes = s.as_bytes();
    while idx < bytes.len() {
        let b = bytes[idx];
        if b < 0x80 {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C) {
                idx += 1;
                continue;
            }
            break;
        }
        if let Some(ch) = s[idx..].chars().next()
            && is_js_ws_char(ch)
        {
            idx += ch.len_utf8();
            continue;
        }
        break;
    }
    idx
}

/// Exact equivalent of JS:
/// `text.replace(/\b(?:from|import|require)\s*\(?\s*(['"])[^'"\n]*\1/g, '').replace(/(['"`])\s*,\s*(['"`])/g, '/')`
pub fn clean_source(text: &str) -> String {
    let stripped = strip_imported(text);
    replace_joined(&stripped)
}

fn strip_imported(text: &str) -> String {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut last_copy = 0usize;

    while i < len {
        let b = bytes[i];
        if (b == b'f' || b == b'i' || b == b'r') && (i == 0 || !is_ascii_word(bytes[i - 1])) {
            let kw_len = if bytes[i..].starts_with(b"from") {
                4
            } else if bytes[i..].starts_with(b"import") {
                6
            } else if bytes[i..].starts_with(b"require") {
                7
            } else {
                0
            };
            if kw_len > 0 {
                let mut p = skip_js_ws(text, i + kw_len);
                if p < len && bytes[p] == b'(' {
                    p = skip_js_ws(text, p + 1);
                }
                if p < len && (bytes[p] == b'\'' || bytes[p] == b'"') {
                    let q = bytes[p];
                    let mut j = p + 1;
                    let mut matched_end = None;
                    while j < len {
                        let c = bytes[j];
                        if c == q {
                            matched_end = Some(j + 1);
                            break;
                        }
                        if c == b'\'' || c == b'"' || c == b'\n' {
                            break;
                        }
                        j += 1;
                    }
                    if let Some(end) = matched_end {
                        out.push_str(&text[last_copy..i]);
                        i = end;
                        last_copy = end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    if last_copy == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last_copy..]);
    out
}

fn replace_joined(text: &str) -> String {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    let mut last_copy = 0usize;

    while i < len {
        if is_quote(bytes[i]) {
            let p1 = skip_js_ws(text, i + 1);
            if p1 < len && bytes[p1] == b',' {
                let p2 = skip_js_ws(text, p1 + 1);
                if p2 < len && is_quote(bytes[p2]) {
                    out.push_str(&text[last_copy..i]);
                    out.push('/');
                    i = p2 + 1;
                    last_copy = i;
                    continue;
                }
            }
        }
        i += 1;
    }

    if last_copy == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last_copy..]);
    out
}

#[inline]
fn has_opt_slash_quote(bytes: &[u8], pos: usize) -> bool {
    match bytes.get(pos) {
        Some(&b) if is_quote(b) => true,
        Some(&b'/') => bytes.get(pos + 1).is_some_and(|&b| is_quote(b)),
        _ => false,
    }
}

const CALL_KEYWORDS: &[&[u8]] = &[
    b"readdirSync",
    b"readFileSync",
    b"readdir",
    b"readFile",
    b"resolve",
    b"join",
    b"list",
    b"walk",
    b"URL",
];

fn extract_call_one_seg(cleaned: &str, out: &mut Vec<u128>, filter_compact: bool) {
    let bytes = cleaned.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if matches!(b, b'j' | b'r' | b'l' | b'w' | b'U')
            && (i == 0 || !is_ascii_word(bytes[i - 1]))
        {
            let mut matched_kw = 0usize;
            for &kw in CALL_KEYWORDS {
                if bytes[i..].starts_with(kw) {
                    let after = i + kw.len();
                    if after == len || !is_ascii_word(bytes[after]) {
                        matched_kw = kw.len();
                        break;
                    }
                }
            }
            if matched_kw > 0 {
                let p = skip_js_ws(cleaned, i + matched_kw);
                if p < len && bytes[p] == b'(' {
                    let args_start = p + 1;
                    let mut args_end = args_start;
                    while args_end < len && bytes[args_end] != b')' && bytes[args_end] != b'\n' {
                        args_end += 1;
                    }
                    let slice = &bytes[args_start..args_end];
                    let mut pos = 0usize;
                    while pos < slice.len() {
                        if is_delim(slice[pos]) {
                            let tok_start = pos + 1;
                            let mut tok_end = tok_start;
                            while tok_end < slice.len() && !is_delim(slice[tok_end]) {
                                tok_end += 1;
                            }
                            if tok_end > tok_start && has_opt_slash_quote(slice, tok_end) {
                                let tok = &slice[tok_start..tok_end];
                                if !filter_compact || is_compact_token(tok) {
                                    out.push(hash_token(tok));
                                }
                            }
                            pos = tok_end;
                        } else {
                            pos += 1;
                        }
                    }
                }
                i += matched_kw;
                continue;
            }
        }
        i += 1;
    }
}

fn sort_dedup(v: &mut Vec<u128>) {
    v.sort_unstable();
    v.dedup();
}

/// Extracts exact candidate token hashes from already-cleaned source text with zero `String` allocations.
pub fn extract_facts_from_cleaned_mode(cleaned: &str, filter_compact: bool) -> FileFacts {
    let mut single = Vec::new();
    let mut pair = Vec::new();
    let mut two_seg = Vec::new();
    let mut one_seg = Vec::new();
    let mut segs: Vec<(usize, usize)> = Vec::with_capacity(16);

    for line in cleaned.split(['\n', '\r']) {
        if line.is_empty() {
            continue;
        }
        let lb = line.as_bytes();
        let n = lb.len();
        segs.clear();
        let mut start = 0usize;
        for (idx, &b) in lb.iter().enumerate() {
            if is_delim(b) {
                segs.push((start, idx));
                start = idx + 1;
            }
        }
        segs.push((start, n));

        for k in 0..segs.len() {
            let (s, e) = segs[k];
            if e > s {
                let tok = &lb[s..e];
                if !filter_compact || is_compact_token(tok) {
                    single.push(hash_token(tok));
                }
            }
            if k + 1 < segs.len() && e < n && lb[e] == b'/' {
                let (s2, e2) = segs[k + 1];
                if e > s && e2 > s2 {
                    let pbytes = &lb[s..e2];
                    if !filter_compact || is_compact_token(pbytes) {
                        let h = hash_token(pbytes);
                        pair.push(h);
                        if has_opt_slash_quote(lb, e2) {
                            two_seg.push(h);
                        }
                    }
                }
            }
        }
    }

    extract_call_one_seg(cleaned, &mut one_seg, filter_compact);
    sort_dedup(&mut single);
    sort_dedup(&mut pair);
    sort_dedup(&mut two_seg);
    sort_dedup(&mut one_seg);

    FileFacts {
        single,
        pair,
        two_seg,
        one_seg,
    }
}

pub fn extract_facts(raw_source: &str) -> FileFacts {
    let cleaned = clean_source(raw_source);
    extract_facts_from_cleaned_mode(&cleaned, true)
}

#[derive(Clone, Debug)]
struct HashedQuery {
    file_single: Vec<u128>,
    file_pair: Vec<u128>,
    two_seg: Vec<u128>,
    one_seg: Vec<u128>,
    all_compact: bool,
}

impl HashedQuery {
    fn from_query(q: &Query) -> Self {
        let mut all_compact = true;
        let conv = |list: &[String], ok: &mut bool| -> Vec<u128> {
            let mut out = Vec::with_capacity(list.len());
            for s in list {
                if !is_compact_token(s.as_bytes()) {
                    *ok = false;
                }
                out.push(hash_token(s.as_bytes()));
            }
            sort_dedup(&mut out);
            out
        };
        let file_single = conv(&q.file_single, &mut all_compact);
        let file_pair = conv(&q.file_pair, &mut all_compact);
        let two_seg = conv(&q.two_seg, &mut all_compact);
        let one_seg = conv(&q.one_seg, &mut all_compact);
        Self {
            file_single,
            file_pair,
            two_seg,
            one_seg,
            all_compact,
        }
    }

    fn is_empty(&self) -> bool {
        self.file_single.is_empty()
            && self.file_pair.is_empty()
            && self.two_seg.is_empty()
            && self.one_seg.is_empty()
    }
}

fn any_in_sorted(haystack: &[u128], needles: &[u128]) -> bool {
    if haystack.is_empty() || needles.is_empty() {
        return false;
    }
    for &n in needles {
        if haystack.binary_search(&n).is_ok() {
            return true;
        }
    }
    false
}

fn matches_hashed(facts: &FileFacts, q: &HashedQuery) -> bool {
    any_in_sorted(&facts.single, &q.file_single)
        || any_in_sorted(&facts.pair, &q.file_pair)
        || any_in_sorted(&facts.two_seg, &q.two_seg)
        || any_in_sorted(&facts.one_seg, &q.one_seg)
}

pub fn matches_query(facts: &FileFacts, query: &Query) -> bool {
    let hq = HashedQuery::from_query(query);
    matches_hashed(facts, &hq)
}

fn stat_file(path: &Path) -> io::Result<FileStamp> {
    let meta = fs::metadata(path)?;
    let modified = meta.modified()?;
    let (mtime_sec, mtime_nsec) = match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as i64, d.subsec_nanos()),
        Err(err) => {
            let d = err.duration();
            (-(d.as_secs() as i64), d.subsec_nanos())
        }
    };
    Ok(FileStamp {
        size: meta.len(),
        mtime_sec,
        mtime_nsec,
    })
}

/// Flat binary cache layout (`SFIX0002`):
/// - `[0..8]` magic `"SFIX0002"`
/// - `u32 file_count`
/// - `u32 posting_counts[4]` (`single`, `pair`, `two_seg`, `one_seg`)
/// - For each file `i` in `0..file_count`:
///   - `u32 path_len`, `[u8; path_len]`
///   - `u64 size`, `i64 mtime_sec`, `u32 mtime_nsec`
/// - For each of the 4 tables `t` in `0..4`:
///   - `posting_counts[t]` entries sorted by `(hash_u128, file_id_u32)`, each 20 bytes little-endian (`u128` + `u32`).
struct LoadedIndex<'a> {
    files: Vec<(&'a str, FileStamp)>,
    tables: [&'a [u8]; 4],
}

fn read_u32_slice(buf: &[u8], off: &mut usize) -> Option<u32> {
    let bytes: [u8; 4] = buf.get(*off..*off + 4)?.try_into().ok()?;
    *off += 4;
    Some(u32::from_le_bytes(bytes))
}

fn read_u64_slice(buf: &[u8], off: &mut usize) -> Option<u64> {
    let bytes: [u8; 8] = buf.get(*off..*off + 8)?.try_into().ok()?;
    *off += 8;
    Some(u64::from_le_bytes(bytes))
}

fn read_i64_slice(buf: &[u8], off: &mut usize) -> Option<i64> {
    let bytes: [u8; 8] = buf.get(*off..*off + 8)?.try_into().ok()?;
    *off += 8;
    Some(i64::from_le_bytes(bytes))
}

fn parse_index(buf: &[u8]) -> Option<LoadedIndex<'_>> {
    if buf.get(0..8)? != CACHE_MAGIC {
        return None;
    }
    let mut off = 8usize;
    let file_count = read_u32_slice(buf, &mut off)? as usize;
    let mut counts = [0usize; 4];
    for c in &mut counts {
        *c = read_u32_slice(buf, &mut off)? as usize;
    }
    let mut files = Vec::with_capacity(file_count);
    for _ in 0..file_count {
        let plen = read_u32_slice(buf, &mut off)? as usize;
        let path_bytes = buf.get(off..off + plen)?;
        off += plen;
        let rel = std::str::from_utf8(path_bytes).ok()?;
        let size = read_u64_slice(buf, &mut off)?;
        let mtime_sec = read_i64_slice(buf, &mut off)?;
        let mtime_nsec = read_u32_slice(buf, &mut off)?;
        files.push((
            rel,
            FileStamp {
                size,
                mtime_sec,
                mtime_nsec,
            },
        ));
    }
    let mut tables = [&[][..]; 4];
    for t in 0..4 {
        let byte_len = counts[t].checked_mul(20)?;
        tables[t] = buf.get(off..off + byte_len)?;
        off += byte_len;
    }
    if off != buf.len() {
        return None;
    }
    Some(LoadedIndex { files, tables })
}

#[inline]
fn posting_at(table: &[u8], idx: usize) -> (u128, u32) {
    let base = idx * 20;
    let mut h_bytes = [0u8; 16];
    h_bytes.copy_from_slice(&table[base..base + 16]);
    let mut f_bytes = [0u8; 4];
    f_bytes.copy_from_slice(&table[base + 16..base + 20]);
    (u128::from_le_bytes(h_bytes), u32::from_le_bytes(f_bytes))
}

/// Binary searches a flat sorted 20-byte `(u128, u32)` posting slice with zero allocations.
fn lookup_postings(table: &[u8], needles: &[u128], matched_old_ids: &mut [bool]) {
    let count = table.len() / 20;
    if count == 0 || needles.is_empty() {
        return;
    }
    for &needle in needles {
        let mut lo = 0usize;
        let mut hi = count;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let (h, _) = posting_at(table, mid);
            if h < needle {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let mut cur = lo;
        while cur < count {
            let (h, fid) = posting_at(table, cur);
            if h != needle {
                break;
            }
            if let Some(slot) = matched_old_ids.get_mut(fid as usize) {
                *slot = true;
            }
            cur += 1;
        }
    }
}

fn save_flat_index(
    path: &Path,
    files: &[(String, FileStamp)],
    tables: &[Vec<(u128, u32)>; 4],
) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp.{}", path.display(), std::process::id()));
    {
        let file = fs::File::create(&tmp)?;
        let mut w = BufWriter::with_capacity(256 * 1024, file);
        w.write_all(CACHE_MAGIC)?;
        w.write_all(&(files.len() as u32).to_le_bytes())?;
        for t in tables {
            w.write_all(&(t.len() as u32).to_le_bytes())?;
        }
        for (rel, stamp) in files {
            let b = rel.as_bytes();
            w.write_all(&(b.len() as u32).to_le_bytes())?;
            w.write_all(b)?;
            w.write_all(&stamp.size.to_le_bytes())?;
            w.write_all(&stamp.mtime_sec.to_le_bytes())?;
            w.write_all(&stamp.mtime_nsec.to_le_bytes())?;
        }
        for t in tables {
            for &(h, fid) in t {
                w.write_all(&h.to_le_bytes())?;
                w.write_all(&fid.to_le_bytes())?;
            }
        }
        w.flush()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

/// Runs a query across `files` under `root`, using `cache_path` (if provided) and parallel worker threads.
/// Returns matching relative paths in the exact input order of `files`.
pub fn query_repo(
    root: &Path,
    cache_path: Option<&Path>,
    files: &[String],
    query: &Query,
) -> io::Result<Vec<String>> {
    let hq = HashedQuery::from_query(query);
    if files.is_empty() || hq.is_empty() {
        return Ok(Vec::new());
    }

    let workers = thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(2)
        .min(files.len().max(1));

    // If any query token is non-compact (rare: contains spaces/code syntax), bypass cache for 100% soundness.
    if !hq.all_compact {
        let next_idx = AtomicUsize::new(0);
        let hits: Vec<bool> = thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                let next_ref = &next_idx;
                let hq_ref = &hq;
                handles.push(s.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= files.len() {
                            break;
                        }
                        if let Ok(raw) = fs::read_to_string(root.join(&files[idx])) {
                            let cleaned = clean_source(&raw);
                            let facts = extract_facts_from_cleaned_mode(&cleaned, false);
                            if matches_hashed(&facts, hq_ref) {
                                local.push(idx);
                            }
                        }
                    }
                    local
                }));
            }
            let mut mask = vec![false; files.len()];
            for h in handles {
                if let Ok(local) = h.join() {
                    for idx in local {
                        mask[idx] = true;
                    }
                }
            }
            mask
        });
        return Ok(files
            .iter()
            .enumerate()
            .filter_map(|(i, f)| if hits[i] { Some(f.clone()) } else { None })
            .collect());
    }

    let raw_cache = cache_path.and_then(|p| fs::read(p).ok());
    let loaded = raw_cache.as_deref().and_then(parse_index);

    let mut old_by_path: HashMap<&str, (u32, FileStamp)> = HashMap::new();
    if let Some(ref idx) = loaded {
        old_by_path.reserve(idx.files.len());
        for (i, &(rel, stamp)) in idx.files.iter().enumerate() {
            old_by_path.insert(rel, (i as u32, stamp));
        }
    }

type ScannedFile = (FileStamp, Option<u32>, Option<FileFacts>);

    // Parallel stat + parse ONLY missing/modified files.
    let next_idx = AtomicUsize::new(0);
    let old_map_ref = &old_by_path;
    let per_file: Vec<Option<ScannedFile>> = thread::scope(|s| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let next_ref = &next_idx;
            handles.push(s.spawn(move || {
                let mut local = Vec::new();
                loop {
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= files.len() {
                        break;
                    }
                    let rel = &files[idx];
                    let full = root.join(rel);
                    let Ok(stamp) = stat_file(&full) else {
                        continue;
                    };
                    if let Some(&(old_id, old_stamp)) = old_map_ref.get(rel.as_str())
                        && old_stamp == stamp
                    {
                        local.push((idx, stamp, Some(old_id), None));
                        continue;
                    }
                    let Ok(raw) = fs::read_to_string(&full) else {
                        continue;
                    };
                    let facts = extract_facts(&raw);
                    local.push((idx, stamp, None, Some(facts)));
                }
                local
            }));
        }
        let mut out = vec![None; files.len()];
        for h in handles {
            if let Ok(local) = h.join() {
                for (idx, stamp, old_id, facts) in local {
                    out[idx] = Some((stamp, old_id, facts));
                }
            }
        }
        out
    });

    // Query existing inverted index in O(Q log M) with zero token deserialization.
    let mut matched_old = vec![false; loaded.as_ref().map_or(0, |l| l.files.len())];
    if let Some(ref idx) = loaded {
        lookup_postings(idx.tables[0], &hq.file_single, &mut matched_old);
        lookup_postings(idx.tables[1], &hq.file_pair, &mut matched_old);
        lookup_postings(idx.tables[2], &hq.two_seg, &mut matched_old);
        lookup_postings(idx.tables[3], &hq.one_seg, &mut matched_old);
    }

    let mut matched = Vec::new();
    let mut dirty = false;
    let mut reused_count = 0usize;

    for (idx, slot) in per_file.iter().enumerate() {
        let Some((_, old_id, facts)) = slot else {
            dirty = true;
            continue;
        };
        if let Some(oid) = old_id {
            reused_count += 1;
            if matched_old.get(*oid as usize).copied().unwrap_or(false) {
                matched.push(files[idx].clone());
            }
        } else if let Some(f) = facts {
            dirty = true;
            if matches_hashed(f, &hq) {
                matched.push(files[idx].clone());
            }
        }
    }

    if let Some(ref idx) = loaded
        && reused_count != idx.files.len()
    {
        dirty = true;
    }

    // Rewrite flat inverted index ONLY when dirty (cold build or changed/deleted files).
    if dirty && let Some(cpath) = cache_path {
        let mut new_files: Vec<(String, FileStamp)> = Vec::with_capacity(files.len());
        let mut old_to_new: Vec<Option<u32>> =
            vec![None; loaded.as_ref().map_or(0, |l| l.files.len())];
        let mut new_tables: [Vec<(u128, u32)>; 4] =
            [Vec::new(), Vec::new(), Vec::new(), Vec::new()];

        for (idx, slot) in per_file.into_iter().enumerate() {
            let Some((stamp, old_id, facts)) = slot else {
                continue;
            };
            let new_id = new_files.len() as u32;
            new_files.push((files[idx].clone(), stamp));
            if let Some(oid) = old_id {
                old_to_new[oid as usize] = Some(new_id);
            } else if let Some(f) = facts {
                for h in f.single {
                    new_tables[0].push((h, new_id));
                }
                for h in f.pair {
                    new_tables[1].push((h, new_id));
                }
                for h in f.two_seg {
                    new_tables[2].push((h, new_id));
                }
                for h in f.one_seg {
                    new_tables[3].push((h, new_id));
                }
            }
        }

        if let Some(ref idx) = loaded {
            for (new_table, old_table) in new_tables.iter_mut().zip(idx.tables.iter()) {
                let count = old_table.len() / 20;
                new_table.reserve(count);
                for k in 0..count {
                    let (h, old_id) = posting_at(old_table, k);
                    if let Some(Some(nid)) = old_to_new.get(old_id as usize) {
                        new_table.push((h, *nid));
                    }
                }
            }
        }

        for t in &mut new_tables {
            t.sort_unstable();
            t.dedup();
        }
        let _ = save_flat_index(cpath, &new_files, &new_tables);
    }

    Ok(matched)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_imports_and_joins_literals_exactly() {
        let src = "import { x } from 'packages/db/index.ts';\nconst p = readFileSync(join(root, 'packages', 'db', 'index.ts'));\n";
        let cleaned = clean_source(src);
        assert!(!cleaned.contains("from 'packages/db/index.ts'"));
        assert!(cleaned.contains("'packages/db/index.ts'"));
        let facts = extract_facts(src);
        assert!(facts.pair.binary_search(&hash_token(b"db/index.ts")).is_ok());
    }

    #[test]
    fn scopes_bare_folder_names_to_path_and_fs_calls() {
        let unrelated = "const adapter = 'ledger'; const o = { adapter };";
        let real_dir = "readdirSync(join(root, 'ledger'));";
        let real_two = "const d = 'adapters/ledger';";

        let f_unrel = extract_facts(unrelated);
        let f_dir = extract_facts(real_dir);
        let f_two = extract_facts(real_two);

        let q = Query {
            file_single: vec!["settings.ts".to_owned()],
            file_pair: Vec::new(),
            two_seg: vec!["adapters/ledger".to_owned()],
            one_seg: vec!["ledger".to_owned()],
        };

        assert!(!matches_query(&f_unrel, &q));
        assert!(matches_query(&f_dir, &q));
        assert!(matches_query(&f_two, &q));
    }

    #[test]
    fn nested_paren_before_arg_matches_js_not_paren_regex() {
        let src = "join(dirname(x), 'ledger')";
        let facts = extract_facts(src);
        assert!(facts.one_seg.binary_search(&hash_token(b"ledger")).is_err());
    }

    #[test]
    fn trailing_slash_and_backticks_match() {
        let src = "const u = new URL(`adapters/ledger/`);\n";
        let facts = extract_facts(src);
        assert!(facts.two_seg.binary_search(&hash_token(b"adapters/ledger")).is_ok());
        assert!(facts.one_seg.binary_search(&hash_token(b"ledger")).is_ok());
    }

    #[test]
    fn non_compact_query_falls_back_to_raw_scan() {
        let dir = std::env::temp_dir().join(format!("siso-fact-idx-nc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert!(fs::create_dir_all(&dir).is_ok());
        let rel = "reader.ts".to_owned();
        assert!(fs::write(dir.join(&rel), "const f = 'space name.ts';\n").is_ok());
        let cache = dir.join("cache.bin");
        let q = Query {
            file_single: vec!["space name.ts".to_owned()],
            ..Query::default()
        };
        let hits = query_repo(&dir, Some(&cache), std::slice::from_ref(&rel), &q);
        let _ = fs::remove_dir_all(&dir);
        assert!(hits.is_ok());
        if let Ok(list) = hits {
            assert_eq!(list, vec![rel]);
        }
    }

    #[test]
    fn cache_invalidates_when_file_changes_on_disk() {
        let dir = std::env::temp_dir().join(format!("siso-fact-idx-inv-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert!(fs::create_dir_all(&dir).is_ok());
        let rel = "probe.ts".to_owned();
        assert!(fs::write(dir.join(&rel), "const x = 1;\n").is_ok());
        let cache = dir.join("cache.bin");
        let q = Query {
            file_single: vec!["widget.ts".to_owned()],
            ..Query::default()
        };
        let first = query_repo(&dir, Some(&cache), std::slice::from_ref(&rel), &q);
        assert!(first.is_ok());
        if let Ok(list) = first {
            assert!(list.is_empty());
        }
        assert!(
            fs::write(dir.join(&rel), "const refPath = 'widget.ts'; // mutated\n").is_ok()
        );
        let second = query_repo(&dir, Some(&cache), std::slice::from_ref(&rel), &q);
        let _ = fs::remove_dir_all(&dir);
        assert!(second.is_ok());
        if let Ok(list) = second {
            assert_eq!(list, vec![rel]);
        }
    }
}
