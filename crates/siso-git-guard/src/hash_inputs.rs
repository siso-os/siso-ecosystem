use crate::{
    Result, git_batch, invalid, safe_path,
    sha256::{self, Digest},
};
use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    fs::{self, File, Metadata},
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

const RACY_NS: i128 = 2_000_000_000;
const MAGIC: &[u8] = b"siso-stat-v1\n";
type Stamp = [u64; 7];
type Cache = HashMap<Stamp, Digest>;

fn stamp(m: &Metadata) -> Stamp {
    [
        m.dev(),
        m.ino(),
        m.size(),
        m.mtime() as u64,
        m.mtime_nsec() as u64,
        m.ctime() as u64,
        m.ctime_nsec() as u64,
    ]
}

fn settled(s: &Stamp, now: i128) -> bool {
    [3, 5]
        .into_iter()
        .all(|i| now - ((s[i] as i64 as i128) * 1_000_000_000 + s[i + 1] as i128) > RACY_NS)
}

// Fixed-width records plus checksum. A damaged cache cannot supply a digest.
fn decode(bytes: &[u8]) -> Option<Cache> {
    let body = bytes.strip_prefix(MAGIC)?;
    let (checksum, records) = body.split_at_checked(32)?;
    if !records.len().is_multiple_of(88) || sha256::hash(records).ok()? != checksum {
        return None;
    }
    let mut cache = Cache::with_capacity(records.len() / 88);
    for record in records.as_chunks::<88>().0 {
        let mut key = [0; 7];
        for (field, chunk) in key.iter_mut().zip(record.as_chunks::<8>().0) {
            *field = u64::from_le_bytes(*chunk);
        }
        cache.insert(key, record[56..].try_into().ok()?);
    }
    Some(cache)
}

fn save(path: &Path, cache: &Cache) -> Result<()> {
    let mut bytes = Vec::with_capacity(cache.len() * 88);
    for (stamp, digest) in cache {
        for field in stamp {
            bytes.extend(field.to_le_bytes());
        }
        bytes.extend(digest);
    }
    let temp = path.with_file_name(format!(".siso-stat-{}.tmp", std::process::id()));
    let mut out = File::create_new(&temp)?;
    let write = (|| -> io::Result<()> {
        out.write_all(MAGIC)?;
        out.write_all(&sha256::hash(bytes.as_slice())?)?;
        out.write_all(&bytes)?;
        fs::rename(&temp, path)
    })();
    if write.is_err() {
        let _ = fs::remove_file(temp);
    }
    Ok(write?)
}

fn open_cache(path: &Path) -> Result<(PathBuf, Cache)> {
    let absolute = std::path::absolute(path)?;
    let parent = absolute
        .parent()
        .ok_or("missing cache directory")?
        .canonicalize()?;
    let file = parent.join(path.file_name().ok_or("missing cache name")?);
    if file
        .components()
        .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return invalid("cache inside .git");
    }
    let cache = match file.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Cache::new(),
        Err(e) => return Err(e.into()),
        Ok(meta) if meta.is_file() => {
            let bytes = fs::read(&file)?;
            if !bytes.is_empty() && !bytes.starts_with(MAGIC) {
                return invalid("refusing to overwrite unrelated file");
            }
            decode(&bytes).unwrap_or_default()
        }
        _ => return invalid("expected regular cache file"),
    };
    Ok((file, cache))
}

// Explicit selections can include directories, overlaps, and empty subtrees.
fn walk(
    root: &Path,
    name: &str,
    paths: &mut HashSet<String>,
    dirs: &mut HashSet<String>,
    stack: &mut HashSet<PathBuf>,
) -> Result<()> {
    let real = safe_path::resolve(root, name)?;
    if !real.is_dir() {
        paths.insert(name.to_owned());
        return Ok(());
    }
    if !stack.insert(real.clone()) {
        return invalid("directory symlink cycle");
    }
    if dirs.insert(name.to_owned()) {
        for child in fs::read_dir(&real)? {
            let name = format!(
                "{name}/{}",
                child?
                    .file_name()
                    .into_string()
                    .map_err(|_| "non-UTF-8 filename")?
            );
            walk(root, &name, paths, dirs, stack)?;
        }
    }
    stack.remove(&real);
    Ok(())
}

struct Entry<'a> {
    path: &'a str,
    stamp: Stamp,
    digest: Digest,
    hit: bool,
    racy: bool,
}

struct Inputs<'a> {
    root: &'a Path,
    cache: &'a Cache,
    now: i128,
    git_fast: bool,
}

