use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use siso_fast_graph::config::{GraphConfig, Layer};
use siso_fast_graph::format_scan_imports_json;
use siso_fast_graph::impact_graph::build_impact_graph_disk;
use siso_fast_graph::json::{Json, parse_json};
use siso_fast_graph::lexer::{RefKind, scan_imports, scan_imports_opts};
use siso_fast_graph::resolve::{Resolution, load_packages_from_memory, resolve_spec};
use siso_fast_graph::scan_imports_repo;
use siso_fast_graph::wire_graph::{
    FileClass, build_wire_graph_memory, check_wiring, is_source, is_test_file, run_wire_graph,
};

fn pairs(src: &str) -> Vec<(&'static str, String)> {
    scan_imports(src).refs.into_iter().map(|r| (r.kind.as_str(), r.spec)).collect()
}

fn temp_dir(label: &str) -> Result<PathBuf, String> {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!("siso-fast-graph-{label}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).map_err(|e| format!("create_dir_all: {e}"))?;
    Ok(dir)
}

fn write_files(root: &std::path::Path, files: &[(&str, &str)]) -> Result<(), String> {
    for &(rel, body) in files {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create_dir_all {}: {e}", parent.display()))?;
        }
        fs::write(&full, body).map_err(|e| format!("write {}: {e}", full.display()))?;
    }
    Ok(())
}

#[test]
fn lexer_every_import_and_export_form() {
    let src = [
        "import a from './a.ts';",
        "import { b, type B } from './b.ts';",
        "import * as c from './c.ts';",
        "import './d.ts';",
        "import type { E } from './e.ts';",
        "import type from './f.ts';",
        "import type, { g } from './g.ts';",
        "export * from './h.ts';",
        "export * as i from './i.ts';",
        "export { j, k as kk } from './j.ts';",
        "export type { L } from './l.ts';",
        "export type * from './m.ts';",
        "const n = await import('./n.ts');",
        "const o = await import(`./o.ts`, { with: {} });",
        "type P = typeof import('./p.ts');",
        "type Q = import('./q.ts').Q;",
        "void import('./r.ts').then(() => {});",
        "const s = new URL('./s.ts', import.meta.url);",
        "export { t };",
        "export const u = 1;",
    ]
    .join("\n");

    let expected: Vec<(&str, String)> = vec![
        ("static", "./a.ts".to_string()),
        ("static", "./b.ts".to_string()),
        ("static", "./c.ts".to_string()),
        ("static", "./d.ts".to_string()),
        ("type", "./e.ts".to_string()),
        ("static", "./f.ts".to_string()),
        ("static", "./g.ts".to_string()),
        ("reexport", "./h.ts".to_string()),
        ("reexport", "./i.ts".to_string()),
        ("reexport", "./j.ts".to_string()),
        ("reexport-type", "./l.ts".to_string()),
        ("reexport-type", "./m.ts".to_string()),
        ("dynamic", "./n.ts".to_string()),
        ("dynamic", "./o.ts".to_string()),
        ("type", "./p.ts".to_string()),
        ("type", "./q.ts".to_string()),
        ("dynamic", "./r.ts".to_string()),
        ("url", "./s.ts".to_string()),
    ];
    assert_eq!(pairs(&src), expected);
}

#[test]
fn lexer_ignores_comments_strings_nested_templates_and_regex() {
    let src = [
        "// import x from './no1.ts';",
        "/* export * from './no2.ts';",
        " import './no3.ts'; */",
        "const a = 'import y from \"./no4.ts\"';",
        "const b = \"export * from './no5.ts'\";",
        "const c = `import z from './no6.ts' ${a + `import './no7.ts'`} export * from './no8.ts'`;",
        "const d = /import '.\\/no9.ts'/g;",
        "const e = x.import;",
        "const f = import.meta.url;",
        "const g = 4 / 2; import h from './yes.ts';",
        "const i = { k: new URL('https://example.test', import.meta.url) };",
    ]
    .join("\n");
    let res = scan_imports(&src);
    assert_eq!(res.refs.len(), 1);
    assert_eq!(res.refs[0].spec, "./yes.ts");
    assert_eq!(res.refs[0].kind, RefKind::Static);
    assert_eq!(res.refs[0].line, 10);
}

