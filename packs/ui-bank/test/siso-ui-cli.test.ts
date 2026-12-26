import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Script } from "node:vm";
import { EXAMPLE_APPS } from "../bin/build-examples.ts";
import { parseJson, isRecord, isList } from "../packages/contract/index.ts";
import { AA_TEXT, LOOK_IDS, PRESET_IDS, contrastRatio, parseHex, preset } from "../packages/dna/index.ts";

const cli = resolve(import.meta.dirname, "../bin/siso-ui.ts");
function fixture(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ui-stranger-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return status === 2 ? result.stderr : result.stdout;
  };
  return { cwd, run, read: (path: string) => readFileSync(join(cwd, path), "utf8") };
}

test("list discovers the shipped examples and presets independently of cwd", t => {
  const { run } = fixture(t);
  assert.deepEqual(parseJson(run(0, "list", "--json")), { examples: EXAMPLE_APPS, looks: [...PRESET_IDS, ...LOOK_IDS] });
  assert.equal(LOOK_IDS.length, 133);
  assert.equal(PRESET_IDS.length, 4);
  const text = run(0, "list");
  for (const id of ["agency-ops", "atelier-os", "clinic-portal", "warm-atelier", "signal-commerce"]) assert.ok(text.includes(id));
});

test("add writes the requested DNA, readable tokens, real screens and local React code", t => {
  const { cwd, run, read } = fixture(t);
  const palettes = ["warm-atelier", "obsidian-studio"] as const;
  const canvases = palettes.map(id => {
    const log = run(0, "add", "agency-ops", "--look", id, "--out", id);
    for (const path of ["index.html", "ledger.html", "Ledger.tsx", "Pulse.tsx", "tokens.css", "runtime/organs/index.ts", "runtime/LICENSE"]) {
      assert.ok(log.split("\n").includes(join(cwd, id, path)), path);
    }
    const css = read(`${id}/tokens.css`);
    const color = (name: string) => parseHex(css.match(new RegExp(`--ui-${name}: (#[a-f0-9]{6});`))?.[1], name);
    assert.equal(color("canvas"), preset(id).colors.canvas);
    for (const [fg, bg] of [["ink", "canvas"], ["muted", "surface"], ["on-accent", "accent"]] as const) {
      assert.ok(contrastRatio(color(fg), color(bg)) >= AA_TEXT, `${fg}/${bg}`);
    }
    assert.ok(read(`${id}/ledger.html`).includes(`--ui-canvas: ${color("canvas")};`));
    const code = read(`${id}/Ledger.tsx`);
    assert.match(code, /export default function LedgerPreview/);
    assert.match(code, /reduceLedger/);
    assert.match(code, /import "\.\/tokens.css"/);
    assert.doesNotMatch(code, /@siso\/ui-bank|siso-ui-bank:sealed|Do not edit/);
    return color("canvas");
  });
  assert.notEqual(canvases[0], canvases[1]);
});

test("add respects formats, rejects unknown selections and protects edits before writing", t => {
  const { cwd, run, read } = fixture(t);
  run(0, "add", "clinic-portal", "--format", "html");
  const names = readdirSync(join(cwd, "siso-ui/clinic-portal"));
  assert.ok(names.includes("visit-intake.html") && names.every(n => /\.(html|css)$/.test(n)));
  run(0, "add", "atelier-os", "--format", "react", "--out", "react");
  assert.ok(read("react/Patrons.tsx").includes("commissionsRows"));
  assert.ok(!existsSync(join(cwd, "react/index.html")));
  writeFileSync(join(cwd, "react/Patrons.tsx"), "local changes");
  assert.match(run(2, "add", "atelier-os", "--out", "react"), /Refusing to overwrite/);
  assert.equal(read("react/Patrons.tsx"), "local changes");
  assert.ok(!existsSync(join(cwd, "react/index.html")));
  run(2, "add", "../agency-ops");
  run(2, "add", "agency-ops", "--look", "missing");
  run(2, "add", "agency-ops", "--format", "jsx");
});

