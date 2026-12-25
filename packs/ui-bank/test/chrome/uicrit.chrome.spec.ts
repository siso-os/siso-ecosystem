// Real Chrome: the in-page collector feeds UIC-01..04 and the saliency proxy. Planted slop must bite, the clean control must not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runPages } from "../../bin/run-crucible.ts";

const SLOP = fileURLToPath(new URL("../../test-support/", import.meta.url));
const CLEAN = fileURLToPath(new URL("../../packages/crucible/fixtures/", import.meta.url));

test("real Chrome catches every planted UICrit and saliency defect and passes the clean control", { timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "uicrit-"));
  try {
    const runs = [...(await runPages(SLOP, ["uicrit-slop.html"], join(dir, "slop"))).runs, ...(await runPages(CLEAN, ["clean.html"], join(dir,
      "clean"))).runs];
    assert.equal(runs.length, 12);
    for (const run of runs) {
      assert.equal(run.evidence.loadError, null);
      const found = new Set((run.evidence.uicrit ?? []).map((line) => line.slice(0, 6)));
      if (run.page === "clean.html") {
        assert.deepEqual(run.evidence.uicrit, [], `clean @${run.viewport}`);
        assert.deepEqual(run.evidence.saliency, [], `clean @${run.viewport}`);
        continue;
      }
      for (const rule of ["UIC-01", "UIC-02", "UIC-03", "UIC-04"]) assert.ok(found.has(rule), `${rule} @${run.viewport}: ${
        JSON.stringify(run.evidence.uicrit)}`);
      assert.match((run.evidence.saliency ?? []).join(" "), /h1@\d+ ranks \d+ of \d+/, `saliency @${run.viewport}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
