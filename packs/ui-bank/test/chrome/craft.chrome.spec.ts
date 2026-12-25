// A WCAG-passing gray still fails APCA. Each remaining defect has a clean control on the same page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCrucible } from "../../bin/run-crucible.ts";

test("real Chrome detects scattered guides, weak APCA, proportional digits and filler", { timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "craft-"));
  try {
    const rails = Array.from({ length: 9 }, (_, i) => `<section style="margin-left:${i * 6}px">Line</section>`).join("");
    await writeFile(join(dir, "craft.html"), `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Craft</title><body style="background:white;color:black;font:16px system-ui">
    ${rails}<p style="color:rgba(0,0,0,.54)">Weak ink</p>
    <table><tr><td>$12.90</td><td style="font-variant-numeric:tabular-nums">$33.00</td></tr></table>
    <h2>Welcome to your Dashboard</h2><button data-primary>Save all of these changes</button></body></html>`);
    const { runs } = await runCrucible(dir, join(dir, "proof"));
    assert.equal(runs.length, 6);
    for (const { metrics: m, evidence: e, failures } of runs) {
      assert.equal(e.loadError, null);
      assert.equal(m.contrastFailures, 0);
      assert.equal(m.apcaFailures, 1);
      assert.match(e.apca?.[0] ?? "", /Weak ink/);
      assert.equal(m.tabularFailures, 1);
      assert.match(e.tabular?.[0] ?? "", /12\.90/);
      assert.equal(m.copyFailures, 2);
      assert.equal(m.verticalRails, 9);
      assert.equal(failures.length, 4);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
