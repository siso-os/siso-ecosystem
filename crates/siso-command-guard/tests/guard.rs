use siso_command_guard::json::{self, Fault, Value};
use siso_command_guard::plain::{self, Hosts};
use siso_command_guard::shell::{Word, split};
use siso_command_guard::{Answer, POLICY, answer};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

fn hosts() -> Hosts {
    Hosts { live: vec!["prod.invalid".into()], aliases: vec!["prodbox".into()] }
}

#[test]
fn a_plain_command_passes() {
    for ok in [
        "ls -la",
        "cd packages/ci && git status --short; git log --oneline -5 | head -3",
        "grep -rn 'a.*b|c[0-9]{2}' packages --include=*.ts | wc -l",
        "rg -n -g '*.rs' \"it's (fine)\" crates 2>/dev/null",
        "find . -name '*.test.ts' -not -path '*/node_modules/*'",
        "sed -n '10,40p' README.md # look",
        "echo \"exit $?\" && cat a.txt > b.txt 2>&1",
        "awk -F: '{print $1}' list.md",
        "timeout 60 node bin/siso.ts check",
        "git add a.ts b.ts && git commit -q -m \"fix: a .env (secret) note\"",
        "npm run check:fast -- a.ts &",
        "R=/srv/repo; cd \"$R\" && ls ${R}/src",
        "TZ=UTC node a.ts \\\n  --check",
        "(cd src; ls) || { echo no; }",
        "if [ -f a.md ]; then cat a.md; else echo \"$HOME $PATH\"; fi",
        "grep -n a\\|b notes.md",
    ] {
        assert!(plain::command(ok, &hosts()), "{ok}");
    }
}

#[test]
fn a_command_that_a_rule_could_stop_is_a_doubt() {
    for doubt in [
        "git reset --hard",
        "git -c core.hooksPath=/x commit -m x",
        "git commit --no-verify -m x",
        "git commit -am x",
        "git commit -m --no-verify",
        "git push --force origin main",
        "git add .",
        "git add -A",
        "git stash",
        "git clean -fd",
        "git checkout -- .",
        "rm -rf /",
        "rm a.txt",
        "cat .env",
        "cat .e\"nv\"",
        "cat .e*",
        "cat *.json",
        "cat ~/.ssh/id_rsa",
        "grep -e x .env",
        "grep -f x y",
        "grep TOKEN $(ls)",
        "env",
        "printenv",
        "echo $GITHUB_TOKEN",
        "echo `id`",
        "ls; (rm x)",
        "ls | sh",
        "ls | xargs rm",
        "cat x | bash -s",
        "sh -c 'ls'",
        "node -e 'x'",
        "node a.ts -p 1",
        "python3 -c 'x'",
        "python3 - <<E\nx\nE",
        "./run.sh",
        "/bin/ls",
        "HUSKY=0 git commit -m x",
        "find . -delete",
        "find . -exec cat {} +",
        "echo x > docs/generated/a.md",
        "cd docs/generated && echo x > a.md",
        "echo x > '.env'",
        "ssh prodbox ls",
        "git fetch prodbox:x",
        "ls PROD.invalid",
        "awk '{system(\"x\")}' a",
        "awk '{print ENVIRON[$1]}' a",
        "rm() { ls; }; rm x",
        "ls() { cat .env; }",
        "if true; then cat .env; fi",
        "F=.env; cat $F",
        "F=.e; cat \"${F}nv\"",
        "C=rm; $C -rf x",
        "X='a b'; ls $X",
        "for f in .env; do cat $f; done",
        "SKIP=lint git commit -m x",
        "echo $MY_PAT",
        "echo ${X:-y}",
        "echo $1",
        "H=prod.invalid ls",
        "cat .e\\nv",
        "alias ls=rm",
        "ls 'unterminated",
        "ls >",
        "ls > ; cat .env",
        "ls {a,b}",
        "timeout 5 sh x",
        "gh auth token",
        "npm config get x",
        "curl example.test",
        "kill 1",
    ] {
        assert!(!plain::command(doubt, &hosts()), "{doubt}");
    }
}

type Row = (Vec<String>, Vec<String>);

fn texts(src: &str) -> Option<Vec<Row>> {
    let flat = |ws: Vec<Word>| ws.into_iter().map(|w| w.text).collect();
    Some(split(src)?.into_iter().map(|c| (flat(c.words), flat(c.files))).collect())
}

fn row(words: &[&str], files: &[&str]) -> Row {
    let own = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect();
    (own(words), own(files))
}

#[test]
fn words_and_redirects_split_as_the_shell_does() {
    assert_eq!(texts("a'b c'\"d\\\"e\"f 2>&1 x2>y &>>z"), Some(vec![row(&["ab cd\"ef", "x2"], &["y", "z"])]));
    assert_eq!(texts("a#b # c ' \n d\t''"), Some(vec![row(&["a#b"], &[]), row(&["d", ""], &[])]));
    assert_eq!(texts("a&&b||c|&d&e;"), Some(["a", "b", "c", "d", "e"].iter().map(|w| row(&[w], &[])).collect()));
    assert_eq!(
        texts("x=1 y='2 3'; a \"$y\" $x$z \\$x"),
        Some(vec![row(&[], &[]), row(&["a", "2 3", "1$z", "$x"], &[])])
    );
    assert_eq!(texts("(a;b) && ! c | { d; }"), Some(["a", "b", "c", "d"].iter().map(|w| row(&[w], &[])).collect()));
    for none in ["a <<E", "a <(b)", "a >&f", "a > > b", "a;;", "a\rb", "$1", "${x#y}", "\"`a`\"", "a{b", "a$(b)"] {
        assert_eq!(texts(none), None, "{none}");
    }
}

