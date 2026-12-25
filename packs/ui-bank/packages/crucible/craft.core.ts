/** Count distinct vertical guides, anchored at the first edge so a chain of near hits cannot hide drift. */
export function verticalRails(left: readonly number[]): number {
  let anchor = -Infinity, count = 0;
  for (const x of left.toSorted((a, b) => a - b)) {
    if (x - anchor > 2) { anchor = x; count++; }
  }
  return count;
}

export type InkBox = { left: number; top: number; right: number; bottom: number };
export type Balance = { inkRatio: number; quadrantBalance: number };

/** Union of visible text and control boxes on a fixed grid. One-cell smoothing keeps empty quadrants finite. */
export function inkBalance(boxes: readonly InkBox[], width: number, height: number): Balance {
  if (!(width > 0 && height > 0)) throw new Error("Invalid viewport");
  const grid = new Uint8Array(64 * 64);
  for (const box of boxes) {
    const x0 = Math.max(0, Math.floor(box.left * 64 / width)), x1 = Math.min(64, Math.ceil(box.right * 64 / width));
    const y0 = Math.max(0, Math.floor(box.top * 64 / height)), y1 = Math.min(64, Math.ceil(box.bottom * 64 / height));
    if (x1 <= x0) continue;
    for (let y = y0; y < y1; y++) grid.fill(1, y * 64 + x0, y * 64 + x1);
  }
  const quadrants = [0, 1, 2, 3].map((q) => grid.reduce((n, v, i) =>
    n + (Math.floor(i / 2048) * 2 + Math.floor(i % 64 / 32) === q ? v : 0), 0));
  return {
    inkRatio: quadrants.reduce((a, b) => a + b, 0) / grid.length,
    quadrantBalance: Math.round(100 * (Math.max(...quadrants) + 1) / (Math.min(...quadrants) + 1)) / 100,
  };
}

export function lintMicrocopy(text: string, primary = false): string[] {
  const copy = text.trim().replace(/\s+/g, " ");
  const issues: string[] = [];
  if (/\b(?:welcome to (?:your |the )?dashboard|streamlined hub|leverage your|overview of your)\b/i.test(copy)) issues.push("generic filler");
  if (/\b(?:click here(?: to)?|tap here to|go ahead and|please click|in order to|get started now)\b/i.test(copy)) issues.push("redundant CTA");
  if (primary && copy.split(" ").length > 4) issues.push("primary action exceeds four words");
  return issues;
}

export type CraftMetrics = Balance & { verticalRails: number; apcaFailures: number; tabularFailures: number; copyFailures: number };
export type CraftEvidence = { apca: string[]; tabular: string[]; copy: string[] };
