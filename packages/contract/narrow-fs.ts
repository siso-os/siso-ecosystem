import { existsSync, readFileSync } from 'node:fs';
import { parseJson } from './json.ts';

/** The parsed file, or null when it is missing or not JSON (any other read error propagates). */
export function readJsonOrNull(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return parseJson(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