test("showcase embeds all screen variants, matching code and commands in one offline page", t => {
  const { cwd, run, read } = fixture(t);
  run(0, "showcase", "--out", "demo");
  assert.deepEqual(readdirSync(join(cwd, "demo")), ["index.html"]);
  const page = read("demo/index.html");
  assert.match(page, /^<!doctype html>/);
  assert.doesNotMatch(page, /<(?:script|iframe|img)\b[^>]*\bsrc=|<link\b|\bfetch\(/i);
  const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const payload = page.match(/id="variants">([\s\S]*?)<\/script>/)?.[1] ?? "";
  const variants = parseJson(payload);
  assert.ok(isRecord(variants) && isList(variants["themes"]));
  assert.equal(variants["themes"].length, 137);
  // Exercise the embedded script and its change handlers for every selection.
  const result: unknown = new Script(`
    const elements = new Map();
    const document = { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { replaceChildren(first) { this.value = first.value; } });
      return elements.get(id);
    } };
    function Option(title, value) { this.value = value; }
    document.getElementById("variants").textContent = payload;
    document.getElementById("example").value = "agency-ops";
    document.getElementById("look").value = "stripe";
    ${script}
    for (const app of apps) {
      example.value = app.name;
      example.onchange();
      for (const entry of app.screens) {
        screenSelect.value = entry.id;
        screenSelect.onchange();
        for (const theme of themes) {
          lookSelect.value = theme.id;
          lookSelect.onchange();
          if (!preview.srcdoc.includes(theme.css) || !preview.srcdoc.includes('data-dna="' + theme.dna + '"') ||
              !code.textContent.includes('DNA_ID = "' + theme.dna + '"') ||
              command.textContent !== "npx siso-ui add " + app.name + " --look " + theme.id) throw Error(theme.id);
        }
      }
    }
    apps.length;
  `).runInNewContext({ payload });
  assert.equal(result, EXAMPLE_APPS.length);
});

test("registry declares complete shadcn blocks with installable relative targets", t => {
  const { run, read } = fixture(t);
  run(0, "registry", "--out", "r");
  const root = parseJson(read("r/registry.json"));
  assert.ok(isRecord(root) && isList(root["items"]));
  assert.equal(root["$schema"], "https://ui.shadcn.com/schema/registry.json");
  assert.equal(root["name"], "siso-ui");
  assert.match(String(root["homepage"]), /^https:\/\//);
  assert.equal(root["items"].length, EXAMPLE_APPS.length);
  for (const name of EXAMPLE_APPS) {
    const item = parseJson(read(`r/${name}.json`));
    assert.ok(isRecord(item) && isList(item["files"]));
    assert.deepEqual(item, root["items"].find(i => isRecord(i) && i["name"] === name));
    assert.equal(item["$schema"], "https://ui.shadcn.com/schema/registry-item.json");
    assert.equal(item["type"], "registry:block");
    const targets = new Set<string>();
    for (const file of item["files"]) {
      assert.ok(isRecord(file) && typeof file["path"] === "string" && typeof file["content"] === "string");
      const path = file["path"];
      assert.ok(path.startsWith(name + "/") && !path.includes("..") && file["content"].length > 0);
      assert.equal(file["type"], path.endsWith(".tsx") ? "registry:component" : "registry:file");
      assert.equal(file["target"], `@components/siso-ui/${path}`);
      targets.add(path);
    }
    assert.equal(targets.size, item["files"].length);
    assert.ok(targets.has(`${name}/tokens.css`) && targets.has(`${name}/runtime/contract/index.ts`));
    assert.ok([...targets].some(path => path.endsWith(".tsx")));
  }
});

test("check accepts unsealed tables, skips dependencies and reports planted HTML and React bugs", t => {
  const { cwd, run } = fixture(t);
  mkdirSync(join(cwd, "src"));
  mkdirSync(join(cwd, "node_modules"));
  symlinkSync(cwd, join(cwd, "src/loop"), "dir");
  writeFileSync(join(cwd, "node_modules/vendor.html"), "<img>");
  writeFileSync(join(cwd, "src/page.tsx"), "export default () => <table data-slot='table'><tbody /></table>");
  assert.deepEqual(parseJson(run(0, "check", ".", "--json")), { files: 1, findings: [] });
  writeFileSync(join(cwd, "src/image.html"), "<main>\n<img src='logo.svg'>\n</main>");
  writeFileSync(join(cwd, "src/page.tsx"), "export default () => (\n  <button tabIndex={3}>Save</button>\n);");
  const text = run(1, "check", ".");
  assert.match(text, /src\/image\.html:2 \[UIB-28\] image missing alt attribute/);
  assert.match(text, /src\/page\.tsx:2 \[UIB-27\]/);
  const json = parseJson(run(1, "check", ".", "--json"));
  assert.ok(isRecord(json) && isList(json["findings"]));
  assert.equal(json["files"], 2);
  assert.equal(json["findings"].length, 2);
});

test("agency-ops accepts Stripe and dotted look ids", t => {
  const { run, read } = fixture(t);
  run(0, "add", "agency-ops", "--look", "stripe", "--out", "stripe");
  assert.match(read("stripe/ledger.html"), /data-dna="stripe"/);
  assert.match(read("stripe/Ledger.tsx"), /DNA_ID = "stripe"/);
  run(0, "add", "agency-ops", "--look", "linear.app", "--out", "linear");
  assert.match(read("linear/ledger.html"), /data-dna="linear-app"/);
});

test("both check commands ignore brand tokens by default and catch inaccessible controls", t => {
  const { cwd } = fixture(t);
  for (const entry of [[cli, "check"], [resolve(import.meta.dirname, "../bin/siso-ui-check.ts")]]) {
    const check = (status: number, ...args: string[]) => {
      const result = spawnSync(process.execPath, [...entry, ".", ...args], { cwd, encoding: "utf8" });
      assert.equal(result.status, status, result.stdout + result.stderr);
      return result.stdout;
    };
    const file = join(cwd, "card.tsx");
    writeFileSync(file, 'export const Card = () => <button className="bg-indigo-600 text-white" style={{color:"#abcdef"}}>Open</button>');
    assert.equal(check(0), "1 file(s), 0 finding(s)\n");
    assert.match(check(1, "--siso-brand"), /UIB-0[58]/);
    writeFileSync(file, 'export const Card = () => <div onClick={() => open()}><img src="photo.png" /></div>');
    const output = check(1);
    assert.match(output, /UIB-27.*keyboard/);
    assert.match(output, /UIB-28.*alt/);
    writeFileSync(file, 'export const literal = "<img src=x>";\nexport const Card = () => <button>Open</button>;\n');
    assert.equal(check(0), "1 file(s), 0 finding(s)\n");
    const vue = join(cwd, "Panel.vue");
    writeFileSync(vue, '<template><div @click="open">Open</div></template>\n');
    assert.match(check(1), /UIB-27.*keyboard/);
    rmSync(vue);
  }
  const empty = join(cwd, "empty");
  mkdirSync(empty);
  const res = spawnSync(process.execPath, [resolve(import.meta.dirname, "../bin/siso-ui-check.ts"), empty], { cwd, encoding: "utf8" });
  assert.equal(res.status, 2);
});
