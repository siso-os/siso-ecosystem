use std::process::Command;

fn sandbox() -> Command {
    Command::new(env!("CARGO_BIN_EXE_siso-sandbox"))
}

#[test]
fn probe_and_fail_closed() {
    let result = sandbox().arg("--probe-json").output().unwrap();
    assert!(result.status.success());
    let json = String::from_utf8(result.stdout).unwrap();
    assert!(json.contains("siso.sandbox-probe/1"));
    if !cfg!(target_os = "linux") {
        assert!(json.contains("unsupported-os"));
    }
    let result = sandbox()
        .args(["--ro", "/missing-siso-policy-path", "--", "/bin/true"])
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(78));
    assert!(String::from_utf8_lossy(&result.stderr).contains("siso.sandbox-error/1"));
}

#[cfg(target_os = "linux")]
#[test]
fn child_and_group_deadline() {
    let run = |script: &str, ms: &str| {
        sandbox()
            .args([
                "--ro",
                "/",
                "--deny-net",
                "--env-clear",
                "--env",
                "KEY=value",
                "--chdir",
                "/",
                "--timeout-ms",
                ms,
                "--",
                "/bin/sh",
                "-c",
                script,
            ])
            .output()
            .unwrap()
    };
    let result = run("printf '%s' \"$KEY:$PWD\"; exit 17", "3000");
    assert_eq!(result.status.code(), Some(17), "{result:?}");
    assert_eq!(result.stdout, b"value:/");
    assert_eq!(run("sleep 30 & wait", "30").status.code(), Some(124));
}
