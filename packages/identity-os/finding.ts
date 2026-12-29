// One shape for every identity finding, and the runner that tries planted attacks on your own code.
export interface Finding {
  readonly rule: string;
  /** Where it is: a dotted path into the input, an event, or a `file:line`. */
  readonly at: string;
  readonly message: string;
  readonly fix: string;
}

export const finding = (rule: string, at: string, message: string, fix: string): Finding => ({ rule, at, message, fix });

/** One thing to try on an implementation: `honest` ones must be accepted, attacks must be refused. */
export interface Probe<T> {
  readonly rule: string;
  readonly what: string;
  readonly honest: boolean;
  readonly input: T;
}

/** Runs probes in order. Refusing an attack by throwing is fine; refusing an honest request in any way is a finding. */
export function tryProbes<T>(probes: readonly Probe<T>[], accepts: (input: T) => boolean): Finding[] {
  const out: Finding[] = [];
  for (const p of probes) {
    let took: boolean,
      why = 'it was refused';
    try {
      took = accepts(p.input);
    } catch (e) {
      took = false;
      why = `it threw: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (p.honest && !took)
      out.push(
        finding(p.rule, 'probe', `an honest case failed (${p.what}): ${why}`, 'Accept this case, or the code locks real people out.'),
      );
    if (!p.honest && took) out.push(finding(p.rule, 'probe', `an attack got through: ${p.what}`, 'Refuse this case.'));
  }
  return out;
}