impl Inputs<'_> {
    fn read<'a>(
        &self,
        path: &'a str,
        parents: &mut HashMap<PathBuf, PathBuf>,
    ) -> Result<Entry<'a>> {
        // Git lists siblings together. Resolve the parent once per worker in fast mode.
        let (real, meta) = if self.git_fast {
            safe_path::check(path)?;
            let rel = Path::new(path);
            let dir = rel.parent().ok_or("missing parent")?;
            let parent = if dir.as_os_str().is_empty() {
                self.root
            } else if let Some(real) = parents.get(dir) {
                real.as_path()
            } else {
                parents
                    .entry(dir.to_owned())
                    .or_insert(safe_path::resolve(self.root, safe_path::text(dir)?)?)
            };
            let file = parent.join(rel.file_name().ok_or("missing filename")?);
            let meta = file.symlink_metadata()?;
            if meta.is_symlink() {
                let target = safe_path::resolve(self.root, path)?;
                let meta = target.metadata()?;
                (target, meta)
            } else {
                (file, meta)
            }
        } else {
            let real = safe_path::resolve(self.root, path)?;
            let meta = real.metadata()?;
            (real, meta)
        };
        if !meta.is_file() {
            return invalid("expected regular file");
        }
        let key = stamp(&meta);
        let racy = !settled(&key, self.now);
        let cached = self.cache.get(&key).filter(|_| !racy);
        let digest = if let Some(hit) = cached {
            *hit
        } else {
            let mut file = File::open(&real)?;
            // A parent can be replaced between canonicalization and open. Verify
            // the actual descriptor before reading any bytes on Linux.
            #[cfg(target_os = "linux")]
            {
                use std::os::fd::AsRawFd;
                if fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))? != real {
                    return invalid("resolved input changed before read");
                }
            }
            if stamp(&file.metadata()?) != key {
                return invalid("input changed before read");
            }
            let digest = sha256::hash(&mut file)?;
            if stamp(&file.metadata()?) != key || stamp(&real.metadata()?) != key {
                return invalid("input changed during read");
            }
            digest
        };
        Ok(Entry {
            path,
            stamp: key,
            digest,
            hit: cached.is_some(),
            racy,
        })
    }

    fn parallel<'a>(&self, paths: &'a [String]) -> Result<Vec<Entry<'a>>> {
        let workers = thread::available_parallelism()?.get().min(paths.len());
        let next = AtomicUsize::new(0);
        thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|_| {
                    scope.spawn(|| -> Result<Vec<_>> {
                        let mut parents = HashMap::new();
                        let mut entries = vec![];
                        while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
                            entries.push(self.read(path, &mut parents)?);
                        }
                        Ok(entries)
                    })
                })
                .collect();
            let mut entries = Vec::with_capacity(paths.len());
            for handle in handles {
                entries.extend(handle.join().map_err(|_| "worker failed")??);
            }
            Ok(entries)
        })
    }
}

fn quote(out: &mut String, name: &str) {
    out.push('"');
    for c in name.chars() {
        match c {
            '"' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            c if c < ' ' => write!(out, "\\u{:04x}", c as u32).unwrap(),
            c => out.push(c),
        }
    }
    out.push('"');
}

#[derive(Default)]
struct Tree<'a> {
    leaf: Option<Digest>,
    children: HashMap<&'a str, Tree<'a>>,
}

impl<'a> Tree<'a> {
    fn at(&mut self, path: &'a str) -> &mut Self {
        let mut node = self;
        for part in path.split('/') {
            node = node.children.entry(part).or_default();
        }
        node
    }

    // Same recursive SHA-256(JSON.stringify([[name,hex], ...])) as gates/v2/cache.ts.
    fn digest(self) -> Result<Digest> {
        if let Some(hash) = self.leaf {
            if !self.children.is_empty() {
                return invalid("file/directory collision");
            }
            return Ok(hash);
        }
        let mut pairs: Vec<_> = self.children.into_iter().collect();
        pairs.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        let mut json = String::from("[");
        for (i, (name, child)) in pairs.into_iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            json.push('[');
            quote(&mut json, name);
            json.push_str(",\"");
            json.push_str(&sha256::hex(&child.digest()?));
            json.push_str("\"]");
        }
        json.push(']');
        Ok(sha256::hash(json.as_bytes())?)
    }
}

