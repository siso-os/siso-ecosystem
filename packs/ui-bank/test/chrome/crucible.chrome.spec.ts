// REAL Chrome (headless Google Chrome over raw CDP). Run by `npm run crucible:examples`, not by `npm test`.
// The crucible's teeth: planted defects fail on their own axis and nothing else; clean pages pass.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../packages/shared/index.ts";
import { verifyReceipt } from "../../packages/crucible/index.ts";
import { runCrucible } from "../../bin/run-crucible.ts";

const FIXTURES = fileURLToPath(new URL("../../packages/crucible/fixtures/", import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let OUT = "";

test("REAL CHROME: clean fixture PASSES at 390/768/1440 x light/dark; planted broken fixture FAILS on every planted defect", { timeout: 180_000 },
  async (t) => {
  OUT = await mkdtemp(join(tmpdir(), "crucible-controls-"));
  const { receipt, receiptPath, runs } = await runCrucible(FIXTURES, OUT);
  t.diagnostic(`browser ${receipt.browser}`);
  for (const run of runs) {
    const m = run.metrics;
    t.diagnostic(`${run.pass ? "PASS" : "FAIL"} ${run.page}@${run.viewport}/${run.theme ?? "light"} overflow=${m.horizontalOverflowPx} brokenImg=${
      m.brokenImages ?? 0} console=${m.consoleErrors} page=${m.pageErrors} clipped=${m.clippedInteractiveCount} aria=${m.ariaMissingLabels} contrast=${
        m.contrastFailures} tab=${m.keyboardReachableCount}/${m.interactiveCount} render=${m.renderMs}ms`);
  }
  assert.match(receipt.browser, /Chrome|Chromium/);
  assert.deepEqual(receipt.viewports, ["390x844", "768x1024", "1440x900"]);
  assert.deepEqual(receipt.themes, ["light", "dark"]);
  assert.deepEqual(
    runs.map((r) => `${r.page}@${r.viewport}/${r.theme}`),
    [
      "broken.html@390/light", "broken.html@390/dark",
      "broken.html@768/light", "broken.html@768/dark",
      "broken.html@1440/light", "broken.html@1440/dark",
      "clean.html@390/light", "clean.html@390/dark",
      "clean.html@768/light", "clean.html@768/dark",
      "clean.html@1440/light", "clean.html@1440/dark",
    ],
  );

  for (const run of runs.filter((r) => r.page === "clean.html")) {
    assert.deepEqual(run.failures, [], `clean@${run.viewport}/${run.theme}`);
    assert.equal(run.metrics.horizontalOverflowPx, 0);
    assert.equal(run.metrics.brokenImages, 0);
    assert.equal(run.metrics.keyboardReachableCount, 4, "Tab reaches the search box, button and both links");
    assert.equal(typeof run.metrics.renderMs, "number");
  }
  const broken390 = runs.find((r) => r.page === "broken.html" && r.viewport === "390" && r.theme === "light");
  assert.ok(broken390);
  assert.equal(broken390.pass, false);
  assert.ok(broken390.metrics.horizontalOverflowPx > 500, `overflow ${broken390.metrics.horizontalOverflowPx}`);
  assert.equal(broken390.metrics.brokenImages, 1);
  assert.equal(broken390.metrics.consoleErrors, 1);
  assert.match(broken390.evidence.consoleErrors[0] ?? "", /planted console error/);
  assert.equal(broken390.metrics.pageErrors, 1);
  assert.match(broken390.evidence.pageErrors[0] ?? "", /planted uncaught exception/);
  assert.equal(broken390.metrics.clippedInteractiveCount, 3, broken390.evidence.clipped.join(" | "));
  assert.ok(broken390.evidence.clipped.some((c) => c.includes("outside x")));
  assert.ok(broken390.evidence.clipped.some((c) => c.startsWith("button \"Hidden sort\" inside visually-hidden")));
  assert.ok(broken390.evidence.clipped.some((c) => c.startsWith("button \"Cut off\" clipped by div")));
  assert.equal(broken390.metrics.ariaMissingLabels, 1);
  assert.equal(broken390.metrics.contrastFailures, 1);
  const broken768 = runs.find((r) => r.page === "broken.html" && r.viewport === "768" && r.theme === "dark");
  assert.ok(broken768 && !broken768.pass);
  assert.ok(broken768.metrics.horizontalOverflowPx > 100, "900px banner overflows 768px tablet");
  assert.equal(broken768.metrics.brokenImages, 1);
  assert.equal(runs.find((r) => r.page === "broken.html" && r.viewport === "1440" && r.theme === "light")?.pass, false);
  assert.equal(receipt.pass, false);

  // Screenshots are real PNGs and the receipt's hashes are theirs.
  for (const run of runs) {
    assert.ok(run.screenshot);
    const png = await readFile(join(OUT, `${run.page.replace(".html", "")}-${run.viewport}-${run.theme}.png`));
    assert.deepEqual(png.subarray(0, 8), PNG_MAGIC);
    assert.equal(png.readUInt32BE(16), Number(run.viewport), "PNG width equals the viewport width");
    assert.equal(sha256Hex(png), run.screenshot.sha256);
  }
  const onDisk: unknown = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(verifyReceipt(onDisk), true, "the receipt on disk verifies");
  assert.equal(verifyReceipt({ ...(typeof onDisk === "object" && onDisk !== null ? onDisk : {}), pass: true }), false, "flipping pass breaks the seal");
  await rm(OUT, { recursive: true, force: true });
});

test("REAL CHROME: teeth — a single planted defect (incl. tablet overflow, dark theme, brokenImages) fails on exactly that axis", { timeout: 180_000 },
  async () => {
  const dir = await mkdtemp(join(tmpdir(), "crucible-teeth-"));
  const out = join(dir, ".out");
  const VALID_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const page = (body: string, script = "", extraStyle = "") =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>t</title>` +
      `<style>body{margin:0;font:16px system-ui;color:#111;background:#fff}${extraStyle}</style></head><body><main><button>Go</button>${body}</main>${
        script}</body></html>`;
  try {
    await writeFile(join(dir, "overflow-only.html"), page(`<div style="width:800px;height:10px"></div>`));
    await writeFile(join(dir, "console-only.html"), page("", `<script>console.error("only this")</script>`));
    await writeFile(join(dir, "zero-size-only.html"), page(`<button style="width:0;height:0;padding:0;border:0;overflow:hidden">x</button>`));
    await writeFile(join(dir, "broken-image-only.html"), page(`<img src="${VALID_PNG}" alt="Ok" width="8" height="8"><img src="data:image/png;base64,
      AAAA" alt="Broken" width="8" height="8">`));
    await writeFile(join(dir, "valid-image-clean.html"), page(`<img src="${VALID_PNG}" alt="Ok" width="8" height="8">`));
    await writeFile(join(dir, "dark-contrast-only.html"), page(`<p>Status text</p>`, "",
      `@media (prefers-color-scheme: dark){body{background:#18181b;color:#27272a}}`));
    const { runs } = await runCrucible(dir, out);
    const axes = (name: string, viewport: "390" | "768" | "1440", theme: "light" | "dark" = "light") =>
      runs.find((r) => r.page === name && r.viewport === viewport && r.theme === theme)?.failures.map((f) => f.split(":")[0]);
    assert.deepEqual(axes("overflow-only.html", "390"), ["horizontalOverflowPx"]);
    assert.deepEqual(axes("overflow-only.html", "768"), ["horizontalOverflowPx"], "800px overflows 768px tablet");
    assert.equal(runs.find((r) => r.page === "overflow-only.html" && r.viewport === "1440" && r.theme === "light")?.pass, true,
      "800px fits 1440px desktop");
    assert.deepEqual(axes("console-only.html", "390"), ["consoleErrors"]);
    assert.deepEqual(axes("zero-size-only.html", "390"), ["clippedInteractiveCount"]);
    assert.deepEqual(axes("broken-image-only.html", "390"), ["brokenImages"]);
    assert.deepEqual(axes("broken-image-only.html", "768", "dark"), ["brokenImages"]);
    for (const run of runs.filter((r) => r.page === "valid-image-clean.html")) {
      assert.equal(run.pass, true, `valid-image-clean@${run.viewport}/${run.theme}: ${run.failures.join("; ")}`);
      assert.equal(run.metrics.brokenImages, 0);
    }
    assert.equal(runs.find((r) => r.page === "dark-contrast-only.html" && r.viewport === "768" && r.theme === "light")?.pass, true,
      "light theme passes contrast");
    const darkFail = axes("dark-contrast-only.html", "768", "dark") ?? [];
    assert.ok(darkFail.includes("contrastFailures"), `dark theme catches contrast failure: ${JSON.stringify(darkFail)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
