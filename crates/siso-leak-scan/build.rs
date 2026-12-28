// Bind cache entries to every rule and table without hashing the binary on a warm run.
#[path = "src/sha256.rs"]
mod sha256;
fn main() {
    println!("cargo:rerun-if-changed=src");
    let mut paths: Vec<_> = std::fs::read_dir("src")
        .expect("source directory")
        .map(|p| p.expect("source").path())
        .collect();
    paths.sort();
    let mut bytes = Vec::new();
    for p in paths {
        bytes.extend_from_slice(&std::fs::read(p).expect("read scanner input"));
        bytes.push(0)
    }
    println!("cargo:rustc-env=RULES_SHA={}", sha256::digest(&bytes))
}
