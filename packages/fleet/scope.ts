// Lauren Tan Inverse Pyramid scope contract (.leaf-scope.json):
// Hard-refuses mega-scopes (>1 deliverable, >12 files, high effort without --one-way-door),
// _data/scratch double-work paths, and overlapping active globs across concurrent leaf worktrees.
import { parseJson } from '../contract/contract.api.ts';

export type EffortLevel = 'low' | 'medium' | 'high';

export interface LeafScope {
  readonly schema: 'siso.leaf-scope/1';
  readonly lane: string;
  readonly branch: string;
  readonly worktree: string;
  readonly deliverables: number;
  readonly maxFiles: number;
  readonly effort: EffortLevel;
  readonly oneWayDoor: boolean;
  readonly ownedGlobs: readonly string[];
  readonly createdAt: string;
}

export interface ScopeViolation {
  readonly code: string;
  readonly message: string;
}

export const MAX_LEAF_DELIVERABLES = 1;
export const MAX_LEAF_FILES = 12;
export const LEAF_SCOPE_FILE = '.leaf-scope.json';

const normalize = (path: string): string => path.replace(/\\/g, '/').replace(/^\.\//, '');
const staticPrefix = (glob: string): string => glob.replace(/[*?[].*$/s, '').replace(/\/+$/, '');

const GLOBSTAR = '::DOUBLE::'; // Preserve the regex marker, dot semantics for ** and one UTF-16 code unit per ?.
const tokenize = (glob: string): string[] => glob.replace(/\*\*/g, GLOBSTAR).match(/::DOUBLE::|./gs) ?? [];
const repeats = (t: string | undefined): boolean => t === '*' || t === GLOBSTAR;
const accepts = (t: string, c: string): boolean => t === c || (t === GLOBSTAR ? /./.test(c) : (t === '*' || t === '?') && c !== '/');

function intersects(a: string, b: string, literalLeft = false): boolean {
  const left = literalLeft ? a.split('') : tokenize(a), right = tokenize(b);
  // Each row holds reachable right offsets. A star can advance empty or stay to consume a shared character.
  let row = new Set([0]);
  for (let i = 0; i <= left.length && row.size > 0; i++) {
    const x = left[i], repeatLeft = !literalLeft && repeats(x), next = new Set<number>();
    for (const j of row) {
      const y = right[j];
      if (x === undefined && y === undefined) return true;
      if (repeatLeft) next.add(j);
      if (repeats(y)) row.add(j + 1);
      if (x !== undefined && y !== undefined && (accepts(y, x) || (!literalLeft && accepts(x, y)))) {
        (repeatLeft ? row : next).add(repeats(y) ? j : j + 1);
      }
    }
    row = next;
  }
  return false;
}

const matchesGlob = (path: string, glob: string): boolean => intersects(normalize(path), normalize(glob), true);
export function matchesAnyGlob(filePath: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchesGlob(filePath, g));
}

export function globsOverlap(a: string, b: string): boolean {
  const na = normalize(a), nb = normalize(b), pa = staticPrefix(na), pb = staticPrefix(nb);
  if (pa === pb || pa === '' || pb === '' || matchesGlob(na, nb) || matchesGlob(nb, na)) return true;
  if ((na.includes('*') && pb.startsWith(`${pa}/`)) || (nb.includes('*') && pa.startsWith(`${pb}/`))) return true;
  return intersects(na, nb);
}

export function validateNewLeafScope(
  candidate: Omit<LeafScope, 'schema' | 'createdAt'>,
  activeScopes: readonly LeafScope[],
): ScopeViolation[] {
  const violations: ScopeViolation[] = [];
  if (candidate.deliverables > MAX_LEAF_DELIVERABLES) {
    violations.push({
      code: 'MEGA_SCOPE_DELIVERABLES',
      message: `deliverables=${candidate.deliverables} exceeds leaf cap ${MAX_LEAF_DELIVERABLES}; split into parallel leaf worktrees`,
    });
  }
  if (candidate.maxFiles > MAX_LEAF_FILES) {
    violations.push({
      code: 'MEGA_SCOPE_FILES',
      message: `maxFiles=${candidate.maxFiles} exceeds leaf cap ${MAX_LEAF_FILES}; split into narrower disjoint leaves`,
    });
  }
  if (candidate.effort === 'high' && !candidate.oneWayDoor) {
    violations.push({
      code: 'HIGH_EFFORT_MECHANICAL',
      message: 'effort=high is refused for mechanical leaf work unless --one-way-door is explicitly set',
    });
  }
  if (candidate.ownedGlobs.length === 0) {
    violations.push({ code: 'EMPTY_SCOPE', message: 'ownedGlobs must contain at least one repo-relative glob' });
  }
  for (const g of candidate.ownedGlobs) {
    if (g.includes('_data/scratch') || g.startsWith('/') || g.includes('..')) {
      violations.push({
        code: 'INVALID_OR_SCRATCH_GLOB',
        message: `glob "${g}" is forbidden (no _data/scratch double-work or paths outside repo)`,
      });
    }
  }
  for (const active of activeScopes) {
    if (active.lane === candidate.lane) {
      violations.push({ code: 'DUPLICATE_LANE', message: `lane "${candidate.lane}" already active at ${active.worktree}` });
    }
    for (const g of candidate.ownedGlobs) {
      for (const ag of active.ownedGlobs) {
        if (globsOverlap(g, ag)) {
          violations.push({
            code: 'OVERLAPPING_SCOPE',
            message: `glob "${g}" overlaps active lane "${active.lane}" glob "${ag}" (${active.worktree})`,
          });
        }
      }
    }
  }
  return violations;
}

export function parseLeafScope(raw: string): LeafScope {
  const v = parseJson(raw);
  if (typeof v !== 'object' || v === null) throw new Error('INVALID_LEAF_SCOPE: not an object');
  const lane: unknown = Reflect.get(v, 'lane');
  const globs: unknown = Reflect.get(v, 'ownedGlobs');
  if (typeof lane !== 'string' || !Array.isArray(globs)) throw new Error('INVALID_LEAF_SCOPE: missing lane/ownedGlobs');
  return v as LeafScope;
}
