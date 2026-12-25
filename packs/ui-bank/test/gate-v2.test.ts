import { test } from "node:test";
import { join } from "node:path";
import { gateFixtures } from "../test-support/gate-fixtures.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { EXAMPLE_APPS, loadExample } from "../bin/build-examples.ts";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { UI_GATE_CAST_SCHEMA, checkBatchTemplates, runGateSelfTest, scanSource } from "../packages/gate/index.ts";
import { emitCss, preset, PRESET_IDS } from "../packages/dna/index.ts";

const rules = (source: string) => scanSource("views/orders.tsx", source).findings.map((f) => f.rule);
for (const [id, planted, clean] of [
  ["UIB-08", ['style={{color:"#abcd"}}', "color: rgb(1 2 3)", "color: hsl(250,50%,25%)"], 'color:var(--dna-accent); <a href="#abc">'],
  ["UIB-09", ["transition: all 120ms", "transition-all", 'transition: "all .1s"'], "transition: transform .1s, opacity .2s"],
  ["UIB-10", [".item:hover {\n font-weight: 700; }", "hover:font-semibold"], ".item:hover { opacity: .8 }"],
  ["UIB-11", ["font-family: Arial, Inter, sans-serif;", 'fontFamily: "Inter, Arial, sans-serif"'], "font-family: var(--ui-font-body)"],
  ["UIB-12", [".order-id { user-select: none; }", "<td style={{ userSelect:'none' }}>42</td>", "onPaste={e => e.preventDefault()}",
    "onCopy={(e) => {\n e.preventDefault() }}"], "button { user-select: none; }"],
  ["UIB-13", ["from-purple-500", "from-indigo-600", ".card {background:linear-gradient(red,blue)}"], "background:var(--ui-surface)"],
  ["UIB-14", ["<EscapeSlot loading={busy} />", '<div data-escape-slot="orders">empty error</div>'], "<EscapeSlot empty={a} loading={b} error={c}/>"],
  ["UIB-15", ['<div style="border-radius:20px;padding:8px"><div style="border-radius:20px"></div></div>',
    "<Card style={{borderRadius:16,padding:12}}>\n<Input style={{borderRadius:10}}/></Card>"],
      "<Card style={{borderRadius:16,padding:12}}><Input style={{borderRadius:4}}/></Card>"],
  ["UIB-16", [".modal { transform: scale(0); }", '<div className="scale-0 opacity-0" />', "initial={{ scale: 0 }}", '<div className="w-[37px]" />',
    '<div className="md:p-[13px] gap-[7.5px]" />', '<p className="kpi-value">{total}</p>', ".revenue { font-size: 2rem; }"],
      '.modal { transform: scale(0.95); } <div className="w-4 scale-95 border-[1px] hover:scale-x-0 max-w-[640px]" /> <p className="kpi-value ' +
        'tabular-nums">{t}</p> <b className="amount ui-num">1</b> .price { font-size: 2rem; font-variant-numeric: tabular-nums; }'],
  ["UIB-17", [".btn { transition-timing-function: linear; }", ".card { transition: transform 180ms linear; }", ".card { transition: opacity 200ms ease; }",
    '<button style={{ transition: "opacity 150ms linear" }}>Go</button>', '<button className="transition-colors ease-linear">Go</button>'],
      '.btn { transition: transform 180ms var(--ease-out); } .card { transition: opacity 150ms var(--ui-easing); } .tab { transition: opacity 150ms ' +
        'ease-out; } .spinner { transition-timing-function: linear; } .progress-bar { transition: width 200ms linear; } <div role="progressbar" ' +
          'className="ease-linear" />'],
  ["UIB-18", ['<button className="opacity-0 group-hover:opacity-100">Edit</button>', '<div className="opacity-0 hover:opacity-100">Actions</div>',
    '<span className={cn("opacity-0", "group-hover/row:opacity-100")}>Copy</span>', ".row-actions { opacity: 0; } .row:hover .row-actions { opacity: 1; }"],
      '<button className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">Edit</button> <button className="opacity-0 hover:opacity-100 ' +
        'focus-visible:opacity-100">Open</button> .act { opacity: 0; } .row:hover .act, .row:focus-within .act { opacity: 1; } .btn:hover { opacity: 0.9; }'],
  ["UIB-19", ['<div className="z-[999]">Tip</div>', '<div className="z-[9999]">Modal</div>', ".toast { z-index: 9999; }",
    ".banner { z-index: 999 !important; }", "<div style={{ zIndex: 9999 }} />"],
      '<div className="z-50">Ok</div> <div className="z-[var(--ui-z-overlay)]">Ok</div> .drawer { z-index: 50; } .skip { z-index: 100; } :root { ' +
        '--ui-z-modal: 1000; }'],
  ["UIB-20", ['<section className="bg-gradient-to-r from-purple-500 to-pink-500" />',
    '<div className="bg-gradient-to-br from-indigo-600 via-purple-600 to-pink-500" />',
      '<header className="bg-gradient-to-r from-indigo-500 to-purple-600" />', '<div className="bg-gradient-to-r from-violet-600 to-fuchsia-500" />',
        ".hero { background: linear-gradient(135deg, #6366f1, #ec4899); }", ".hero { background: linear-gradient(90deg, indigo, pink); }"],
          '<section className="bg-[var(--ui-surface)] text-[var(--ui-ink)]" /> .hero { background: var(--ui-surface); }'],
  ["UIB-21", [
    '<button class="primary">Subscribe</button><button style="color:#cccccc;background:#ffffff">No thanks</button>',
    '<button class="btn-primary">Accept all</button><button class="decline">Decline</button> .decline { opacity: 0.35 }',
    '<Button className="cta">Upgrade</Button><a style={{ fontSize: 9 }}>Not now</a>'.replace("<Button", "<button").replace("</Button>",
      "</button>").replace("<a ", "<button ").replace("</a>", "</button>"),
    '<button className="confirm">Confirm</button><button className="opacity-30">Cancel</button>',
    ':root { --ui-muted: #c8c8c8; --ui-paper: #ffffff; } .cancel { color: var(--ui-muted); background: var(--ui-paper); } <button class="confirm">Yes</' +
      'button><button class="cancel">Cancel</button>',
  ], '<button class="primary">Subscribe</button><button style="color:var(--ui-ink);background:var(--ui-paper)">No thanks</button> :root { --ui-ink: ' +
    '#222222; --ui-paper: #ffffff; } <button class="btn-primary">Accept</button><button class="decline">Decline</button> .decline { opacity: 1; color: ' +
      'var(--ui-ink) } <button class="opacity-30">Archive</button>'],
  ["UIB-22", [
    ".btn:hover { transition: transform 900ms ease-out; }", ".card { transition: opacity 1.2s ease; }",
      '<div className="transition hover:scale-95 duration-1000" />',
    "button { transition: opacity 0s; }", "a:hover { transition-duration: 0ms; }", ".tab:hover { transition-timing-function: steps(4); }",
      '<div className="duration-[800ms]" />',
  ], ".btn { transition: transform 200ms ease-out, opacity 120ms cubic-bezier(0.2, 0.8, 0.2, 1); } .menu { transition: opacity 650ms ease; } @media " +
    "(prefers-reduced-motion: reduce) { .btn:hover { transition-duration: 0ms; } * { transition: none; } } .progress { transition: transform 300ms " +
      "linear; } .a { transition: opacity var(--ui-duration) var(--ui-easing); } motion-reduce:duration-0 duration-200"],
  ["UIB-23", [
    ".panel { transition: width 200ms ease-out; }", ".drawer { transition-property: height, opacity; }",
      "@keyframes slide { from { left: 0; } to { left: 100px; } }", '<div className="transition-[height] duration-200" />',
    "<motion.div animate={{ width: 200, opacity: 1 }} />", ".x { transition: margin-left 150ms, opacity 100ms; }",
  ], ".panel { transition: transform 200ms ease-out, opacity 150ms ease-out; } @keyframes slide { from { transform: translateX(0); } to { transform: " +
    "translateX(100px); } } .w { width: 100px; height: 40px; left: 0 } <motion.div animate={{ x: 200, opacity: 1 }} /> .t { transition: width-hint 1ms; }"],
  ["UIB-24", [
    "<p>Lorem ipsum dolor sit amet</p>",
    "<h1>Unleash the power of billing automation</h1>",
    "<p>Supercharge your agency workflow today</p>",
    "<p>Next-Gen AI-Powered analytics suite</p>",
    "<button>Launch now \u{1F680}</button>",
    "<h2>Active revenue \u{2728}</h2>",
  ], "<h1>Invoice ledger</h1><p>Track settled payments and open approvals.</p><button>Create invoice</button>"],
  ["UIB-25", [
    ".card { box-shadow: 0 0 24px rgba(168, 85, 247, 0.5); }",
    '<div style={{ boxShadow: "0 0 20px var(--ui-accent)" }} />',
    ".badge { filter: drop-shadow(0 0 16px var(--ui-accent)); }",
    '<div className="shadow-lg shadow-purple-500/50" />',
    '<button className="shadow-fuchsia-500" />',
    '<div className="shadow-[0_0_24px_var(--ui-accent)]" />',
  ], '.card { box-shadow: var(--ui-shadow-card); } .focus { box-shadow: 0 0 0 2px var(--ui-accent); } .saved { box-shadow: inset 3px 0 0 ' +
    'var(--ui-positive); } <div className="shadow-sm" />'],
  ["UIB-26", [
    ".hero { height: 100vh; }",
    '<section style={{ height: "100vh" }} />',
    '<main className="h-screen overflow-auto" />',
    '<div className="md:h-screen flex" />',
    '<!doctype html><html lang="en"><head><title>App</title></head><body><main>Hi</main></body></html>',
  ], '.hero { min-height: 100dvh; } .fallback { min-height: 100vh; } <main className="min-h-dvh" /> <!doctype html><html lang="en"><head><meta ' +
    'name="viewport" content="width=device-width,initial-scale=1"><title>App</title></head><body><main>Hi</main></body></html>'],
  ["UIB-27", [
    '<button tabIndex={1}>Save</button>',
    '<a href="#top" tabindex="5">Top</a>',
    '<input tabIndex={99} aria-label="Code" />',
  ], '<button tabIndex={0}>Save</button><main tabindex="-1">Content</main><td tabIndex={active ? 0 : -1} />'],
] as const) {
  test(id + " rejects planted defects and permits the clean counterpart", () => {
    for (const bad of planted) assert.ok(rules(bad).includes(id), bad);
    assert.deepEqual(rules(clean), []);
    assert.deepEqual(rules("/* " + planted[0] + " */"), []);
  });
}