#[test]
fn lexer_multiline_utf8_shebang_require_and_opaque_dynamic() {
    let src = concat!(
        "#!/usr/bin/env node\n",
        "/* one\n * two\n */\n",
        "const é$1 = 'it\\'s // no comment', t = `a $ b\n${x.import}\n`;\n",
        "// import './no.ts'\n",
        "\t \u{00A0}import {\n  a,\n  b as c,\n} from './yes.ts';\n",
        "const n = 1.5e3, r = /[/'\"]x/gi;\n",
        "export * from \"./last.ts\";\n",
        "const m = './dyn.ts';\n",
        "await import(m);\n",
        "await import(`./${m}`);\n",
        "const fs = require('node:fs');\n",
        "const fake = obj.require('./nope.ts');\n",
    );
    let res = scan_imports_opts(src, true);
    assert_eq!(res.refs.len(), 2);
    assert_eq!(res.refs[0].spec, "./yes.ts");
    assert_eq!(res.refs[0].line, 9);
    assert_eq!(res.refs[1].spec, "./last.ts");
    assert_eq!(res.refs[1].line, 14);
    assert_eq!(res.opaque_dynamic, vec![16, 17]);
    assert_eq!(res.requires.len(), 1);
    assert_eq!(res.requires[0].spec, "node:fs");
    assert_eq!(res.requires[0].line, 18);
}

#[test]
fn lexer_malformed_and_unterminated_inputs_never_panic() {
    let cases = [
        "",
        "import",
        "import '",
        "import \"unterminated",
        "import `unterminated",
        "import `a ${",
        "import `a ${b + {`",
        "/* unterminated block comment",
        "/unterminated regex [abc",
        "export { a, b",
        "export type",
        "new URL(",
        "new URL('./a.ts', import.meta",
        "import('\\",
        "const s = '\\",
        "require('",
        "}}}}}}",
        "import('\\u{1F600}');",
        "const x = 'héllo'; import y from './café.ts';",
    ];
    for c in cases {
        let _ = scan_imports_opts(c, true);
    }
}

