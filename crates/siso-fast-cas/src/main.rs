use siso_fast_cas::{
    cas::{BatchItem, Roots, normalize_env, verify_batch},
    store,
};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File},
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "siso-fast-cas put FILE | verify SHA256 | get SHA256 DEST --cas-dir DIR
siso-fast-cas verify-cas --cas-dir DIR --repo DIR --batch-json FILE
    [--env-json FILE] [--home DIR] [--bedrock DIR] [--pool-key KEY]";

fn run() -> Result<bool, Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let action = args.next().ok_or(USAGE)?;
    if matches!(action.as_str(), "-h" | "--help") {
        println!("{USAGE}");
        return Ok(true);
    }
    if action == "--version" && args.len() == 0 {
        println!(concat!(
            env!("CARGO_PKG_NAME"),
            " ",
            env!("CARGO_PKG_VERSION")
        ));
        return Ok(true);
    }
    let mut options = BTreeMap::new();
    let mut positional = Vec::new();
    while let Some(arg) = args.next() {
        if arg.starts_with("--") {
            let value = args.next().ok_or(USAGE)?;
            if options.insert(arg, value).is_some() {
                return Err(USAGE.into());
            }
        } else {
            positional.push(arg);
        }
    }
    let dir = options
        .remove("--cas-dir")
        .map(PathBuf::from)
        .or_else(|| env::var_os("SISO_TEST_CAS_DIR").map(PathBuf::from))
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or(USAGE)?;
    if action == "verify-cas" && positional.is_empty() {
        let roots = Roots {
            repo: PathBuf::from(options.remove("--repo").ok_or(USAGE)?).canonicalize()?,
            home: options.remove("--home").map(PathBuf::from),
            bedrock: options.remove("--bedrock").map(PathBuf::from),
            pool_key: options.remove("--pool-key"),
        };
        let path = options.remove("--batch-json").ok_or(USAGE)?;
        let batch: Vec<BatchItem> = serde_json::from_slice(&fs::read(path)?)?;
        let raw = match options.remove("--env-json") {
            Some(path) => serde_json::from_slice(&fs::read(path)?)?,
            None => env::vars().collect(),
        };
        if !options.is_empty() || !roots.repo.is_dir() {
            return Err(USAGE.into());
        }
        let env = normalize_env(&raw, roots.bedrock.as_deref());
        let report = verify_batch(&dir, &roots, &env, &batch);
        println!("{}", serde_json::to_string(&report)?);
        return Ok(report.misses.is_empty() && report.fallbacks.is_empty());
    }
    if !options.is_empty() {
        return Err(USAGE.into());
    }
    let report = match (action.as_str(), positional.as_slice()) {
        ("put", [path]) => store::put(&dir, File::open(path)?)?,
        ("verify", [digest]) => store::verify(&dir, digest)?,
        ("get", [digest, path]) => store::get(&dir, digest, Path::new(path))?,
        _ => return Err(USAGE.into()),
    };
    println!("{}", serde_json::to_string(&report)?);
    Ok(report.ok)
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(err) => {
            eprintln!("siso-fast-cas: {err}");
            ExitCode::from(2)
        }
    }
}
