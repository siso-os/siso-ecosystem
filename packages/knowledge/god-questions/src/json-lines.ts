import { parseJson } from '../../../contract/contract.api.ts';
// One JSON document, or JSON lines (one value per line). A parse failure names the line.
export function jsonOrLines(text: string): unknown {
  try { return parseJson(text); } catch (whole) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) throw whole;
    return lines.map((l, i) => { try { return parseJson(l); } catch { throw new Error(`line ${i + 1}: invalid JSON`); } });
  }
}
