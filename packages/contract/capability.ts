// Capability keys come from config, not from one hard-coded shape. Acme's 112 keys mix `area:verb`
// (`agency-chat:view`) and dotted `area.sub.verb` (`voice.consent.self`); the v0.2 kit took only `area:verb` and
// refused 106 of them. A grammar names the separators, the segment shape, the segment count and the role names that
// may never stand in for a capability.
import { err, ok } from './brand.ts';
import type { Brand, Parsed } from './brand.ts';

/** A permission such as `show:go-live` or `creators.read_all`, never a role name. */
export type Capability = Brand<string, 'Capability'>;

export interface CapabilityGrammar {
  /** Characters that split a key into segments, e.g. `[':', '.']`. */
  readonly separators: readonly string[];
  /** Regex source every segment must match in full. */
  readonly segment: string;
  readonly minSegments: number;
  readonly maxSegments: number;
  /** A key that equals one of these (case-insensitive) is a role, refused. */
  readonly roleNames: readonly string[];
  /** May one key use two different separators (`a:b.c`)? Default false. */
  readonly mixedSeparators?: boolean;
}

export const DEFAULT_GRAMMAR: CapabilityGrammar = {
  separators: [':', '.'],
  segment: '[a-z][a-z0-9_-]*',
  minSegments: 2,
  maxSegments: 4,
  roleNames: ['admin', 'owner', 'manager', 'staff', 'superuser', 'root'],
};

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

export function createCapabilityParser(grammar: CapabilityGrammar = DEFAULT_GRAMMAR): (input: unknown) => Parsed<Capability> {
  if (grammar.separators.length === 0) throw new TypeError('capability grammar: at least one separator');
  if (grammar.minSegments < 1 || grammar.maxSegments < grammar.minSegments) throw new TypeError('capability grammar: bad segment counts');
  const segment = new RegExp(`^(?:${grammar.segment})$`);
  const split = new RegExp(`[${grammar.separators.map(escape).join('')}]`);
  const roles = new Set(grammar.roleNames.map((r) => r.toLowerCase()));
  const example = `area${grammar.separators[0]}verb`;
  return (input) => {
    if (typeof input !== 'string') return err(`capability: expected string, got ${typeof input}`);
    const key = input.trim();
    if (key !== input || key === '') return err(`capability: "${input}" must be non-empty with no surrounding space`);
    if (roles.has(key.toLowerCase())) return err(`capability: "${key}" is a role name; name what the code needs, like "${example}"`);
    const parts = key.split(split);
    if (parts.length < grammar.minSegments || parts.length > grammar.maxSegments) {
      return err(`capability: "${key}" has ${parts.length} segment(s); expected ${grammar.minSegments} to ${grammar.maxSegments}, like "${example}"`);
    }
    const bad = parts.find((p) => !segment.test(p));
    if (bad !== undefined) return err(`capability: segment "${bad}" of "${key}" must match ${grammar.segment}`);
    if (!grammar.mixedSeparators) {
      const used = new Set(Array.from(key).filter((c) => grammar.separators.includes(c)));
      if (used.size > 1) return err(`capability: "${key}" mixes separators ${[...used].join(' ')}`);
    }
    return ok(key as Capability);
  };
}
