// Slice front doors: the files another slice may import. Defaults to `index.ts`, `mod.ts` and `*.api.ts`; a repo can
// set its own list as `frontDoors` in grade.config.json (or gates.config.json). A `.ts` door also admits `.tsx`.
import { posix } from 'node:path';

export const DEFAULT_FRONT_DOORS: readonly string[] = ['index.ts', 'mod.ts', '*.api.ts'];

function globToRegExp(glob: string): RegExp {
  const body = glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${body.replace(/\\\.ts$/, String.raw`\.tsx?`)}$`);
}

/** True when `rel`'s basename matches one of the front-door globs (basename-only, `*` never crosses a `/`). */
export function isFrontDoor(rel: string, doors: readonly string[] = DEFAULT_FRONT_DOORS): boolean {
  const base = posix.basename(rel);
  return doors.some((d) => globToRegExp(d).test(base));
}
