use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn run(dir: &Path, options: &[&str], status: i32) -> Result<Vec<u8>> {
    let output = Command::new(env!("CARGO_BIN_EXE_siso-fast-gates"))
        .env_remove("SISO_LIVE_HOSTS")
        .arg("--repo")
        .arg(dir)
        .args(["--json", "--now", "2026-01-15", "--threads", "2"])
        .args(options)
        .output()?;
    assert_eq!(output.status.code(), Some(status), "{output:?}");
    Ok(output.stdout)
}

fn fixture() -> Result<tempfile::TempDir> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    for subdir in ["lib", "changes", "notes", "ignored", "assets"] {
        fs::create_dir(dir.join(subdir))?;
    }
    let config = json!({
        "exclude":["ignored/**"], "production":["lib/**"],
        "liveHosts":["prod.invalid"], "forbiddenPatterns":{"marker":"^PLANTED-[0-9]+$"},
        "migrations":{"dirs":[{"dir":"changes"}]}, "conformanceLock":"assets/checksums"
    });
    fs::write(dir.join("gates.config.json"), config.to_string())?;
    fs::write(dir.join("DOC-GC-POLICY.json"),json!({
        "scope":{"inboxGlobs":["notes/**"],"permanentAllowlist":[{"glob":"guide.md","maxLines":2}]},
        "lifecycle":{"inboxTtlDays":7}
    }).to_string())?;
    fs::write(dir.join("changes/0001_a.sql"), "")?;
    fs::write(
        dir.join("lib/public.ts"),
        "// export * from 'x'\nexport * as api from './api';",
    )?;
    fs::write(
        dir.join("notes/new.md"),
        "---\ncreated: 2026-01-14\nowner: dev\nstatus: open\n---\n[guide](../guide.md#top)",
    )?;
    fs::write(
        dir.join("guide.md"),
        "50% [UNVERIFIED]\n[ref](assets/a%20b)\n",
    )?;
    fs::write(dir.join("assets/a b"), "abc")?;
    fs::write(
        dir.join("assets/checksums"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  assets/a b\n",
    )?;
    fs::write(dir.join("ignored/bad.ts"), "notImplemented();")?;
    for n in 0..70 {
        fs::write(dir.join(format!("lib/{n}.ts")), "export const ok = true;")?;
    }
    Ok(temp)
}

#[test]
fn clean_receipt_is_stable_across_roots_and_workers() -> Result<()> {
    let a = fixture()?;
    let b = fixture()?;
    let bytes = run(a.path(), &["--threads", "1"], 0)?;
    assert_eq!(bytes, run(b.path(), &[], 0)?);
    let report: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(report["ok"], true);
    assert_eq!(report["files_read"], report["files_walked"]);
    let gates = report["gates"].as_array().ok_or("missing gates")?;
    assert_eq!(gates.len(), 9);
    for gate in gates {
        assert_eq!(gate["ok"], true);
        assert_eq!(gate["findings"], json!([]));
        assert!(gate["scanned"].as_u64().is_some_and(|n| n > 0));
    }
    Ok(())
}

