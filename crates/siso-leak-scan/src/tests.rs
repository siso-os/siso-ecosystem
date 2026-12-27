use super::*;

fn hits(s: &str) -> Vec<Finding> {
    scanner::text(s, "fixture", &[], 0)
}
fn policy(s: &str) -> Vec<Term> {
    lines(s)
        .enumerate()
        .map(|(i, v)| Term::new(v, i + 1).unwrap())
        .collect()
}
fn sample(n: usize) -> String {
    "pQ3sD47f".chars().cycle().take(n).collect()
}
#[test]
fn credential_shapes_and_exact_boundaries() {
    let mut shapes: Vec<_> = [
        ("ghp_", 36),
        ("github_pat_", 60),
        ("xoxb-", 10),
        ("sk_live_", 16),
        ("rk_live_", 16),
        ("AIza", 35),
        ("npm_", 36),
        ("sk-ant-", 20),
        ("CF_API_KEY = ", 37),
        ("CLOUDFLARE_API_TOKEN:", 37),
    ]
    .iter()
    .map(|(prefix, n)| format!("{prefix}{}", sample(*n)))
    .collect();
    for prefix in ["AKIA", "ASIA"] {
        shapes.push(format!("{prefix}{}", sample(16).to_uppercase()))
    }
    shapes.push(format!("sk-proj-{}T3BlbkFJ{}", sample(20), sample(20)));
    shapes.push(format!(
        "eyJ{}.eyJ{}.{}",
        sample(10),
        sample(10),
        sample(10)
    ));
    shapes.push(["-----BEGIN", "ENCRYPTED PRIVATE KEY-----"].join(" "));
    for shape in shapes {
        let v = hits(&shape);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].rule, "secret");
        assert!(!v[0].hint.contains(&shape));
        assert!(hits(&shape[..shape.len() - 1]).is_empty());
    }
    assert!(hits(&format!("ghp_{}", sample(256))).is_empty());
    assert!(hits(&format!("subnpm_{}", sample(36))).is_empty());
}
#[test]
fn entropy_and_placeholders() {
    let v = "abCDefGHIjkLmNOpqRst234567";
    for k in [
        "api_key",
        "TOKEN",
        "client-secret",
        "password",
        "privateKey",
        "access-key",
        "passwd",
    ] {
        assert_eq!(hits(&format!("{k} = '{v}'")).len(), 1);
        assert!(hits(&format!("{k} = 'example{v}'")).is_empty());
        assert!(hits(&format!("{k} = '{}'", sample(64))).is_empty())
    }
}
#[test]
fn personal_data_and_safe_controls() {
    let addr = ["probe", "fixture.org"].join("@");
    let path = ["", "home", "fixture-42"].join("/");
    for v in [
        addr.clone(),
        addr.replace('@', "%40"),
        addr.replace('@', " [at] ").replace('.', "(dot)"),
    ] {
        assert_eq!(hits(&v)[0].rule, "email")
    }
    assert_eq!(hits(&path)[0].rule, "personal-path");
    assert!(hits(&format!("https://example.com{path} https://user:{addr}")).is_empty());
    assert!(hits("icon@2x.png git@github.com /home/runner /Users/user 10.0.0.1 100.64.0.0 203.0.113.4 +1 555 123 4567").is_empty());
    assert_eq!(
        hits(&["100", "64", "0", "1"].join("."))[0].rule,
        "ip-address"
    );
    for phone in [
        ["(212)", "234", "6789"].join(" "),
        ["+49", "30", "9876", "5432"].join(" "),
    ] {
        assert_eq!(hits(&phone)[0].rule, "phone")
    }
}
#[test]
fn r2_bindings_require_context_and_ids_ignore_repeated_values() {
    let id = "b012".repeat(8);
    let bucket = "probe";
    let binding = ["bucket_name", " = 'probe'"].concat();
    assert!(hits(&binding).is_empty());
    assert!(hits(&format!("account_id={}", "a".repeat(32))).is_empty());
    let out = hits(&format!(
        "r2_buckets\n{binding}\n{id}.r2.cloudflarestorage.com/{bucket}\npub-{id}.r2.dev\naccountId={id}"
    ));
    assert_eq!(out.len(), 5);
    assert!(
        out.iter()
            .all(|v| v.rule == "r2-id" && !v.hint.contains(&id))
    )
}
#[test]
fn unicode_and_hidden_forms() {
    let terms = policy("quartz\nØrbital Đust");
    for v in [
        "quаrtz",
        "quártž",
        "ｑｕａｒｔｚ",
        "qu\u{200b}artz",
        "qu4r7z",
        "QUARTZ",
        "ztrauq",
        "dhnegm",
        "quartzClient",
        "q u a r t z",
        "qu.art-z",
        "qua' + 'rtz",
        "%71uartz",
        r"\x71u\u0061rtz",
        "&#113;uartz",
        "cXVhcnR6",
        "71554152545a",
    ] {
        assert_eq!(fold::hits(v, &terms), [0], "{v}")
    }
    assert_eq!(fold::hits("orbital_dust", &terms), [1]);
    assert_eq!(fold::hits("orbitaldust", &terms), [1]);
    assert!(fold::hits("quartzes", &terms).is_empty());
    let v = scanner::text("// orbital\n// dust", "fixture", &terms, 5);
    assert_eq!(v[0].line, 7);
    assert!(v[0].hint.ends_with("(split across lines)"));
    assert_eq!(
        scanner::binary(b"\0quartz\0quartz", "fixture", &terms).len(),
        1
    )
}
#[test]
fn regex_alternation_boundaries_classes_and_errors() {
    let terms = policy(
        r"\bprobe[0-9]?\b
/(?:violet|cyan)[-_](?:ops|v2)/
øst[eé]r\s+đam",
    );
    for (i, s) in ["probe5", "violet-ops", "Oster  Dam"].iter().enumerate() {
        assert_eq!(fold::hits(s, &terms), [i])
    }
    assert_eq!(terms[1].mask("cyan-ops/a/violet_v2"), "term#2/a/term#2");
    for invalid in ["[broken", "(?:probe)*", "/a{8,2}/", "(?=look)", "(a)\\1"] {
        assert!(Term::new(invalid, 1).is_err())
    }
}
#[test]
fn long_lines_only_scan_secrets() {
    let v = scanner::text(
        &format!("{} quartz ghp_{}", " ".repeat(20001), sample(36)),
        "fixture",
        &policy("quartz"),
        0,
    );
    assert_eq!(v.len(), 1);
    assert_eq!(v[0].rule, "secret")
}
#[test]
fn license_traps_and_spdx() {
    for (path, body) in [
        ("package.json", r#"{"dependencies":{"evalite":"0"}}"#),
        (
            "package-lock.json",
            r#"{"packages":{"node_modules/probe":{"license":"BUSL-1.1"}}}"#,
        ),
        ("Dockerfile", "FROM hashicorp/vault:1"),
        ("go.mod", "require go.k6.io/k6 v0.1"),
        ("a.yml", "- uses: gitleaks/gitleaks-action@v2"),
        ("requirements.txt", "skyvern==1"),
    ] {
        let mut out = Vec::new();
        assert!(license::scan(path, body, &mut out));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].rule, "license")
    }
    let mut out = Vec::new();
    assert!(license::scan(
        "go.mod",
        "require github.com/hashicorp/vault/api v1.1",
        &mut out
    ));
    assert!(out.is_empty())
}
#[test]
fn commit_identity_and_body_lines_are_separate() {
    let meta = "author Violet <ci@example.invalid> 0 +0000\ncommitter CI <ci@example.invalid> 0 +0000\n\nsubject\n\nquartz";
    let v = commit("commit abc", meta, &policy("violet\nquartz")).unwrap();
    assert_eq!(v[0].line, 0);
    assert_eq!(v[1].line, 3);
    assert!(
        old_words("123456789abc0000:3")
            .unwrap()
            .contains("123456789abc:3")
    );
    assert!(old_words("123456789abc:0").is_err())
}
fn fixture(label: &str) -> PathBuf {
    let root = env::temp_dir().join(format!("siso-leak-{label}-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    root
}
#[test]
fn limits_layout_gitmodules_and_binary() {
    let root = fixture("caps");
    fs::write(root.join(".gitmodules"), vec![0; 1048577]).unwrap();
    let o = options(
        [
            "--tree",
            root.to_str().unwrap(),
            "--max-file-kb",
            "1",
            "--max-total-mb",
            "1",
        ]
        .into_iter()
        .map(String::from),
    )
    .unwrap();
    let v = run(&o, None, "").unwrap();
    assert_eq!(
        v.hits.iter().map(|x| x.rule).collect::<Vec<_>>(),
        [
            "gitmodules",
            "large-file",
            "total-size",
            "missing-license",
            "missing-readme"
        ]
    );
    fs::remove_dir_all(root).unwrap()
}
#[test]
fn missing_empty_and_malformed_policy_fail_closed() {
    let root = fixture("policy");
    let path = root.join("deny");
    let check = || {
        options(
            ["--deny-file", path.to_str().unwrap()]
                .into_iter()
                .map(String::from),
        )
    };
    assert!(check().is_err());
    for v in ["", "# comment only", "[broken", "a*"] {
        fs::write(&path, v).unwrap();
        assert!(check().is_err())
    }
    fs::write(path.clone(), "quartz").unwrap();
    let a = check().unwrap();
    fs::write(&path, "changed").unwrap();
    assert_ne!(a.policy, check().unwrap().policy);
    fs::remove_dir_all(root).unwrap()
}
#[test]
fn cache_checks_policy_revision_and_corruption() {
    let root = fixture("cache");
    let path = root.join("entry");
    cache_write(&path, "policy-rev", 1, "FAIL").unwrap();
    assert_eq!(
        cache_read(&path, "policy-rev"),
        Some((1, "FAIL".to_owned()))
    );
    assert!(cache_read(&path, "policy-new").is_none());
    fs::write(&path, "broken\n0\nPASS").unwrap();
    assert!(cache_read(&path, "policy-rev").is_none());
    fs::remove_dir_all(root).unwrap()
}
#[test]
fn multiline_filter_preserves_wrapped_terms() {
    let terms = policy("quartz");
    let findings = scanner::text("a\nb\n// qua-\n// rtz\nc\n", "fixture", &terms, 0);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].line, 4);
}
#[test]
fn real_gitlink_is_never_a_clean_file() {
    let o = options(std::iter::empty()).unwrap();
    let report = scan(Job::file("vendor".into(), vec![], false, true, 0), &o).unwrap();
    assert_eq!(report.hits[0].rule, "gitmodules")
}
#[test]
fn failures_do_not_create_a_clean_report() {
    let root = fixture("failure");
    let o = options(
        ["--git-history", root.to_str().unwrap()]
            .into_iter()
            .map(String::from),
    )
    .unwrap();
    assert!(execute(&o).is_err());
    fs::remove_dir_all(root).unwrap()
}
#[test]
fn loose_head_follows_branch_updates_and_defers_shallow_or_packed_refs() {
    let root = fixture("loose");
    let dir = root.join(".git");
    fs::create_dir_all(dir.join("refs/heads")).unwrap();
    fs::create_dir(dir.join("objects")).unwrap();
    fs::write(dir.join("HEAD"), "ref: refs/heads/release\n").unwrap();
    assert!(git::loose_head(&root).is_none());
    for ch in ["a", "b"] {
        let id = ch.repeat(40);
        fs::write(dir.join("refs/heads/release"), &id).unwrap();
        assert_eq!(git::loose_head(&root), Some(id));
    }
    fs::write(dir.join("shallow"), "").unwrap();
    assert!(git::loose_head(&root).is_none());
    fs::remove_dir_all(root).unwrap()
}
