// The one JSON door: text in, `unknown` out, so `any` never leaks past a parser. Callers narrow with a parse* function.
import { readFileSync } from 'node:fs';
import { parseJson } from './narrow.ts';

export { parseJson };

export function readJsonFile(path: string): unknown {
  return parseJson(readFileSync(path, 'utf8'));
}
