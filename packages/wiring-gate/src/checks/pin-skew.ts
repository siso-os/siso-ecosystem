import { isRecord } from '../../../contract/contract.api.ts';
import { capture, expand, integer, json, list, object, optional, read, reject, text, type Issue, type Output } from '../input.ts';

const consumer = object({
  path: text, json_path: optional(text), regex: optional(text), max_drift: optional(integer(0)),
});
const manifest = object({
  latest: text, history: optional(list(text)), max_drift: optional(integer(0)), consumers: list(consumer),
});

// Release counts, newest first. Without a ledger only a single patch line is comparable.
function distance(latest: string, pin: string, history?: string[]) {
  if (pin === latest) return 0;
  if (history) {
    const index = history.indexOf(pin);
    return index < 0 ? null : index;
  }
  const patch = /^(v?\d+\.\d+\.)(\d+)$/;
  const head = patch.exec(latest);
  const current = patch.exec(pin);
  if (!head || !current || head[1] !== current[1]) return null;
  const a = Number(head[2]);
  const b = Number(current[2]);
  return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a > b ? a - b : null;
}

function atPath(content: string, path: string): string {
  let value = json(content);
  for (const key of path.replace(/^\$?\./, '').split('.')) {
    if (!key || !isRecord(value) || !Object.hasOwn(value, key)) throw new Error('missing JSON key at ' + path);
    value = value[key];
  }
  if (typeof value !== 'string' || !value.trim()) throw new Error('expected string pin at ' + path);
  return value;
}

function pins(file: string, spec: Output<typeof consumer>) {
  const content = read(file);
  if (spec.json_path) return [atPath(content, spec.json_path)];
  if (!spec.regex) throw new Error('missing pin selector');
  const body = /\.ya?ml$/i.test(file) ? content.replace(/(^|\s+)#[^\n]*/gm, '$1') : content;
  const values: string[] = [];
  for (const match of body.matchAll(new RegExp(spec.regex, 'gm'))) {
    if (!match[1]?.trim()) throw new Error('expected pin in first capture');
    values.push(match[1]);
  }
  return values;
}

export function checkPins(base: string, input: unknown) {
  const errors: Issue[] = [];
  const observations: { path: string; pin: string; latest: string; lag: number | null; max_drift: number }[] = [];
  if (!manifest(input, 'pins', errors)) return { ok: false, errors, observations };
  const { history, latest } = input;
  if (history && (history[0] !== latest || new Set(history).size !== history.length)) {
    reject(errors, 'pins.history', 'expected unique newest-first history starting with latest');
  }
  for (const spec of input.consumers) {
    if (Boolean(spec.json_path) === Boolean(spec.regex)) {
      reject(errors, spec.path, 'specify exactly one of json_path or regex');
      continue;
    }
    const files = capture(errors, spec.path, () => expand(base, spec.path));
    if (!files) continue;
    const before = observations.length;
    const limit = spec.max_drift ?? input.max_drift ?? 0;
    for (const file of files) {
      const values = capture(errors, file, () => pins(file, spec));
      for (const pin of values ?? []) {
        const lag = distance(latest, pin, history);
        observations.push({ path: file, pin, latest, lag, max_drift: limit });
        if (lag === null) reject(errors, file, 'unknown pin distance, supply ordered history', 'unknown-pin');
        else if (lag > limit) reject(errors, file, `lag ${lag} exceeds ${limit}`, 'pin-skew');
      }
    }
    if (before === observations.length) reject(errors, spec.path, 'no pins found', 'missing-pin');
  }
  return { ok: !errors.length, errors, observations };
}