test("gate accepts each generated DNA stylesheet and honours scoped gap receipts", () => {
  for (const id of PRESET_IDS) assert.deepEqual(scanSource("app.css", emitCss(preset(id))).findings, []);
  const result = scanSource("orders.css", "// ui-bank-exception: gap-foo UIB-09 vendor css\n.card {transition: all 1s}");
  assert.equal(result.exceptions[0]?.suppressed[0]?.rule, "UIB-09");
  assert.equal(result.gapInputs.length, 1);
});

test("mixed legacy styles cannot hide TypeScript literals or unrelated slot defects", () => {
  assert.ok(scanSource("palette.ts", 'const c = ["var(--siso-fg)", "#ccc"]').findings.some((f) => f.rule === "UIB-08"));
  assert.ok(rules("export function CustomSlot() { return <p>Empty</p> }").includes("UIB-14"));
  assert.deepEqual(rules('style={{fontFamily: "Inter", fontWeight: 600, padding: 4}}'), []);
});

test("UIB-16 honours signed escape hatches and sealed organ modules", () => {
  const hatched = scanSource("views/orders.tsx", '// ui-bank-exception: gap-foo UIB-16 vendor animation\nconst a = <div className="scale-0" />');
  assert.deepEqual(hatched.findings, []);
  assert.equal(hatched.exceptions[0]?.suppressed[0]?.rule, "UIB-16");
  assert.deepEqual(scanSource("packages/organs/kpi/render.core.ts", '<p class="ui-kpi-value">1</p>').findings, []);
  assert.ok(scanSource("views/kpi.tsx", '<p class="ui-kpi-value">1</p>').findings.some((f) => f.rule === "UIB-16"));
});