pub fn run(root: &Path, mut args: &[String]) -> Result<()> {
    let start = Instant::now();
    let mut selections = vec![];
    let mut cache_path = None;
    let mut git_fast = false;
    while let Some((arg, rest)) = args.split_first() {
        args = rest;
        match arg.as_str() {
            "--git-fast" => git_fast = true,
            "--paths" | "--cache" => {
                let (value, tail) = rest.split_first().ok_or("missing flag value")?;
                args = tail;
                if arg == "--cache" {
                    cache_path = Some(Path::new(value));
                } else {
                    selections.extend(value.split(',').map(str::to_owned));
                }
            }
            "--paths0" | "--paths-stdin" => {
                let mut names = String::new();
                io::stdin().read_to_string(&mut names)?;
                selections.extend(
                    names
                        .split(if arg == "--paths0" { '\0' } else { '\n' })
                        .map(str::to_owned),
                );
            }
            _ => return invalid("unknown hash-inputs option"),
        }
    }
    let (file, cache) = match cache_path {
        Some(path) => {
            let (file, cache) = open_cache(path)?;
            (Some(file), cache)
        }
        None => (None, Cache::new()),
    };
    let mut dirs = HashSet::new();
    let mut paths = if selections.is_empty() {
        git_batch::inputs(root)?
    } else {
        let mut paths = HashSet::new();
        for name in selections {
            walk(root, &name, &mut paths, &mut dirs, &mut HashSet::new())?;
        }
        paths.into_iter().collect()
    };
    paths.sort_unstable();
    paths.dedup();
    if let Some(cache_file) = &file {
        paths.retain(|p| root.join(p) != *cache_file);
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos() as i128;
    let entries = Inputs {
        root,
        cache: &cache,
        now,
        git_fast,
    }
    .parallel(&paths)?;
    let mut tree = Tree::default();
    for d in &dirs {
        tree.at(d);
    }
    let mut total = 0;
    let mut hits = 0;
    let mut racy = 0;
    let mut fresh = Cache::new();
    for e in entries {
        tree.at(e.path).leaf = Some(e.digest);
        total += e.stamp[2];
        hits += usize::from(e.hit);
        if e.racy {
            racy += 1;
        } else if file.is_some() {
            fresh.insert(e.stamp, e.digest);
        }
    }
    let digest = sha256::hex(&tree.digest()?);
    if let Some(file) = file
        && (cache != fresh || !file.exists())
    {
        save(&file, &fresh)?;
    }
    println!(
        r#"{{"digest":"{digest}","file_count":{},"total_bytes":{total},"cache_hits":{hits},"cache_misses":{},"racy_rehashes":{racy},"elapsed_ms":{}}}"#,
        paths.len(),
        paths.len() - hits,
        start.elapsed().as_millis()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Temp;

    #[test]
    fn strict_two_second_boundary_and_clock_rollback() {
        let key = [0, 0, 0, 10, 123, 9, 999];
        let boundary = 12_000_000_123;
        assert!(!settled(&key, boundary));
        assert!(settled(&key, boundary + 1));
        assert!(!settled(&key, 0));
        let mut changed = key;
        changed[5] = 12;
        assert!(!settled(&changed, boundary + 1));
    }

    #[test]
    fn matching_stat_with_stale_bytes_cannot_hit_inside_window() {
        let temp = Temp::new();
        let path = temp.0.join("input");
        fs::write(&path, b"new").unwrap();
        let key = stamp(&path.metadata().unwrap());
        let stale = sha256::hash(&b"old"[..]).unwrap();
        let cache = Cache::from([(key, stale)]);
        let now = key[5] as i128 * 1_000_000_000 + key[6] as i128;
        for git_fast in [false, true] {
            let inputs = Inputs {
                root: &temp.0,
                cache: &cache,
                now,
                git_fast,
            };
            let entry = inputs.read("input", &mut HashMap::new()).unwrap();
            assert!(entry.racy && !entry.hit);
            assert_eq!(entry.digest, sha256::hash(&b"new"[..]).unwrap());
        }
    }

    #[test]
    fn settled_cache_round_trip_and_corruption() {
        let temp = Temp::new();
        let path = temp.0.join("input");
        fs::write(&path, b"body").unwrap();
        let key = stamp(&path.metadata().unwrap());
        let cache = Cache::from([(key, sha256::hash(&b"body"[..]).unwrap())]);
        let file = temp.0.join("cache");
        save(&file, &cache).unwrap();
        let (_, loaded) = open_cache(&file).unwrap();
        assert_eq!(loaded, cache);
        let inputs = Inputs {
            root: &temp.0,
            cache: &loaded,
            now: i128::MAX / 2,
            git_fast: true,
        };
        assert!(inputs.read("input", &mut HashMap::new()).unwrap().hit);
        let mut data = fs::read(&file).unwrap();
        *data.last_mut().unwrap() ^= 1;
        assert!(decode(&data).is_none());
        assert!(decode(&data[..data.len() - 1]).is_none());
        assert!(open_cache(&path).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fast_mode_rejects_replaced_parent_before_read() {
        let temp = Temp::new();
        let dir = temp.0.join("dir");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("a"), b"before").unwrap();
        let outside = Temp::new();
        fs::write(outside.0.join("b"), b"outside").unwrap();
        let cache = Cache::new();
        let inputs = Inputs {
            root: &temp.0,
            cache: &cache,
            now: 0,
            git_fast: true,
        };
        let mut parents = HashMap::new();
        inputs.read("dir/a", &mut parents).unwrap();
        fs::rename(&dir, temp.0.join("old")).unwrap();
        std::os::unix::fs::symlink(&outside.0, &dir).unwrap();
        assert!(inputs.read("dir/b", &mut parents).is_err());
    }

    #[test]
    fn explicit_walk_rejects_cycles_and_metadata_aliases() {
        use std::os::unix::fs::symlink;
        let temp = Temp::new();
        let root = &temp.0;
        fs::create_dir(root.join("dir")).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        symlink(".", root.join("dir/loop")).unwrap();
        symlink(".git", root.join("alias")).unwrap();
        for p in ["dir", "alias"] {
            assert!(
                walk(
                    root,
                    p,
                    &mut HashSet::new(),
                    &mut HashSet::new(),
                    &mut HashSet::new()
                )
                .is_err()
            );
        }
    }
}
