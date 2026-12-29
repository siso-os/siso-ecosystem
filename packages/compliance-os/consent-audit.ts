// Consent is checked when a message leaves, not when it was queued: someone may have said stop in between.
// The source check wants each send behind a live consent check in the same function. The trace check replays what ran.
import { finder, readConfig, optionalStrings } from './finding.ts';
import type { Finding, SourceFile } from './finding.ts';
import { callsOf, innermost, inside, isWord, readSource } from './source.ts';
import type { Call, Guard, Range, Source } from './source.ts';

export interface ConsentPolicy {
  /** Functions that send, track or share: `sendMessage`, `mailer.send`. */
  readonly sinks: readonly string[];
  /** Functions that read consent now and answer yes or no. */
  readonly liveChecks: readonly string[];
  /** Functions that throw when consent is missing. */
  readonly assertions: readonly string[];
  /** Functions that put work off: queues, sleeps, timers. */
  readonly deferrals: readonly string[];
  /** Whether the checks return promises. An async check without `await` is always truthy. */
  readonly asyncChecks: boolean;
}

const CALL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const find = finder('Read consent again right before the send, in the same function, and stop when it is missing.');

export function parseConsentPolicy(raw: unknown): { readonly value: ConsentPolicy; readonly findings: readonly Finding[] } {
  const read = readConfig(
    raw,
    'consent/config',
    ['sinks', 'liveChecks', 'assertions', 'deferrals', 'asyncChecks'],
    (s, o): ConsentPolicy => ({
      sinks: s.strs(o, 'sinks', '', CALL, 200),
      liveChecks: optionalStrings(s, o, 'liveChecks', '', CALL),
      assertions: optionalStrings(s, o, 'assertions', '', CALL),
      deferrals: [...optionalStrings(s, o, 'deferrals', '', CALL), 'setTimeout', 'setInterval'],
      asyncChecks: s.bool(o, 'asyncChecks', '', true),
    }),
  );
  if (read.value.liveChecks.length + read.value.assertions.length > 0 || read.findings.length > 0) return read;
  return {
    value: read.value,
    findings: [
      find('consent/config', 'config', 'no consent check is named, so no send could pass', 'Name your check in liveChecks or assertions.'),
    ],
  };
}

/** Where the expression that makes a call starts: before its receiver and its `await`. */
function headOf(code: string, at: number): { readonly start: number; readonly awaited: boolean } {
  let start = at;
  while (isWord(code[start - 1]) || code[start - 1] === '.') start--;
  const wait = /(?<![\w$.])await\s+$/.exec(code.slice(Math.max(0, start - 40), start));
  return wait === null ? { start, awaited: false } : { start: start - wait[0].length, awaited: true };
}

type Sense = 'granted' | 'missing' | 'unknown';

/** What a condition is true for: consent granted, or consent missing. `||` weakens the first and `&&` the second. */
function senseOf(source: Source, condition: Range, atom: Range): Sense {
  const before = source.code.slice(condition.start, atom.start),
    after = source.text.slice(atom.end, condition.end);
  const compared = /^[\s)]*(!==?|===?)\s*(true|false|'granted'|"granted")(?![\w$])/.exec(after);
  if (compared === null && /^[\s)]*(?:[!=]==?|[<>?]|\.)/.test(after)) return 'unknown';
  const flips = Number(/!\s*\(?\s*$/.test(before)) + Number(compared?.[1]?.startsWith('!') === true) + Number(compared?.[2] === 'false');
  const sense: Sense = flips % 2 === 0 ? 'granted' : 'missing',
    whole = source.code.slice(condition.start, condition.end);
  return (sense === 'granted' ? /\|\||\?\?/ : /&&|\?\?/).test(whole) ? 'unknown' : sense;
}

