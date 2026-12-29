use serde_json::{Value, json};
use siso_fast_cas::{cas::receipt_head, hex::sha256_hex, store};
use std::{fs, path::Path, process::Command};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn run(dir: &Path, args: &[&str], exit: i32) -> Result<Value> {
    let out = Command::new(env!("CARGO_BIN_EXE_siso-fast-cas"))
        .current_dir(dir)
        .args(args)
        .args(["--cas-dir", "cache"])
        .output()?;
    assert_eq!(out.status.code(), Some(exit), "{out:?}");
    if exit == 2 {
        assert!(out.stdout.is_empty());
        return Ok(Value::Null);
    }
    Ok(serde_json::from_slice(&out.stdout)?)
}

#[test]
fn publish_verify_fetch_and_reject_corruption() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let digest = sha256_hex(b"abc");
    fs::write(root.join("input"), b"abc")?;
    let clean = json!({"digest":digest,"ok":true});
    let damaged = json!({"digest":digest,"ok":false,"violation":"hash-mismatch"});
    assert_eq!(
        run(root, &["verify", &digest], 1)?,
        json!({"digest":digest,"ok":false,"violation":"missing"})
    );
    assert_eq!(run(root, &["put", "input"], 0)?, clean);
    assert_eq!(run(root, &["verify", &digest], 0)?, clean);
    assert_eq!(run(root, &["get", &digest, "copy"], 0)?, clean);
    assert_eq!(fs::read(root.join("copy"))?, b"abc");
    run(root, &["get", &digest, "input"], 2)?;
    let object = root.join("cache/objects").join(&digest);
    fs::write(&object, b"bad")?;
    assert_eq!(run(root, &["verify", &digest], 1)?, damaged);
    assert_eq!(run(root, &["put", "input"], 1)?, damaged);
    assert_eq!(run(root, &["get", &digest, "bad-copy"], 1)?, damaged);
    assert!(!root.join("bad-copy").exists());
    assert_eq!(fs::read(object)?, b"bad");
    run(root, &["verify", "../input"], 2)?;
    Ok(())
}

#[test]
fn racing_writers_publish_one_complete_object() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = vec![42; 131073];
    let digest = sha256_hex(&data);
    std::thread::scope(|scope| {
        let put = || store::put(dir.path(), data.as_slice());
        let left = scope.spawn(put);
        let right = put()?;
        assert!(right.ok);
        assert_eq!(right.digest, digest);
        assert_eq!(
            left.join()
                .map_err(|_| std::io::Error::other("writer failed"))??,
            right
        );
        Ok::<_, std::io::Error>(())
    })?;
    let objects = dir.path().join("objects");
    assert_eq!(fs::read_dir(&objects)?.count(), 1);
    assert_eq!(fs::read(objects.join(digest))?, data);
    Ok(())
}

#[test]
fn batch_rejects_manifest_hash_drift() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    let prekey = "a".repeat(64);
    let path = dir.join("cache/v2").join(&prekey);
    fs::create_dir_all(&path)?;
    fs::write(
        dir.join("batch.json"),
        json!([{"file":"test","prekey":prekey}]).to_string(),
    )?;
    let body = json!({"file":"test","inputs":[],"env":[],"envAll":null,"pool":null}).to_string();
    let digest = sha256_hex(body.as_bytes());
    let head = receipt_head(&prekey, "test", &digest)?;
    let receipt = path.join(format!("{digest}.json"));
    fs::write(&receipt, format!("{head}{body}}}\n"))?;
    let args = ["verify-cas", "--repo", ".", "--batch-json", "batch.json"];
    assert_eq!(
        run(dir, &args, 0)?,
        json!({"hits":{"test":digest},"misses":[],"fallbacks":[],"digests_computed":0})
    );
    fs::write(receipt, format!("{head} {body}}}\n"))?;
    assert_eq!(
        run(dir, &args, 1)?,
        json!({"hits":{},"misses":["test"],"fallbacks":[],"digests_computed":0})
    );
    Ok(())
}

#[test]
fn version_is_the_crate_name_and_the_package_version() -> Result<()> {
    let out = Command::new(env!("CARGO_BIN_EXE_siso-fast-cas"))
        .arg("--version")
        .output()?;
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        concat!("siso-fast-cas ", env!("CARGO_PKG_VERSION"), "\n")
    );
    Ok(())
}
