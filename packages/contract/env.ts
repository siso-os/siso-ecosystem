// env: the boot-time environment as a typed, validated value, and a log line that can never carry a secret.
//   parseEnv(spec, env)      every variable checked at once (missing, malformed, out of range, unknown enum); the error
//                            names the variable and the rule, never the value. Secrets come back as Secret: printing,
//                            String() or JSON.stringify of one gives [redacted]; only reveal() gives the bytes.
//   createRedactor(secrets)  a pure line filter: every known secret value, every secret-shaped token (contract
//                            secret patterns), emails and bearer tokens are masked. It fails CLOSED: if masking throws,
//                            the line is replaced by a fixed notice instead of being written raw.
// Pure: no process.env read, no I/O. The shell passes process.env in and a writer for the redacted line.
import type { Parsed } from './brand.ts';
import { err, ok } from './brand.ts';
import { unreachable } from './assert.ts';
import { findSecrets } from './secret-patterns.ts';

export type EnvKind = 'string' | 'int' | 'bool' | 'url' | 'enum' | 'secret';
export interface EnvVar {
  readonly kind: EnvKind;
  /** Default true. A missing optional variable takes `default`, else it is absent from the result. */
  readonly required?: boolean;
  readonly default?: string;
  /** enum: the allowed values. */
  readonly values?: readonly string[];
  /** int: inclusive bounds. */
  readonly min?: number;
  readonly max?: number;
  /** string and secret: the whole value must match. */
  readonly pattern?: RegExp;
}
export type EnvSpec = Readonly<Record<string, EnvVar>>;

/** A secret value: never printed by accident. */
export interface Secret {
  readonly reveal: () => string;
  readonly toString: () => string;
  readonly toJSON: () => string;
}
const REDACTED = '[redacted]';
const secretOf = (value: string): Secret => {
  const s: Secret = { reveal: () => value, toString: () => REDACTED, toJSON: () => REDACTED };
  Object.defineProperty(s, Symbol.for('nodejs.util.inspect.custom'), { value: () => REDACTED });
  return Object.freeze(s);
};

type ValueOf<V extends EnvVar> = V['kind'] extends 'int' ? number : V['kind'] extends 'bool' ? boolean : V['kind'] extends 'secret' ? Secret : string;
export type EnvOf<S extends EnvSpec> = { readonly [K in keyof S]: ValueOf<S[K]> };

const NAME = /^[A-Z][A-Z0-9_]*$/;
const BOOL: Readonly<Record<string, boolean>> = { true: true, '1': true, yes: true, false: false, '0': false, no: false };

function one(name: string, v: EnvVar, raw: string): Parsed<string | number | boolean | Secret> {
  switch (v.kind) {
    case 'int': {
      if (!/^-?\d{1,15}$/.test(raw)) return err(`${name}: not an integer`);
      const n = Number(raw);
      if (v.min !== undefined && n < v.min) return err(`${name}: below ${v.min}`);
      if (v.max !== undefined && n > v.max) return err(`${name}: above ${v.max}`);
      return ok(n);
    }
    case 'bool': {
      const b = BOOL[raw.toLowerCase()];
      return b === undefined ? err(`${name}: not a boolean (true/false, 1/0, yes/no)`) : ok(b);
    }
    case 'url': {
      if (!URL.canParse(raw)) return err(`${name}: not a URL`);
      const u = new URL(raw);
      if (u.username !== '' || u.password !== '') return err(`${name}: a URL must not carry credentials (pass them as a secret)`);
      return ok(raw);
    }
    case 'enum':
      return (v.values ?? []).includes(raw) ? ok(raw) : err(`${name}: not one of ${(v.values ?? []).join(', ')}`);
    case 'secret':
      if (v.pattern && !v.pattern.test(raw)) return err(`${name}: does not match its pattern`);
      return ok(secretOf(raw));
    case 'string':
      if (v.pattern && !v.pattern.test(raw)) return err(`${name}: does not match its pattern`);
      return ok(raw);
    default:
      return unreachable(v.kind, `env ${name}: an EnvKind with no parser`);
  }
}

/** Every problem at once, fail closed: one bad variable and nothing boots. Values never appear in an error. */
export function parseEnv<const S extends EnvSpec>(spec: S, env: Readonly<Record<string, string | undefined>>): Parsed<EnvOf<S>> {
  const out: Record<string, string | number | boolean | Secret> = {};
  const problems: string[] = [];
  for (const [name, v] of Object.entries(spec)) {
    if (!NAME.test(name)) { problems.push(`${name}: env names are UPPER_SNAKE`); continue; }
    if (v.kind === 'secret' && v.default !== undefined) { problems.push(`${name}: a secret has no default`); continue; }
    const given = env[name];
    const raw = given === undefined || given === '' ? v.default : given;
    if (raw === undefined) {
      if (v.required !== false) problems.push(`${name}: required and missing`);
      continue;
    }
    const r = one(name, v, raw);
    if (r.ok) out[name] = r.value;
    else problems.push(r.error);
  }
  return problems.length ? err(`environment refused (${problems.length}): ${problems.join('; ')}`) : ok(out as EnvOf<S>);
}

/** The secret values of a parsed env, for the redactor. */
export const secretsOf = (env: Readonly<Record<string, unknown>>): string[] =>
  Object.values(env).flatMap((v) => (typeof v === 'object' && v !== null && 'reveal' in v && typeof v.reveal === 'function' ? [String(v.reveal())] : []));

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER = /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
export const REDACTION_FAILED = '[log line dropped: redaction failed]';

/**
 * A line filter that masks every known secret (values of 4+ chars, longest first), every secret-shaped token, emails
 * and bearer credentials. `mask` is injectable only so a test can prove the fail-closed path.
 */
export function createRedactor(secrets: readonly string[], mask: (line: string) => string = (l) => l): (line: string) => string {
  const known = [...new Set(secrets.filter((s) => s.length >= 4))].toSorted((a, b) => b.length - a.length);
  return (line) => {
    try {
      let out = mask(line);
      for (const s of known) out = out.split(s).join(REDACTED);
      for (const hit of findSecrets(out).toSorted((a, b) => b.index - a.index)) out = `${out.slice(0, hit.index)}${REDACTED}${out.slice(hit.index + hit.match.length)}`;
      return out.replace(BEARER, (_m, scheme: string) => `${scheme} ${REDACTED}`).replace(EMAIL, '[email]');
    } catch {
      return REDACTION_FAILED;
    }
  };
}

/**
 * May the caller be answered from the memory of a resident program? Not inside a test: its pass can be kept by the files that its programs
 * were seen to open, and an answer from memory opens none, so an edit would leave it green. SISO_LIVE=1 says that nobody watches here.
 * SISO_LIVE_OFF is how a program passes this on to what it starts, also when it takes NODE_TEST_CONTEXT away.
 */
export const mayAskMemory = (env: NodeJS.ProcessEnv): boolean =>
  env['SISO_LIVE'] === '1' || (env['NODE_TEST_CONTEXT'] === undefined && env['SISO_LIVE_OFF'] === undefined);
