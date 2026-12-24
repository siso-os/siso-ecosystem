// Which TypeScript 7 compiler a repo has. Version 7 is installed as @typescript/native, because `typescript` stays 6 for the
// code that calls its JavaScript API. A repo that has not moved yet has only `tsgo`, and what the kit ships still runs it.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const NATIVE_TSC = 'node_modules/@typescript/native/bin/tsc';
const PREVIEW_TSC = 'node_modules/.bin/tsgo';

/** The compiler of the first root that has one, or null: a repo's own wins over a later root's newer one. */
export const nativeTsc = (...roots: readonly string[]): string | null =>
  roots.flatMap((root) => [join(root, PREVIEW_TSC), join(root, NATIVE_TSC)]).find((path) => existsSync(path)) ?? null;
