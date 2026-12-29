// One shape for every compliance finding, and the reader every config here goes through.
import { shape } from '../contract/contract.api.ts';
import type { Obj, Shape } from '../contract/contract.api.ts';

export interface Finding {
  readonly rule: string;
  /** Where it is: `file:line`, or a dotted path into the config. */
  readonly at: string;
  readonly message: string;
  readonly fix: string;
}

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

/** Reads one object with only known keys; any problem comes back as findings, never as a silent default. */
export function readConfig<T>(
  raw: unknown,
  rule: string,
  keys: readonly string[],
  read: (s: Shape, o: Obj) => T,
): { readonly value: T; readonly findings: readonly Finding[] } {
  const s = shape();
  const value = read(s, s.obj(raw, '', keys));
  return {
    value,
    findings: s.problems.map((p) => ({
      rule,
      at: 'config',
      message: p,
      fix: 'Correct the config; a config with a problem is refused whole.',
    })),
  };
}

/** The objects of an array field. A missing or non-array field is a problem, so an empty audit is always a stated one. */
export function rows<T>(s: Shape, o: Obj, key: string, keys: readonly string[], read: (row: Obj, at: string) => T): T[] {
  const list = o[key];
  if (!Array.isArray(list)) {
    s.problems.push(`${key}: must be a list`);
    return [];
  }
  return list.map((item: unknown, i) => {
    const at = `${key}[${i}].`;
    return read(s.obj(item, at, keys), at);
  });
}

/** A string list that may be left out or empty. */
export const optionalStrings = (s: Shape, o: Obj, key: string, at: string, re: RegExp): readonly string[] => {
  const v = o[key];
  return v === undefined || (Array.isArray(v) && v.length === 0) ? [] : s.strs(o, key, at, re, 1_000);
};

/** One of a closed set of words. */
export function oneOf<T extends string>(s: Shape, o: Obj, key: string, at: string, allowed: readonly [T, ...T[]]): T {
  const found = allowed.find((a) => a === o[key]);
  if (found === undefined) s.problems.push(`${at}${key}: must be one of ${allowed.join(', ')}`);
  return found ?? allowed[0];
}

/** A finding maker with a usual fix, for the rules that share one. */
export const finder =
  (usual: string) =>
  (rule: string, at: string, message: string, fix = usual): Finding => ({ rule, at, message, fix });
