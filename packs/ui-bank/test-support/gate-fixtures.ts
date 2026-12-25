// Bedrock scans TypeScript even under fixtures/. Restore sample extensions only for the UI gate.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

export function gateFixtures(): string {
  const samples = new URL("../packages/gate/fixtures/", import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "ui-gate-samples-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of readdirSync(samples)) {
    copyFileSync(new URL(file, samples), join(dir, file.replace(/\.txt$/, "")));
  }
  return dir;
}
