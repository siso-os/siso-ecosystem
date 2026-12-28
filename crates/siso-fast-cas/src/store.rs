//! Immutable SHA-256 objects. Publication and staging share a filesystem.
use crate::hex::{encode_hex_32, is_sha256_hex_lower};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;
use tempfile::NamedTempFile;

#[derive(Debug, Serialize, PartialEq)]
pub struct Receipt {
    pub digest: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub violation: Option<&'static str>,
}

fn copy_hash(mut source: impl Read, mut destination: impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = source.read(&mut buf)?;
        if n == 0 {
            break;
        }
        destination.write_all(&buf[..n])?;
        hash.update(&buf[..n]);
    }
    Ok(encode_hex_32(&hash.finalize().into()))
}

fn read_object(root: &Path, digest: &str, output: impl Write) -> io::Result<Receipt> {
    if !is_sha256_hex_lower(digest) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected lowercase SHA-256",
        ));
    }
    let path = root.join("objects").join(digest);
    let violation = match fs::symlink_metadata(&path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Some("missing"),
        Err(err) => return Err(err),
        Ok(meta) if !meta.is_file() => Some("not-regular"),
        Ok(_) => (copy_hash(File::open(path)?, output)? != digest).then_some("hash-mismatch"),
    };
    Ok(Receipt {
        digest: digest.into(),
        ok: violation.is_none(),
        violation,
    })
}

pub fn verify(root: &Path, digest: &str) -> io::Result<Receipt> {
    read_object(root, digest, io::sink())
}

/// Never expose a partial file or replace a concurrent writer's object.
pub fn put(root: &Path, source: impl Read) -> io::Result<Receipt> {
    let dir = root.join("objects");
    fs::create_dir_all(&dir)?;
    let mut tmp = NamedTempFile::new_in(&dir)?;
    let digest = copy_hash(source, &mut tmp)?;
    tmp.as_file().sync_all()?;
    match tmp.persist_noclobber(dir.join(&digest)) {
        Ok(_) => Ok(Receipt {
            digest,
            ok: true,
            violation: None,
        }),
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => verify(root, &digest),
        Err(err) => Err(err.error),
    }
}

/// Verify the exact bytes to be published. Leave the destination untouched on error.
pub fn get(root: &Path, digest: &str, destination: &Path) -> io::Result<Receipt> {
    let dir = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut tmp = NamedTempFile::new_in(dir)?;
    let receipt = read_object(root, digest, &mut tmp)?;
    if receipt.ok {
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(destination)
            .map_err(|err| err.error)?;
    }
    Ok(receipt)
}
