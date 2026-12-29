use std::process::Command;

#[test]
fn version_is_the_crate_name_and_the_package_version() -> std::io::Result<()> {
    let out = Command::new(env!("CARGO_BIN_EXE_siso-fact-index"))
        .arg("--version")
        .output()?;
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        concat!("siso-fact-index ", env!("CARGO_PKG_VERSION"), "\n")
    );
    Ok(())
}
