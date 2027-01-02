// Shared by the four flywheel CLIs: JSON reads and the tree helpers (hashing, globs, walks live in truth/lib/inputs.ts).
import { readJsonOrNull } from '../../../contract/contract.api.ts';

export { inputsSha, matchesAny, sha256, walk } from '../../../truth/index.ts';
export type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Parsed JSON, or undefined when the file is missing or not JSON (any other read error propagates). */
export const readJson = (file: string): unknown => readJsonOrNull(file) ?? undefined;
