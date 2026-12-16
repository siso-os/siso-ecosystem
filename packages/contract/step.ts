// The decision contract: a pure step takes state and input and returns the next state and the effects to run, never
// running them. The shell runs effects and writes one structured log line per effect, keyed by a stable effect id, so
// a replay can match each line to the decision that asked for it.

export interface Step<S, E> {
  readonly state: S;
  readonly effects: readonly E[];
}

export interface EffectLine {
  readonly effect_id: string;
  readonly trace: string;
  readonly seq: number;
  readonly kind: string;
  readonly effect: unknown;
}

/** FNV-1a, 32 bit, as 8 hex digits: a stable id with no I/O and no randomness. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const kindOf = (e: unknown): string =>
  typeof e === 'object' && e !== null && 'kind' in e && typeof e.kind === 'string' ? e.kind : typeof e;

/**
 * One JSON line per effect. The id is derived from the trace, the position and the effect's content, so the same
 * decision always logs the same ids. Pure: the caller supplies the trace and writes the lines.
 */
export function logEffects<E>(step: Step<unknown, E>, trace: string): string[] {
  return step.effects.map((effect, seq) => {
    const body = JSON.stringify(effect) ?? 'undefined';
    const line: EffectLine = { effect_id: `${trace}:${seq}:${fnv1a(body)}`, trace, seq, kind: kindOf(effect), effect };
    return JSON.stringify(line);
  });
}