#[test]
fn resolver_extensions_swaps_exports_stars_and_assets() -> Result<(), String> {
    let mut files = BTreeMap::new();
    files.insert(
        "packages/k/package.json".to_string(),
        r#"{"name":"@acme/k","exports":{".":{"import":"./main.ts"},"./sub":"./sub/index.ts"}}"#.to_string(),
    );
    files.insert("packages/k/main.ts".to_string(), String::new());
    files.insert("packages/k/sub/index.ts".to_string(), String::new());
    files.insert("packages/k/extra.ts".to_string(), String::new());
    files.insert("packages/m/package.json".to_string(), r#"{"name":"mpkg","main":"lib.ts"}"#.to_string());
    files.insert("packages/m/lib.ts".to_string(), String::new());
    files.insert(
        "packages/ui/package.json".to_string(),
        r#"{"name":"@acme/ui","exports":{".":"./src/index.ts","./*":"./src/*","./css/*":"./css/*","./card":"./src/card/card.tsx"}}"#
            .to_string(),
    );
    for p in [
        "packages/ui/src/index.ts",
        "packages/ui/src/cn.ts",
        "packages/ui/src/card/card.tsx",
        "packages/ui/css/reset.css",
        "packages/ui/cn2.ts",
        "a/b.ts",
        "a/c.tsx",
        "a/d/index.ts",
        "a/e.ts",
        "a/f.mts",
        "a/app.css",
        "a/logo.png",
    ] {
        files.insert(p.to_string(), String::new());
    }

    let pkgs = load_packages_from_memory(&files)?;
    let file_set: HashSet<&str> = files.keys().map(String::as_str).collect();
    let res = |spec: &str| match resolve_spec("a/from.ts", spec, &file_set, &pkgs) {
        Resolution::File(p) => p,
        Resolution::External => "external".to_string(),
        Resolution::Unresolved => "unresolved".to_string(),
    };

    assert_eq!(res("./b.ts"), "a/b.ts");
    assert_eq!(res("./b"), "a/b.ts");
    assert_eq!(res("./c"), "a/c.tsx");
    assert_eq!(res("./d"), "a/d/index.ts");
    assert_eq!(res("./e.js"), "a/e.ts");
    assert_eq!(res("./f.mts"), "a/f.mts");
    assert_eq!(res("../packages/k/extra.ts"), "packages/k/extra.ts");
    assert_eq!(res("@acme/k"), "packages/k/main.ts");
    assert_eq!(res("@acme/k/sub"), "packages/k/sub/index.ts");
    assert_eq!(res("mpkg"), "packages/m/lib.ts");
    assert_eq!(res("node:fs"), "external");
    assert_eq!(res("react"), "external");
    assert_eq!(res("../../outside.ts"), "external");
    assert_eq!(res("./missing.ts"), "unresolved");
    assert_eq!(res("/abs.ts"), "unresolved");
    assert_eq!(res("@acme/ui/cn.ts"), "packages/ui/src/cn.ts");
    assert_eq!(res("@acme/ui/card"), "packages/ui/src/card/card.tsx");
    assert_eq!(res("@acme/ui/cn2.ts"), "unresolved");
    assert_eq!(res("@acme/ui/css/reset.css"), "external");
    assert_eq!(res("@acme/ui/css/gone.css"), "unresolved");
    assert_eq!(res("./app.css"), "external");
    assert_eq!(res("./app.css?inline"), "external");
    assert_eq!(res("./logo.png"), "external");
    assert_eq!(res("./gone.css"), "unresolved");
    assert_eq!(res("./gone.png?url"), "unresolved");
    Ok(())
}

#[test]
fn invalid_package_json_fails_with_path() {
    let mut files = BTreeMap::new();
    files.insert("packages/bad/package.json".to_string(), "{nope".to_string());
    let err = load_packages_from_memory(&files).err().unwrap_or_default();
    assert!(err.contains("packages/bad/package.json is not valid JSON"), "got: {err}");
}

fn walled(roots: &[&str]) -> GraphConfig {
    let text = |xs: &[&str]| xs.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    GraphConfig {
        scope: text(&["services", "packages", "apps"]),
        isolated: text(&["services"]),
        layers: vec![Layer { lower: "packages".to_string(), upper: text(&["services", "apps"]) }],
        test_paths: text(&["packages/harness/"]),
        roots: text(roots),
        ..GraphConfig::default()
    }
}

#[test]
fn scope_test_and_island_rules_come_from_the_config() {
    let cfg = walled(&[]);
    assert!(cfg.in_scope("services/a/lib/x.ts"));
    assert!(cfg.in_scope("services/a/lib/x.cjs"));
    for out in [
        "services/a/lib/x.test.ts",
        "services/a/lib/x.test-util.ts",
        "services/a/test/helpers.ts",
        "packages/ui/fixtures/bad/y.tsx",
        "packages/ui/types.d.ts",
        "tools/graph/cli.ts",
    ] {
        assert!(!cfg.in_scope(out), "{out}");
    }
    for side in ["apps/z.test.tsx", "packages/a/x.drill.ts", "packages/a/x.spec.mts", "packages/harness/engine.ts"] {
        assert!(cfg.is_test_side(side), "{side}");
    }
    assert_eq!(cfg.island_of("services/alpha/x.ts"), Some(("services", "alpha")));
    assert_eq!(cfg.island_of("services/fixtures/cross/x.ts"), None);
    assert_eq!(cfg.island_of("packages/alpha/x.ts"), None);

    let open = GraphConfig::default();
    assert!(
        open.in_scope("anything/x.js") && open.in_scope("x.ts") && !open.is_test_side("packages/harness/engine.ts")
    );
    assert_eq!(open.island_of("services/alpha/x.ts"), None);
    assert!(is_source("a.jsx") && !is_source("a.d.mts") && !is_source("a.json") && !is_source("ts"));
    assert!(is_test_file("a.test.js") && !is_test_file("test.ts"));
}

#[test]
fn a_config_reads_every_key_and_refuses_what_it_does_not_know() -> Result<(), String> {
    let cfg = GraphConfig::parse(
        r#"{"scope":["src"],"isolated":["services"],"layers":[{"lower":"packages","upper":["apps"]}],"testPaths":["qa/"],
            "impactRoots":["src"],"roots":["src/main.ts"],"heldCycles":["src/a.ts"],"maxUnused":3}"#,
    )?;
    assert_eq!((cfg.scope.len(), cfg.layers.len(), cfg.max_unused), (1, 1, Some(3)));
    assert_eq!(GraphConfig::parse("{}")?, GraphConfig::default());
    for (bad, why) in [
        (r#"{"isolate":["a"]}"#, "unknown key \"isolate\""),
        (r#"{"scope":"src"}"#, "\"scope\" must be a list of strings"),
        (r#"{"scope":[1]}"#, "\"scope\" must be a list of strings"),
        (r#"{"layers":[{"lower":"a"}]}"#, "\"layers\" must be"),
        (r#"{"maxUnused":-1}"#, "\"maxUnused\" must be"),
        (r#"{"maxUnused":1.5}"#, "\"maxUnused\" must be"),
        ("[]", "must be a JSON object"),
    ] {
        let got = GraphConfig::parse(bad).err().unwrap_or_default();
        assert!(got.contains(why), "{bad}: {got}");
    }
    Ok(())
}

#[test]
fn a_plain_javascript_repository_needs_no_config() -> Result<(), String> {
    let dir = temp_dir("plain")?;
    write_files(
        &dir,
        &[
            (
                "package.json",
                r#"{"name":"plain","main":"./index.js","bin":{"p":"cli.mjs"},"exports":{"./x/*":"./x/*.js"}}"#,
            ),
            ("index.js", "const a = require('./lib/a');\nmodule.exports = a;\n"),
            ("cli.mjs", "import './lib/b.js';\n"),
            ("lib/a.js", "exports.a = 1;\n"),
            ("lib/b.ts", "export const b = 1;\n"),
            ("lib/dead.cjs", "module.exports = 1;\n"),
            ("test/a.test.js", "require('../lib/a.js'); require('../lib/gone');\n"),
        ],
    )?;
    let report = run_wire_graph(&dir, 2, &GraphConfig::default())?;
    assert_eq!(report.prod_roots, ["cli.mjs", "index.js"]);
    assert_eq!(report.classes.get("lib/a.js"), Some(&FileClass::ReachableFromProd));
    assert_eq!(report.classes.get("lib/b.ts"), Some(&FileClass::ReachableFromProd));
    assert_eq!(report.test_only, ["lib/dead.cjs"]);
    let impact = build_impact_graph_disk(&dir, 2, &GraphConfig::default())?;
    assert_eq!(impact.importers.get("lib/a.js").map(Vec::len), Some(2));
    assert_eq!(impact.tests, ["test/a.test.js"]);
    assert_eq!(impact.slices, [".", "lib", "test"]);

    fs::remove_file(dir.join("package.json")).map_err(|e| e.to_string())?;
    let err = run_wire_graph(&dir, 2, &GraphConfig::default()).err().unwrap_or_default();
    assert!(err.contains("no production root"), "got: {err}");
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn wire_graph_catches_cycles_walls_untested_and_type_only() -> Result<(), String> {
    let mut files = BTreeMap::new();
    files.insert("services/alpha/bin/alpha.ts".to_string(), "import './a.ts';\n".to_string());
    files.insert(
        "services/alpha/bin/a.ts".to_string(),
        "import './b.ts';\nimport type { T } from './t.ts';\nexport type X = T;\n".to_string(),
    );
    files
        .insert("services/alpha/bin/b.ts".to_string(), "import './a.ts';\nimport '../beta_not_real.ts';\n".to_string());
    files.insert("services/alpha/bin/t.ts".to_string(), "export type T = string;\n".to_string());
    files.insert(
        "services/beta/bin/beta.ts".to_string(),
        "import '../../alpha/bin/a.ts';\nexport const me = new URL('./beta.ts', import.meta.url);\n".to_string(),
    );
    files.insert("packages/shared/up.ts".to_string(), "import '../../services/beta/bin/beta.ts';\n".to_string());

    let g = build_wire_graph_memory(&files)?;
    let file_set: HashSet<&str> = files.keys().map(String::as_str).collect();
    let roots = ["services/alpha/bin/alpha.ts", "services/beta/bin/beta.ts"];
    let mut cfg = walled(&roots);
    let report = check_wiring(&file_set, &g, &cfg, "", files.len());

    assert_eq!(report.classes.get("services/alpha/bin/t.ts"), Some(&FileClass::TypeOnlyReachable));
    assert_eq!(report.classes.get("services/alpha/bin/a.ts"), Some(&FileClass::ReachableFromProd));
    assert_eq!(
        report.cycles,
        vec![vec![
            "services/alpha/bin/a.ts".to_string(),
            "services/alpha/bin/b.ts".to_string(),
            "services/alpha/bin/a.ts".to_string(),
        ]]
    );
    assert!(report.walls.iter().any(|w| w.rule == "ISOLATION_VIOLATION" && w.from == "services/beta/bin/beta.ts"));
    assert!(report.walls.iter().any(|w| w.rule == "LAYER_VIOLATION" && w.from == "packages/shared/up.ts"));
    assert_eq!(report.untested_slices, vec!["services/alpha".to_string(), "services/beta".to_string()]);
    assert!(
        report.broken_imports.iter().any(|b| b.from == "services/alpha/bin/b.ts" && b.spec == "../beta_not_real.ts")
    );

    assert_eq!(report.test_only, vec!["packages/shared/up.ts".to_string()]);
    cfg.max_unused = Some(0);
    assert!(
        check_wiring(&file_set, &g, &cfg, "", files.len()).failures.iter().any(|f| f.starts_with("UNUSED 1 files"))
    );
    let run = r#"{"scripts":{"up":"node packages/shared/up.ts"}}"#;
    assert!(check_wiring(&file_set, &g, &cfg, run, files.len()).test_only.is_empty());
    cfg.held_cycles = vec!["services/alpha/bin/a.ts".to_string(), "services/alpha/bin/b.ts".to_string()];
    assert!(check_wiring(&file_set, &g, &cfg, "", files.len()).cycles.is_empty());
    let open = GraphConfig::from_roots(roots.iter().map(|r| r.to_string()).collect());
    assert!(check_wiring(&file_set, &g, &open, "", files.len()).walls.is_empty(), "no wall without a config");
    Ok(())
}

#[test]
fn determinism_one_thread_equals_multi_thread() -> Result<(), String> {
    let dir = temp_dir("determinism")?;
    let mut entries: Vec<(String, String)> = vec![
        ("gates.local.json".to_string(), r#"{"layout":{"slices":["packages/*","services/*"]}}"#.to_string()),
        ("packages/core/package.json".to_string(), r#"{"name":"@acme/core","exports":{".":"./index.ts"}}"#.to_string()),
        ("packages/core/index.ts".to_string(), "export * from './math.ts';\n".to_string()),
        ("packages/core/math.ts".to_string(), "export const add = (a: number, b: number) => a + b;\n".to_string()),
        ("packages/core/math.test.ts".to_string(), "import { add } from './math.ts';\nvoid add;\n".to_string()),
    ];
    for i in 0..200 {
        let next = (i + 1) % 200;
        let path = format!("services/p{}/m{i}.ts", i % 4);
        let body = if i % 5 == 0 {
            format!("import {{ add }} from '@acme/core';\nimport './m{next}.ts';\nexport const v{i} = add({i}, 1);\n")
        } else {
            format!("import {{ add }} from '@acme/core';\nexport const v{i} = add({i}, 2);\n")
        };
        entries.push((path, body));
    }
    let refs: Vec<(&str, &str)> = entries.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    write_files(&dir, &refs)?;

    let cfg = walled(&["services/p0/m0.ts"]);
    let w1 = run_wire_graph(&dir, 1, &cfg)?.to_json();
    let w8 = run_wire_graph(&dir, 8, &cfg)?.to_json();
    assert_eq!(w1, w8);

    let i1 = build_impact_graph_disk(&dir, 1, &cfg)?.to_json();
    let i8 = build_impact_graph_disk(&dir, 8, &cfg)?.to_json();
    assert_eq!(i1, i8);

    let s1 = format_scan_imports_json(&scan_imports_repo(&dir, 1)?);
    let s8 = format_scan_imports_json(&scan_imports_repo(&dir, 8)?);
    assert_eq!(s1, s8);

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn json_roundtrip_and_escapes() -> Result<(), String> {
    let val = parse_json(r#"{"a":1,"b":"hi\n\"world\"\u0041\uD83D\uDE00","c":[true,false,null]}"#)?;
    assert_eq!(val.get("b").and_then(Json::as_str), Some("hi\n\"world\"A\u{1F600}"));
    assert!(parse_json("{bad").is_err());
    assert!(parse_json(&"[".repeat(200)).is_err());
    Ok(())
}

#[test]
fn src_has_no_unwrap_expect_or_panic() -> Result<(), String> {
    let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut visited = 0usize;
    for entry in fs::read_dir(&src_dir).map_err(|e| format!("read_dir: {e}"))? {
        let path = entry.map_err(|e| format!("entry: {e}"))?.path();
        if path.extension().and_then(|s| s.to_str()) != Some("rs") {
            continue;
        }
        visited += 1;
        let text = fs::read_to_string(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
        for forbidden in [".unwrap(", ".expect(", "panic!("] {
            assert!(!text.contains(forbidden), "{} contains forbidden pattern `{forbidden}`", path.display());
        }
    }
    assert!(visited >= 8, "expected at least 8 source files, found {visited}");
    Ok(())
}