#[test]
fn each_gate_rejects_plants_at_exact_locations() -> Result<()> {
    let temp = fixture()?;
    let dir = temp.path();
    for (path, value) in [
        ("changes/0001_b.sql", ""),
        ("changes/0003_c.sql", ""),
        ("changes/bad.sql", ""),
        (
            "lib/public.ts",
            "export * from './a';\nexport type * from './b';",
        ),
        (
            "lib/stubs.ts",
            "throw new Error('not implemented');\nnotImplemented();\n// FIXME",
        ),
        ("lib/address.ts", "const url = 'https://PROD.invalid/path';"),
        (
            "notes/stale.md",
            "---\ncreated: 2026-01-01\nowner: dev\nstatus: open\n---",
        ),
        ("notes/bad.md", "no metadata"),
        ("guide.md", "one\ntwo\nthree"),
        ("stats.md", "increased 50%"),
        ("assets/a b", "changed"),
        (
            "links.md",
            "[valid](guide.md)\n[bad](gone.md)\n![bad](missing.png)",
        ),
        ("marker.txt", "ok\nPLANTED-1248"),
    ] {
        fs::write(dir.join(path), value)?;
    }
    let sample = "q".repeat(18);
    fs::write(dir.join("input.env"), format!("password={sample}"))?;
    let expected = [
        (
            "migration-collisions",
            vec![
                ("changes/0001_b.sql", 1, "migrations/duplicate-number"),
                ("changes/0003_c.sql", 1, "migrations/gap"),
                ("changes/bad.sql", 1, "migrations/bad-name"),
            ],
        ),
        (
            "wildcard-barrels",
            vec![
                ("lib/public.ts", 1, "wildcard-barrels/anonymous-reexport"),
                ("lib/public.ts", 2, "wildcard-barrels/anonymous-reexport"),
            ],
        ),
        (
            "no-prod-stubs",
            vec![
                ("lib/stubs.ts", 1, "stub-throw"),
                ("lib/stubs.ts", 2, "not-implemented-call"),
                ("lib/stubs.ts", 3, "stub-tag"),
            ],
        ),
        (
            "live-host-wall",
            vec![("lib/address.ts", 1, "live/host-literal")],
        ),
        (
            "doc-gc",
            vec![
                ("guide.md", 3, "doc-gc/over-cap"),
                ("notes/bad.md", 1, "doc-gc/orphan"),
                ("notes/stale.md", 2, "doc-gc/expired"),
            ],
        ),
        (
            "unsourced-numbers",
            vec![("stats.md", 1, "docs/unsourced-number/percent")],
        ),
        (
            "conformance-lock",
            vec![("assets/checksums", 1, "conformance-lock/drifted")],
        ),
        (
            "doc-links",
            vec![
                ("links.md", 2, "doc-links/broken"),
                ("links.md", 3, "doc-links/broken"),
            ],
        ),
        (
            "secrets",
            vec![
                ("input.env", 1, "secrets/credential"),
                ("marker.txt", 2, "secrets/marker"),
            ],
        ),
    ];
    let combined = run(dir, &[], 1)?;
    assert_eq!(combined, run(dir, &["--threads", "1"], 1)?);
    assert!(!String::from_utf8_lossy(&combined).contains(&sample));
    assert!(!String::from_utf8_lossy(&combined).contains("PLANTED-1248"));
    let all: Value = serde_json::from_slice(&combined)?;
    for (gate, want) in expected {
        let report: Value = serde_json::from_slice(&run(dir, &["--only", gate], 1)?)?;
        let result = &report["gates"][0];
        assert_eq!(result["id"], gate);
        assert_eq!(result["ok"], false);
        assert!(all["gates"].as_array().is_some_and(|g| g.contains(result)));
        let got: Vec<_> = result["findings"]
            .as_array()
            .ok_or("missing findings")?
            .iter()
            .map(|f| json!([f["file"], f["line"], f["rule"]]))
            .collect();
        assert_eq!(json!(got), json!(want), "{gate}");
    }
    Ok(())
}

#[test]
fn invalid_inputs_fail_closed() -> Result<()> {
    let temp = fixture()?;
    let dir = temp.path();
    fs::remove_file(dir.join("assets/checksums"))?;
    let report: Value = serde_json::from_slice(&run(dir, &[], 1)?)?;
    assert!(report.to_string().contains("conformance-lock/missing"));
    for config in [
        "{",
        r#"{"forbiddenPatterns":{"bad":"["}}"#,
        r#"{"conformanceLock":"../lock"}"#,
    ] {
        fs::write(dir.join("gates.config.json"), config)?;
        assert!(run(dir, &[], 2)?.is_empty());
    }
    Ok(())
}

#[test]
fn portable_defaults_and_redaction_across_gates() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    fs::write(dir.join("index.js"), "export const value = 42;")?;
    let clean: Value = serde_json::from_slice(&run(dir, &[], 0)?)?;
    assert_eq!(clean["files_read"], 1);
    assert_eq!(clean["gates"].as_array().map(Vec::len), Some(7));
    fs::write(
        dir.join("gates.config.json"),
        r#"{"forbiddenPatterns":{"reserved":"restricted-name"}}"#,
    )?;
    run(dir, &[], 0)?;
    fs::write(dir.join("index.js"), "export * from 'restricted-name';")?;
    let output = run(dir, &[], 1)?;
    let receipt = String::from_utf8(output)?;
    assert!(!receipt.contains("restricted-name"));
    assert!(receipt.contains("secrets/reserved"));
    assert!(receipt.contains("wildcard-barrels/anonymous-reexport"));
    Ok(())
}

#[test]
fn lock_and_document_checks_reject_symlink_escape() -> Result<()> {
    let temp = fixture()?;
    let outside = tempfile::tempdir()?;
    let dir = temp.path();
    fs::write(outside.path().join("target"), "abc")?;
    fs::remove_file(dir.join("assets/a b"))?;
    std::os::unix::fs::symlink(outside.path().join("target"), dir.join("assets/a b"))?;
    let receipt = String::from_utf8(run(dir, &[], 1)?)?;
    assert!(receipt.contains("conformance-lock/missing-file"));
    assert!(receipt.contains("doc-links/broken"));
    Ok(())
}

#[test]
fn version_is_the_crate_name_and_the_package_version() -> Result<()> {
    let out = Command::new(env!("CARGO_BIN_EXE_siso-fast-gates"))
        .arg("--version")
        .output()?;
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        concat!("siso-fast-gates ", env!("CARGO_PKG_VERSION"), "\n")
    );
    Ok(())
}
