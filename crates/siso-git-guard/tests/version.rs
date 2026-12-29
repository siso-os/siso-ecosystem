use std::process::Command;

#[test]
fn version_is_the_crate_name_and_the_package_version() {
    let out = Command::new(env!("CARGO_BIN_EXE_siso-git-guard"))
        .arg("--version")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        concat!("siso-git-guard ", env!("CARGO_PKG_VERSION"), "\n")
    );
}