/** True when the block or statement `r` always leaves: a return, throw, continue or break that is not itself behind an `if` or a loop. */
const leaves = (source: Source, r: Range): boolean =>
  [...source.code.slice(r.start, r.end).matchAll(/(?<![\w$.])(?:return|throw|continue|break)(?![\w$])/g)].some((m) => {
    const at = r.start + m.index;
    if (at === r.start) return true;
    const behind = source.guards.some(
      (g) => g.start >= r.start && (inside(g.met, at) || (g.otherwise !== null && inside(g.otherwise, at))),
    );
    return !behind && !source.loops.some((l) => l.start > r.start && inside(l, at)) && innermost(source.blocks, at)?.start === r.start;
  });

/** True when `guard`, deciding on `atom`, lets the code at `sink` run only with consent. */
function holds(source: Source, guard: Guard, atom: Range, sink: number): boolean {
  const sense = senseOf(source, guard.condition, atom);
  if (sense === 'granted') return inside(guard.met, sink);
  if (sense !== 'missing') return false;
  if (guard.otherwise !== null && inside(guard.otherwise, sink)) return true;
  const around = innermost(source.blocks, guard.start);
  return sink >= guard.end && (around === null || inside(around, sink)) && leaves(source, guard.met);
}

/** Every use of a check's answer: the call itself, or the const it was kept in. */
function answersOf(source: Source, check: Call, head: number, scope: Range): Range[] {
  const kept = /(?<![\w$])const\s+([\w$]+)\s*(?::[^=;]*)?=\s*$/.exec(source.code.slice(Math.max(0, head - 200), head))?.[1];
  if (kept === undefined) return [{ start: head, end: check.end }];
  const out: Range[] = [];
  for (let at = source.code.indexOf(kept, check.end); at !== -1 && at < scope.end; at = source.code.indexOf(kept, at + kept.length)) {
    if (!isWord(source.code[at - 1]) && source.code[at - 1] !== '.' && !isWord(source.code[at + kept.length]))
      out.push({ start: at, end: at + kept.length });
  }
  return out;
}

function gates(source: Source, check: Call, scope: Range, sink: Call): boolean {
  const head = headOf(source.code, check.start).start,
    send = headOf(source.code, sink.start).start;
  return answersOf(source, check, head, scope).some((atom) => {
    // `(await check()) && send()`: only a plain yes in front of the && counts.
    const statement = source.code.slice(Math.max(scope.start, source.code.lastIndexOf(';', atom.start) + 1), atom.start);
    if (atom.end <= send && /^[\s)]*&&\s*$/.test(source.code.slice(atom.end, send)))
      return !/!\s*\(?\s*$/.test(statement) && !statement.includes('||');
    return source.guards.some((g) => inside(g.condition, atom.start) && holds(source, g, atom, sink.start));
  });
}