test("UIB-17..20 honour signed escape hatches and DNA file exemptions", () => {
  const hatched17 = scanSource("views/orders.tsx", '// ui-bank-exception: gap-foo UIB-17 legacy vendor easing\n.btn { transition: opacity 150ms linear; }');
  assert.deepEqual(hatched17.findings, []);
  assert.equal(hatched17.exceptions[0]?.suppressed[0]?.rule, "UIB-17");
  const hatched18 = scanSource("views/orders.tsx",
    '// ui-bank-exception: gap-foo UIB-18 pointer-only affordance\nconst a = <span className="opacity-0 group-hover:opacity-100" />;');
  assert.deepEqual(hatched18.findings, []);
  assert.equal(hatched18.exceptions[0]?.suppressed[0]?.rule, "UIB-18");
  const hatched19 = scanSource("views/orders.tsx", '// ui-bank-exception: gap-foo UIB-19 vendor portal layer\nconst b = <div className="z-[9999]" />;');
  assert.deepEqual(hatched19.findings, []);
  assert.equal(hatched19.exceptions[0]?.suppressed[0]?.rule, "UIB-19");
  const hatched20 = scanSource("views/orders.tsx",
    '// ui-bank-exception: gap-foo UIB-20 campaign banner\nconst c = <div className="from-violet-600 to-fuchsia-500" />;');
  assert.deepEqual(hatched20.findings, []);
  assert.equal(hatched20.exceptions[0]?.suppressed[0]?.rule, "UIB-20");
  assert.deepEqual(scanSource("tokens.css",
    ".x { transition-timing-function: linear; z-index: 9999; background: linear-gradient(135deg, #6366f1, #ec4899); }").findings, []);
  assert.deepEqual(scanSource("packages/dna/motion.dna.css", ".still { transition: opacity 0ms linear; }").findings, []);
});