#[test]
fn json_is_read_as_json_parse_reads_it() -> Result<(), String> {
    let v = json::parse(r#" {"a":[1,-0.5e+3,true,null],"b":"x\n\u0041\ud83d\ude00","b":"last"} "#)
        .map_err(|e| format!("{e:?}"))?;
    assert_eq!(v.get("b").and_then(Value::as_str), Some("last"));
    for bad in [
        "",
        "{",
        "{a:1}",
        "[1,]",
        "{\"a\":1,}",
        "01",
        "1.",
        "\"\t\"",
        "\"\\x\"",
        "nul",
        "{} x",
        "\u{feff}{}",
        "'a'",
        "+1",
    ] {
        assert!(matches!(json::parse(bad), Err(Fault::Malformed(_))), "{bad}");
    }
    assert_eq!(json::parse(r#""\ud800""#), Err(Fault::Unsupported));
    assert_eq!(json::parse(&"[".repeat(500)), Err(Fault::Unsupported));
    Ok(())
}

fn env(name: &str) -> Option<String> {
    (name == "HOME").then(|| "/srv/x".to_string())
}

fn ask(entry: &str, input: &str) -> Answer {
    answer(entry, format!("{{\"cwd\":\"/nowhere\",{input}}}").as_bytes(), &env)
}

#[test]
fn each_entry_judges_its_own_tools() {
    for (entry, input) in [
        ("bash-guard", r#""tool_input":{"command":"ls"}"#),
        ("live-and-secret-guard", r#""tool_name":"Read","tool_input":{"file_path":"/a/b.ts"}"#),
        ("live-and-secret-guard", r#""tool_name":"Grep","tool_input":{"pattern":".env","glob":"**/*.ts"}"#),
        ("generated-file-guard", r#""tool_name":"Write","tool_input":{"file_path":"/a/b.ts","content":".env"}"#),
    ] {
        assert_eq!(ask(entry, input), Answer::Allow, "{entry} {input}");
    }
    for (entry, input) in [
        ("bash-guard", r#""tool_input":{}"#),
        ("bash-guard", r#""tool_input":{"command":"ls","file_path":".env"}"#),
        ("live-and-secret-guard", r#""tool_name":"Read","tool_input":{"file_path":"/a/.env"}"#),
        ("live-and-secret-guard", r#""tool_name":"Glob","tool_input":{"pattern":"**/.e*"}"#),
        ("live-and-secret-guard", r#""tool_name":"Grep","tool_input":{"pattern":"x","glob":"*.json"}"#),
        ("generated-file-guard", r#""tool_name":"Write","tool_input":{"file_path":"docs/generated/a.md"}"#),
        ("worktree-guard", r#""tool_input":{"command":"ls"}"#),
        ("stop-verify", r#""tool_input":{}"#),
    ] {
        assert_eq!(ask(entry, input), Answer::Doubt, "{entry} {input}");
    }
}

#[test]
fn input_that_is_not_json_is_blocked_where_a_wall_stands() {
    assert!(matches!(answer("bash-guard", b"{nope", &env), Answer::Block(why) if why.matches("BLOCKED").count() == 2));
    assert!(matches!(answer("live-and-secret-guard", b"[]", &env), Answer::Block(_)));
    assert_eq!(answer("generated-file-guard", b"{nope", &env), Answer::Doubt);
    let sandboxed = |k: &str| if k == "SISO_AGENT_SANDBOX" { Some("1".to_string()) } else { env(k) };
    let plain = br#"{"cwd":"/x","tool_input":{"command":"ls"}}"#;
    assert_eq!(answer("bash-guard", plain, &sandboxed), Answer::Doubt);
}

fn run(rules: &[&Path], input: &[u8]) -> std::io::Result<Output> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_siso-command-guard"))
        .arg("bash-guard")
        .args(rules)
        .env_clear()
        .env("HOME", "/srv/x")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        // A usage error ends the program before it reads.
        let _ = stdin.write_all(input);
    }
    child.wait_with_output()
}

#[test]
fn the_program_answers_by_exit_code_and_knows_only_its_own_rules() -> std::io::Result<()> {
    let hooks = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.agents/hooks");
    let plain = br#"{"cwd":"/nowhere","tool_input":{"command":"ls"}}"#;
    let got = run(&[&hooks], plain)?;
    assert_eq!((got.status.code(), got.stdout.as_slice()), (Some(0), b"allow".as_slice()));
    let got = run(&[&hooks], b"{nope")?;
    assert_eq!(got.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&got.stderr).contains("could not be parsed"));
    let risky = br#"{"cwd":"/nowhere","tool_input":{"command":"git stash"}}"#;
    let got = run(&[&hooks], risky)?;
    assert_eq!((got.status.code(), got.stdout.as_slice()), (Some(3), risky.as_slice()));

    let other = std::env::temp_dir().join(format!("siso-command-guard-{}", std::process::id()));
    std::fs::create_dir_all(&other)?;
    for (name, bytes) in POLICY {
        std::fs::write(other.join(name), bytes)?;
    }
    assert_eq!(run(&[&hooks, &other], plain)?.status.code(), Some(0));
    std::fs::write(other.join("command-guard.ts"), b"// edited")?;
    let got = run(&[&hooks, &other], plain)?;
    assert_eq!((got.status.code(), got.stdout.as_slice()), (Some(3), plain.as_slice()));
    std::fs::remove_dir_all(&other)?;
    assert_eq!(run(&[&other], plain)?.status.code(), Some(3));
    assert_eq!(run(&[], plain)?.status.code(), Some(64));
    Ok(())
}