const SNAPSHOT = /\.\s*(?:has_?consent|consent(?:ed|_?given|_?granted|_?status)?|opted_?in|opt_?in|is_?subscribed)(?![\w$])(?!\s*\()/i;

/** Judges one send, or returns null when a live check really stands in front of it. */
function judge(
  policy: ConsentPolicy,
  source: Source,
  sink: Call,
  calls: { readonly live: readonly Call[]; readonly asserts: readonly Call[]; readonly deferrals: readonly Call[] },
): readonly [string, string] | null {
  const scope = innermost(source.functions, sink.start) ?? { start: 0, end: source.code.length };
  const near = (c: Call): boolean =>
    c.start < sink.start && innermost(source.functions, c.start) === innermost(source.functions, sink.start);
  const live = calls.live.filter(near),
    asserts = calls.asserts.filter(near);
  let worst: readonly [string, string] | null = null;
  for (const check of [...live, ...asserts]) {
    const asserted = asserts.includes(check),
      around = innermost(source.blocks, check.start);
    if (policy.asyncChecks && !headOf(source.code, check.start).awaited) {
      worst = ['consent/not-awaited', `${check.name} is not awaited, so its promise always counts as yes`];
      continue;
    }
    if (asserted ? around !== null && !inside(around, sink.start) : !gates(source, check, scope, sink)) {
      worst ??= ['consent/unguarded', `the answer of ${check.name} does not stop this send`];
      continue;
    }
    if (calls.deferrals.some((d) => near(d) && d.start > check.start)) {
      worst = ['consent/toctou', `work is put off between ${check.name} and this send, so the answer may be old`];
      continue;
    }
    const loop = innermost(source.loops, sink.start);
    if (loop !== null && !inside(loop, check.start)) {
      worst = ['consent/checked-once-for-many', `${check.name} runs once, before a loop that sends many times`];
      continue;
    }
    return null;
  }
  if (worst !== null) return worst;
  if (SNAPSHOT.test(source.code.slice(scope.start, sink.start)))
    return ['consent/toctou', 'it trusts a consent flag saved earlier, not the live state'];
  if (calls.live.length + calls.asserts.length > 0 && calls.deferrals.length > 0)
    return ['consent/toctou', 'consent is checked where the work is queued, not where it is sent'];
  return ['consent/unchecked', 'nothing checks consent before it'];
}

export function auditConsent(policy: ConsentPolicy, files: readonly SourceFile[]): Finding[] {
  const out: Finding[] = [],
    seen = new Set<string>();
  for (const file of files) {
    const source = readSource(file.path, file.text);
    const all = (names: readonly string[]): Call[] => names.flatMap((n) => callsOf(source, n));
    const calls = { live: all(policy.liveChecks), asserts: all(policy.assertions), deferrals: all(policy.deferrals) };
    for (const sink of all(policy.sinks)) {
      seen.add(sink.name);
      const bad = judge(policy, source, sink, calls);
      if (bad !== null) out.push(find(bad[0], `${file.path}:${source.line(sink.start)}`, `${sink.name}: ${bad[1]}`));
    }
  }
  for (const name of policy.sinks)
    if (!seen.has(name))
      out.push(
        find(
          'consent/sink-not-found',
          name,
          'no file read here calls it, so nothing about it was checked',
          'Correct the name, or pass the files that send.',
        ),
      );
  return out;
}

export type ConsentEvent =
  | { readonly type: 'grant'; readonly atMs: number; readonly person: string; readonly purpose: string }
  | { readonly type: 'withdraw'; readonly atMs: number; readonly person: string; readonly purpose: string }
  | {
      readonly type: 'check';
      readonly atMs: number;
      readonly person: string;
      readonly purpose: string;
      readonly job: string;
      readonly granted: boolean;
    }
  | {
      readonly type: 'dequeue' | 'dispatch';
      readonly atMs: number;
      readonly person: string;
      readonly purpose: string;
      readonly job: string;
    };

/** Replays a run in order: each dispatch needs consent in force at that moment, and a check made after the job was picked up. */
export function verifyConsentTrace(events: readonly ConsentEvent[]): Finding[] {
  const out: Finding[] = [],
    granted = new Set<string>(),
    checked = new Map<string, boolean>();
  let last = -Infinity;
  for (const [i, e] of events.entries()) {
    const who = JSON.stringify([e.person, e.purpose]),
      at = `events[${i}]`;
    if (!Number.isFinite(e.atMs) || e.atMs < last)
      out.push(find('consent/trace-order', at, 'its time is before the event above it', 'Write events in the order they happened.'));
    else last = e.atMs;
    if (e.type === 'grant') {
      granted.add(who);
      continue;
    }
    if (e.type === 'withdraw') {
      granted.delete(who);
      continue;
    }
    const job = JSON.stringify([e.person, e.purpose, e.job]);
    if (e.type === 'check') {
      checked.set(job, e.granted);
      continue;
    }
    if (e.type === 'dispatch') {
      if (!granted.has(who)) out.push(find('consent/sent-without-consent', at, `job ${e.job} was sent with no consent in force`));
      else if (checked.get(job) !== true)
        out.push(find('consent/toctou', at, `job ${e.job} was sent without a check after it was picked up`));
    }
    // A new pick-up needs a new check, and one answer covers one send.
    checked.delete(job);
  }
  return out;
}