test("the craft gate passes project sources and compiled examples, including Agency delivery", () => {
  const root = new URL("../", import.meta.url).pathname;
  const checked = new Set(["UIB-16", "UIB-17", "UIB-18", "UIB-19", "UIB-20", "UIB-21", "UIB-22", "UIB-23", "UIB-24", "UIB-25", "UIB-26", "UIB-27"]);
  const files = ["packages", "examples"].flatMap((dir) => readdirSync(root + dir, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(ts|tsx|css|html)$/.test(name) && !/(^|\/)fixtures\//.test(name) && !/node_modules/.test(name))
    .map((name) => dir + "/" + name));
  assert.ok(files.length > 40, String(files.length));
  for (const dir of ["packages/organs/", "packages/dna/", "packages/compiler/"]) assert.ok(files.some((f) => f.startsWith(dir)), dir);
  for (const file of files) {
    const hits = scanSource(file, readFileSync(root + file, "utf8")).findings.filter((f) => file.startsWith("packages/") || checked.has(f.rule));
    assert.deepEqual(hits.map((f) => f.rule + "@" + f.line + " " + f.message), [], file);
  }
  assert.equal(EXAMPLE_APPS.length, 3);
  for (const app of EXAMPLE_APPS) {
    const { files } = loadExample(app);
    for (const [name, text] of Object.entries(files)) {
      const { findings, sealed } = scanSource(name, text);
      const agencyReact = app === "agency-ops" && name.endsWith(".tsx");
      const hits = findings.filter((f) => agencyReact || checked.has(f.rule) || (app === "agency-ops" && f.rule === "UIB-14"));
      if (agencyReact) assert.ok(sealed, name);
      assert.deepEqual(hits, [], app + "/" + name);
    }
    if (app === "agency-ops") {
      const grid = files["engagements.html"] ?? "", ledger = files["ledger.html"] ?? "";
      assert.match(grid,
        /data-organ-root="record-table"[\s\S]*id="engagements-title"[\s\S]*<table[^>]*role="grid"[^>]*aria-labelledby="engagements-title"/);
      assert.match(ledger, /data-organ-root="ledger-money-view"[\s\S]*<table[^>]*data-entries><caption[^>]*>Entries<\/caption>/);
      assert.match(ledger, /<table[^>]*data-rollup><caption[^>]*>By period<\/caption>/);
      assert.deepEqual([grid, ledger].map((html) => [...html.matchAll(/<table\b/g)].length), [1, 2]);
    }
  }
});

test("UIB-21..23 report the specific trap and honour signed escape hatches", () => {
  const trap = scanSource("consent.html",
    '<button class="primary">Accept all</button><button style="color:#ccc;background:#fff">Decline</button>').findings.find((f) => f.rule === "UIB-21");
  assert.match(trap?.message ?? "", /APCA Lc \d+/);
  assert.match(scanSource("a.css", ".x { transition: opacity 900ms ease-out; }").findings.find((f) => f.rule === "UIB-22")?.message ?? "", /900ms/);
  assert.match(scanSource("a.css", ".x:hover { transition: opacity 0s; }").findings.find((f) => f.rule === "UIB-22")?.message ?? "", /instant/);
  assert.match(scanSource("a.css", ".x { transition: height 100ms ease-out; }").findings.find((f) => f.rule === "UIB-23")?.message ?? "", /height/);
  // A decline beside no confirm is not an asymmetric trap; a lone faint control is left to UIB-05/08.
  assert.deepEqual(scanSource("a.html", '<button style="opacity:.3">Cancel</button>').findings.filter((f) => f.rule === "UIB-21"), []);
  const hatched = scanSource("a.css", "/* ui-bank-exception: gap-foo UIB-23 vendor accordion */\n.x { transition: height 100ms ease-out; }");
  assert.deepEqual(hatched.findings, []);
  assert.equal(hatched.exceptions[0]?.suppressed[0]?.rule, "UIB-23");
});

test("UIB-17 owns raw linear/ease timing; UIB-22 owns only slow, instant and stepped motion", () => {
  const rulesOf = (css: string) => scanSource("a.css", css).findings.map((f) => f.rule);
  assert.deepEqual(rulesOf(".btn:hover { transition: background-color 200ms linear; }"), ["UIB-17"]);
  assert.ok(rulesOf(".tab:hover { transition-timing-function: steps(4); }").includes("UIB-22"));
});

test("UIB-24..27 honour signed escape hatches, DNA exemptions and redirect stubs", () => {
  for (const [rule, source] of [
    ["UIB-24", '// ui-bank-exception: gap-foo UIB-24 specimen preview\nconst p = <p>Lorem ipsum</p>;'],
    ["UIB-25", '// ui-bank-exception: gap-foo UIB-25 showcase card\nconst d = <div className="shadow-purple-500/40" />;'],
    ["UIB-26", '// ui-bank-exception: gap-foo UIB-26 kiosk screen\nconst s = <main className="h-screen" />;'],
    ["UIB-27", '// ui-bank-exception: gap-foo UIB-27 legacy grid\nconst b = <button tabIndex={1}>Go</button>;'],
  ] as const) {
    const result = scanSource("views/orders.tsx", source);
    assert.deepEqual(result.findings, []);
    assert.equal(result.exceptions[0]?.suppressed[0]?.rule, rule);
  }
  assert.deepEqual(scanSource("tokens.css", ".glow { box-shadow: 0 0 24px #a855f7; height: 100vh; }").findings, []);
  assert.deepEqual(scanSource("index.html",
    '<!doctype html><html lang="en"><head><meta http-equiv="refresh" content="0; url=app.html"></head><body></body></html>').findings, []);
});

test("UIB-28 flags missing img alt and unlabelled icon-only buttons without false positives", () => {
  assert.ok(scanSource("views/a.tsx", '<img src="/a.png" />').findings.some((f) => f.rule === "UIB-28"));
  assert.ok(scanSource("views/b.tsx", "<button><svg><path d='M0 0' /></svg></button>").findings.some((f) => f.rule === "UIB-28"));
  assert.deepEqual(scanSource("views/c.tsx", '<img src="/a.png" alt="Logo" /><img src="/dec.png" alt="" />').findings, []);
  assert.deepEqual(scanSource("views/d.tsx", '<img src="/dec.png" aria-hidden="true" /><img {...props} />').findings, []);
  assert.deepEqual(scanSource("views/e.tsx", '<button aria-label="Close"><svg><path d="M0 0" /></svg></button>').findings, []);
  assert.deepEqual(scanSource("views/f.tsx", '<button><svg><path d="M0 0" /></svg> Save</button>').findings, []);
  const hatched = scanSource("views/g.tsx", '// ui-bank-exception: gap-a11y UIB-28 legacy icon slot\nconst b = <button><svg /></button>;');
  assert.deepEqual(hatched.findings, []);
  assert.equal(hatched.exceptions[0]?.suppressed[0]?.rule, "UIB-28");
});

const PACK_ROOT = join(import.meta.dirname, "..");
const GATE_BIN = join(PACK_ROOT, "bin", "siso-ui-gate.ts");
const MCP_BIN = join(PACK_ROOT, "bin", "siso-ui-bank-mcp.ts");

test("siso-ui-gate exposes siso.cast-abi/1 --schema and fail-closed --self-test", () => {
  const report = runGateSelfTest();
  assert.ok(report.ok && report.cleanPassed);
  assert.deepEqual([report.exitCode, report.checked, report.caught], [0, 13, 13]);
  assert.equal(UI_GATE_CAST_SCHEMA.schema, "siso.cast-abi/1");
  assert.equal(UI_GATE_CAST_SCHEMA.rules, "UIB-01..33");
  assert.match(UI_GATE_CAST_SCHEMA.description, /copy, forms/);

  for (const [flag, expected] of [["--schema", UI_GATE_CAST_SCHEMA], ["--self-test", report]] as const) {
    const stdout = execFileSync(process.execPath, [GATE_BIN, flag], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(stdout), expected);
  }
  // package.json bins are executable (0755) so a PATH symlink runs them directly, no `node <abs path>` workaround.
  for (const bin of [GATE_BIN, MCP_BIN]) assert.equal(statSync(bin).mode & 0o111, 0o111, `${bin} is executable`);
  assert.deepEqual(JSON.parse(execFileSync(GATE_BIN, ["--self-test"], { encoding: "utf8" })), report);
});

test("siso-ui-gate supports optional --theme light|dark while preserving backwards-compatible JSON output", () => {
  const cleanFile = join(gateFixtures(), "clean-organ-usage.tsx");
  const withoutTheme: unknown = JSON.parse(execFileSync(process.execPath, [GATE_BIN, cleanFile, "--json"], { encoding: "utf8" }));
  assert.equal(typeof withoutTheme === "object" && withoutTheme !== null && "theme" in withoutTheme, false,
    "omitting --theme keeps legacy JSON keys unchanged");

  for (const theme of ["light", "dark"] as const) {
    const withTheme: unknown = JSON.parse(execFileSync(process.execPath, [GATE_BIN, cleanFile, "--json", "--theme", theme], { encoding: "utf8" }));
    assert.equal(typeof withTheme === "object" && withTheme !== null && "theme" in withTheme ? withTheme.theme : null, theme);
    const text = execFileSync(process.execPath, [GATE_BIN, cleanFile, "--theme", theme], { encoding: "utf8" });
    assert.match(text, new RegExp(`\\[theme=${theme}\\]`));
  }

  assert.throws(
    () => execFileSync(process.execPath, [GATE_BIN, cleanFile, "--theme", "sepia"], { encoding: "utf8", stdio: "pipe" }),
    (err: unknown) => typeof err === "object" && err !== null && "status" in err && err.status === 2,
  );
});

test("UIB-29 and UIB-30 catch raw HTML XSS sinks and unsafe target=_blank without false positives", () => {
  assert.ok(scanSource("views/a.tsx", "<div dangerouslySetInnerHTML={{ __html: x }} />").findings.some((f) => f.rule === "UIB-29"));
  assert.ok(scanSource("views/dom.ts", "el.innerHTML = userHtml;").findings.some((f) => f.rule === "UIB-29"));
  assert.ok(scanSource("views/b.tsx", '<a href="https://example.com" target="_blank">Open</a>').findings.some((f) => f.rule === "UIB-30"));
  assert.deepEqual(scanSource("views/c.tsx", '<a href="https://example.com" target="_blank" rel="noopener noreferrer">Open</a>').findings, []);
  const hatched29 = scanSource("views/d.tsx",
    "// ui-bank-exception: gap-xss UIB-29 sanitized markdown\n<div dangerouslySetInnerHTML={{ __html: clean }} />");
  assert.deepEqual(hatched29.findings, []);
  assert.equal(hatched29.exceptions[0]?.suppressed[0]?.rule, "UIB-29");
  const hatched30 = scanSource("views/e.tsx",
    '// ui-bank-exception: gap-link UIB-30 oauth popup\n<a href="https://auth.example.com" target="_blank">Auth</a>');
  assert.deepEqual(hatched30.findings, []);
  assert.equal(hatched30.exceptions[0]?.suppressed[0]?.rule, "UIB-30");
});

test("UIB-31 catches scaffold placeholder copy and stamped batch HTML template clones without false positives", () => {
  assert.ok(scanSource("views/preview.html", "<article><p>Concept section. Final copy comes from verified facts.</p></article>").findings.some((f) =>
    f.rule === "UIB-31"));
  assert.deepEqual(scanSource("views/real.html",
    "<article><h2>Commercial HVAC Retrofits</h2><p>Licensed mechanical crews serving Ohio since 1998.</p></article>").findings, []);

  const shell = (brand: string) =>
    `<!doctype html><html lang="en"><body><header><nav><a href="#a">${brand}</a><a href="#b">Work</a></nav></header>` +
    `<main><section><h1>${brand}</h1><p>Summary</p><button>Book</button></section>` +
    `<section><article><h2>One</h2><p>A</p></article><article><h2>Two</h2><p>B</p></article>` +
    `<article><h2>Three</h2><p>C</p></article></section></main><footer><p>${brand}</p></footer></body></html>`;
  const distinct =
    '<!doctype html><html lang="en"><body><aside><figure><img src="/x.png" alt="Site" /><figcaption>Proof</figcaption></figure></aside><main><form>' +
      '<fieldset><legend>Quote</legend><label>Scope<input type="text" /></label><select><option>Standard</option></select><textarea></textarea><button ' +
        'type="submit">Send</button></fieldset></form><dl><dt>Lead time</dt><dd>10 days</dd></dl></main></body></html>';

  const batch = checkBatchTemplates([
    { file: "01-alpha.html", source: shell("Alpha") },
    { file: "02-beta.html", source: shell("Beta") },
    { file: "03-custom.html", source: distinct },
  ]);
  assert.equal(batch.length, 1);
  assert.equal(batch[0]?.rule, "UIB-31");
  assert.equal(batch[0]?.file, "02-beta.html");
  assert.match(batch[0]?.message ?? "", /stamped template clone/);
  assert.equal(UI_GATE_CAST_SCHEMA.costUsd, 0);
  assert.ok(UI_GATE_CAST_SCHEMA.flags.some((f) => f.name === "--self-test"));
  assert.ok(UI_GATE_CAST_SCHEMA.flags.some((f) => f.name === "--theme"));
});

test("UIB-32..33 catch bare error codes, long sentences, and unlabelled or non-autofill inputs without false positives", () => {
  // UIB-32: words
  const bare = scanSource("views/err.tsx", "\n<p>ERR_INVALID_REQUEST</p>").findings;
  assert.deepEqual(bare.map((f) => [f.rule, f.line]), [["UIB-32", 2]]);
  assert.ok(scanSource("views/err.tsx", "<span>Error 500</span>").findings.some((f) => f.rule === "UIB-32"));
  const longSentence = "When you open this screen for the first time you should review every single setting carefully before " +
    "you continue to the next page and save your changes forever.";
  assert.deepEqual(scanSource("views/long.tsx", `<p>${longSentence} ${longSentence}</p>`).findings.map((f) => f.rule), ["UIB-32"]);
  const twentyFive = Array.from({ length: 25 }, () => "word").join(" ");
  assert.deepEqual(scanSource("views/ok.tsx", `<p>${twentyFive}.</p>`).findings, []);
  assert.deepEqual(scanSource("views/ok.tsx", `<p>${Array.from({ length: 24 }, () => "word").join(" ")} {userName}.</p>`).findings, []);
  assert.deepEqual(scanSource("views/ok.tsx", "<p>Your invoice is saved. Send it when ready.</p>").findings, []);
  assert.deepEqual(scanSource("views/ok.tsx", "<p>Could not save your invoice. Check your connection and try again.</p>").findings, []);

  // UIB-33: forms
  const badInput = scanSource("views/f.tsx", '<input id="e" type="email" />').findings.filter((f) => f.rule === "UIB-33");
  assert.ok(badInput.length >= 2 && badInput.every((f) => f.suggest.includes("autocomplete")));
  assert.deepEqual(scanSource("views/f.tsx",
    '<label htmlFor="e">Email</label><input id="e" type="email" autoComplete="email" />').findings, []);
  assert.deepEqual(scanSource("views/f.tsx", '<input type="hidden" name="csrf" />').findings, []);
  assert.deepEqual(scanSource("views/f.tsx", '<label>Note<input type="text" /></label>').findings, []);
  assert.deepEqual(scanSource("views/f.tsx", '<Input style={{ borderRadius: 4 }} />').findings, []);
});

test("UIB-20 walks nested linear-gradient brackets in linear time without losing findings", () => {
  // Long enough that a rule which tries every split of the run never comes back: finishing at all is the proof.
  const long = "a".repeat(2_000);
  const nestedLong = `linear-gradient(${long} calc(var(--x)))`;
  assert.deepEqual(scanSource("views/tabs.css", `.tabs { mask-image: ${nestedLong}; }`).findings.filter((f) => f.rule === "UIB-20"), []);

  // Three levels of nested parentheses: clean stays clean, slop stops still fire on the exact line.
  const nestedClean = ".fade { mask-image: linear-gradient(to right, transparent, black calc(100% - clamp(0px, var(--fade-end), 24px))); }";
  assert.deepEqual(scanSource("views/fade.css", nestedClean).findings.filter((f) => f.rule === "UIB-20"), []);
  const nestedSlop = "\n.hero { background: linear-gradient(90deg, color-mix(in oklch, rgb(var(--a, 0)), indigo), pink); }";
  const slopHits = scanSource("views/hero.css", nestedSlop).findings.filter((f) => f.rule === "UIB-20");
  assert.deepEqual(slopHits.map((f) => f.line), [2]);

  // Stopping at the matching closing bracket must not bleed into a following token.
  assert.deepEqual(
    scanSource("views/two.css", ".x { background: linear-gradient(90deg, indigo, white), pink; }").findings.filter((f) => f.rule === "UIB-20"),
    [],
  );

  // A bracket nobody closes ends the walk at the end of the file, and is no finding.
  const unclosed = `.bad { background: linear-gradient(90deg, ${long} calc(var(--x)), indigo, pink`;
  assert.deepEqual(scanSource("views/unclosed.css", unclosed).findings.filter((f) => f.rule === "UIB-20"), []);
});

test("shared JSX tag walk keeps attributes after arrows and templates across UIB-28, UIB-30 and UIB-33", () => {
  // UIB-33: aria-label and autoComplete after arrow callbacks, escaped quotes, and template literals containing `>`.
  assert.deepEqual(
    scanSource("views/a.tsx", '<input value={v} onChange={(e) => setV(e.target.value + "a\\"b")} aria-label={\'Search\'} autoComplete="off" />').findings,
    [],
  );
  assert.deepEqual(
    scanSource("views/b.tsx", '<input onChange={(e) => set(e.target.value)} aria-label={`${a > b ? "Min" : "Max"}`} />').findings,
    [],
  );
  assert.ok(
    scanSource("views/c.tsx", '<input value={v} onChange={(e) => setV(e.target.value)} placeholder="Search" />').findings.some((f) =>
      f.rule === "UIB-33"),
  );
  assert.ok(
    scanSource("views/nested.tsx", '<Modal body={<input type="text" />} />').findings.some((f) => f.rule === "UIB-33"),
  );

  // UIB-30 and UIB-28 after arrow callbacks.
  assert.deepEqual(
    scanSource("views/d.tsx", '<a onClick={() => track()} target="_blank" rel="noopener noreferrer">Docs</a>').findings,
    [],
  );
  assert.ok(
    scanSource("views/e.tsx", '<a onClick={() => track()} target="_blank">Docs</a>').findings.some((f) => f.rule === "UIB-30"),
  );
  assert.deepEqual(
    scanSource("views/f.tsx", '<button onClick={() => close()} aria-label="Close"><svg><path d="M0 0" /></svg></button>').findings,
    [],
  );
  assert.deepEqual(
    scanSource("views/g.tsx", '<img onError={() => fallback()} alt="Logo" src="/a.png" />').findings,
    [],
  );
  assert.ok(
    scanSource("views/h.tsx", '<button onClick={() => close()}><svg><path d="M0 0" /></svg></button>').findings.some((f) => f.rule === "UIB-28"),
  );
});

test("UIB-33 handles dynamic htmlFor, unreachable inputs, prop-supplied ids, and autocomplete=off", () => {
  // Dynamic htmlFor expressions matching input id expressions.
  assert.deepEqual(scanSource("views/a.tsx", '<label htmlFor={id}>Name</label><input id={id} type="text" />').findings, []);
  assert.deepEqual(scanSource("views/b.tsx", '<label htmlFor={`${id}n`}>Name</label><input id={`${id}n`} type="text" />').findings, []);
  assert.ok(
    scanSource("views/c.tsx", '<label htmlFor={`${id}a`}>Name</label><input id={`${id}b`} type="text" />').findings.some((f) =>
      f.rule === "UIB-33"),
  );

  // Unreachable inputs (hidden, aria-hidden="true", type="hidden") need no label; explicit false still checked.
  const unreachableHtml = '<input type=hidden /><input type="file" hidden />' +
    '<input type="email" value={v} readOnly hidden={true} /><input aria-hidden="true" tabIndex={-1} />';
  assert.deepEqual(scanSource("views/d.tsx", unreachableHtml).findings, []);
  assert.ok(scanSource("views/e.tsx", '<input type="text" hidden={false} />').findings.some((f) => f.rule === "UIB-33"));
  assert.ok(scanSource("views/f.tsx", '<input type="text" aria-hidden="false" />').findings.some((f) => f.rule === "UIB-33"));

  // Prop-supplied id is owned by the caller; local useId() or static id without a matching label still fires.
  assert.deepEqual(scanSource("views/g.tsx", 'export function Field({ id }: { id?: string }) { return <input id={id} type="text" />; }').findings,
    []);
  assert.deepEqual(scanSource("views/h.tsx", 'export function Field(props: { id?: string }) { return <input id={props.id} type="text" />; }')
    .findings, []);
  assert.ok(
    scanSource("views/i.tsx", 'export function Bad() { const id = useId(); return <input id={id} type="text" />; }').findings.some((f) =>
      f.rule === "UIB-33"),
  );
  assert.ok(scanSource("views/j.tsx", '<input id="email" type="email" autoComplete="off" />').findings.some((f) => f.rule === "UIB-33"));

  // autoComplete="off" satisfies UIB-33 for entering someone else's contact details.
  assert.deepEqual(scanSource("views/k.tsx", '<input type="email" aria-label="Colleague email" autoComplete="off" />').findings, []);
  assert.ok(scanSource("views/l.tsx", '<input type="email" aria-label="Colleague email" />').findings.some((f) => f.rule === "UIB-33"));
});

test("mask-image, tokenized gradients, data-* attribute selectors, reduced-motion and data-slot avoid false positives", () => {
  // Alpha fade masks are neither hard-coded colours (UIB-05/08) nor decorative gradients (UIB-13).
  const maskCss = ".row { -webkit-mask-image: linear-gradient(to right, transparent, #000 var(--s), transparent); " +
    "mask-image: linear-gradient(to right, transparent, #000 calc(100% - var(--e)), transparent); }";
  assert.deepEqual(scanSource("views/row.css", maskCss).findings, []);

  // Gradients built strictly from var(--...) tokens pass UIB-13; raw or mixed colours still fail.
  const tokenGrad = ".bg { background: linear-gradient(105deg, transparent calc(50% - 0.5px), color-mix(in oklab, var(--sys-action) 10%, var(--bg))); }";
  assert.deepEqual(scanSource("views/bg.css", tokenGrad).findings, []);
  assert.ok(scanSource("views/raw.css", ".bg { background: linear-gradient(90deg, var(--sys-action), red); }").findings.some((f) =>
    f.rule === "UIB-13"));
  assert.ok(scanSource("views/hex.css", ".bg { background: linear-gradient(90deg, var(--sys-action), #ff0000); }").findings.some((f) =>
    f.rule === "UIB-13"));

  // [data-*] HTML attribute selectors do not trip UIB-12; .data-cell still does.
  assert.deepEqual(scanSource("views/grid.css", ".grid[data-drag] { user-select: none; } .label[data-scrub] { user-select: none; }").findings, []);
  assert.ok(scanSource("views/cell.css", ".data-cell { user-select: none; }").findings.some((f) => f.rule === "UIB-12"));

  // UIB-17 ignores reduced-motion overrides and UIB-14 only targets data-escape-slot, not data-slot.
  assert.deepEqual(
    scanSource("views/motion.css", "@media (prefers-reduced-motion: reduce) { .step { transition: opacity 120ms linear; } }").findings,
    [],
  );
  assert.deepEqual(scanSource("views/dialog.tsx", '<div data-slot="dialog-overlay" />').findings, []);
  assert.ok(scanSource("views/escape.tsx", '<div data-escape-slot="orders">empty</div>').findings.some((f) => f.rule === "UIB-14"));

  // UIB-03 ignores template `${...}` interpolation on non-money coordinates while still catching `$${x.toFixed(2)}`.
  assert.deepEqual(scanSource("views/dial.tsx", "const p = `M 60 ${(60 - 0.01).toFixed(2)}`;").findings, []);
  assert.ok(scanSource("views/tag.tsx", "const p = `$${x.toFixed(2)}`;").findings.some((f) => f.rule === "UIB-03"));
});
