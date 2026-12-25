// src/forge/runtime-prelude.ts — Shared siso.cast-abi/1 CLI runtime prelude embedded into forged run.ts scripts.
import { CAST_ABI_SCHEMA, DEOPT_PACKET_SCHEMA, EXIT_DEOPT, type InputSchemaMap } from './forge-abi.ts'

export function emitEnvelopeRuntime(opts: {
  id: string; title: string; description: string; inputs: InputSchemaMap
  savedTokensEst: number; savedWallMsEst: number; traceSha256?: string | undefined; extraMeta?: Record<string, unknown> | undefined
}): string {
  const metaJson = JSON.stringify({
    schema: CAST_ABI_SCHEMA, abi: CAST_ABI_SCHEMA, id: opts.id, title: opts.title, description: opts.description,
    tier: 'T0-cantrip', tokens: 0, costUsd: 0,
    exitCodes: { 0: 'pass', 1: 'domain-fail', 2: 'usage-or-unreadable', 75: 'deopt-bailout' },
    savedTokensEst: opts.savedTokensEst, savedWallMsEst: opts.savedWallMsEst,
    ...(opts.traceSha256 ? { traceSha256: opts.traceSha256 } : {}),
    ...opts.extraMeta,
    inputs: opts.inputs,
  }, null, 2)

  return `export const META = ${metaJson} as const;
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_DEOPT = ${EXIT_DEOPT};

class DeoptError extends Error {
  readonly escalationTier: 'T1-ritual' | 'T2-high';
  constructor(message: string, escalationTier: 'T1-ritual' | 'T2-high' = 'T1-ritual') {
    super(message); this.name = 'DeoptError'; this.escalationTier = escalationTier;
  }
}

const __SHELL_META_RE = /[;&|\`$><\\r\\n]/;
const __SECRET_PATH_RE = \
/(?:^|\\/)(?:\\.env(?:\\..+)?|\\.credentials|id_rsa|id_ed25519|secrets?(?:\\.[^/]+)?|[^/]+\\.(?:pem|key|p12)|[^/]*(?:payroll|cccd)[^/]*)$/i;
const __SENSITIVE_SUBPATH_RE = /(?:^|\\/)(?:\\.git\\/config|\\.credentials\\/|\\.aws\\/credentials|etc\\/|private\\/etc\\/)/i;

function __scrubbedEnv(): NodeJS.ProcessEnv { const env: NodeJS.ProcessEnv = { ...process.env }; delete env.NODE_TEST_CONTEXT; return env; }

function __checkMembrane(field: string, val: string, allowAbsolute: boolean): string | null {
  if (__SHELL_META_RE.test(val) || val.includes('$(') || val.includes('\${')) return \`membrane: unsafe shell metacharacter in "\${field}"\`;
  const norm = __posix.normalize(val.replaceAll('\\\\', '/')).replace(/^\\.\\//, '');
  if (norm.startsWith('..') || norm.includes('/../') || val.startsWith('~') || val.startsWith('/etc') || val.startsWith('/private/etc')) {
    return \`membrane: path traversal or system path in "\${field}"\`;
  }
  if (!allowAbsolute && val.startsWith('/')) return \`membrane: absolute path forbidden in "\${field}"\`;
  if (__SECRET_PATH_RE.test(norm) || __SENSITIVE_SUBPATH_RE.test(norm)) return \`membrane: secret or protected path in "\${field}"\`;
  return null;
}

function __makeDeoptPacket(reason: string, received: Record<string, unknown>, t0: number, tier: 'T1-ritual' | 'T2-high' = 'T1-ritual') {
  return {
    schema: '${DEOPT_PACKET_SCHEMA}' as const, ok: false as const, exitCode: EXIT_DEOPT as 75, deopt: true as const,
    scriptId: META.id, deoptReason: reason, escalationTier: tier, received, expectedSchema: META.inputs,
    wallMs: +(performance.now() - t0).toFixed(3), tokens: 0 as const, costUsd: 0 as const,
  };
}

function __parseAndValidateArgs(argv: readonly string[], t0: number):
  | { mode: 'schema' } | { mode: 'self-test' }
  | { mode: 'run'; inputs: Record<string, unknown>; dryRun: boolean }
  | { mode: 'deopt'; packet: ReturnType<typeof __makeDeoptPacket> } {
  const schema = META.inputs as Record<string, {
    type: 'string' | 'integer' | 'number' | 'boolean' | 'path'; required?: boolean; default?: unknown;
    minLength?: number; maxLength?: number; min?: number; max?: number; enum?: readonly string[]; allowAbsolute?: boolean;
  }>;
  const raw: Record<string, unknown> = {};
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') continue;
    if (a === '--dry-run') { dryRun = true; continue; }
    if (a === '--schema') return { mode: 'schema' };
    if (a === '--self-test') return { mode: 'self-test' };
    if (!a.startsWith('--')) return { mode: 'deopt', packet: __makeDeoptPacket(\`unexpected positional arg "\${a}"\`, { argv }, t0) };
    const eq = a.indexOf('='), key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (!(key in schema)) return { mode: 'deopt', packet: __makeDeoptPacket(\`unknown input flag "--\${key}"\`, { argv }, t0) };
    const spec = schema[key]!;
    if (spec.type === 'boolean') raw[key] = eq >= 0 ? a.slice(eq + 1) === 'true' : true;
    else if (eq >= 0) raw[key] = a.slice(eq + 1);
    else { const next = argv[++i]; if (next === undefined) return { mode: 'deopt', packet: __makeDeoptPacket(\`missing value for "--\${key}"\`, raw, t0) }; \
raw[key] = next; }
  }
  const validated: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(schema)) {
    let val = raw[k];
    if (val === undefined) {
      if (spec.default !== undefined) val = spec.default;
      else if (spec.required) return { mode: 'deopt', packet: __makeDeoptPacket(\`missing required input "\${k}"\`, raw, t0) };
      else continue;
    }
    if (spec.type === 'string' || spec.type === 'path') {
      if (typeof val !== 'string') return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" must be string\`, raw, t0) };
      if (spec.minLength !== undefined && val.length < spec.minLength) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" shorter than \
minLength \${spec.minLength}\`, raw, t0) };
      if (spec.maxLength !== undefined && val.length > spec.maxLength) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" exceeds maxLength \
\${spec.maxLength}\`, raw, t0) };
      if (spec.enum && !spec.enum.includes(val)) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" not in allowed enum\`, raw, t0) };
      const bad = __checkMembrane(k, val, spec.type === 'path' ? spec.allowAbsolute !== false : Boolean(spec.allowAbsolute));
      if (bad) return { mode: 'deopt', packet: __makeDeoptPacket(bad, raw, t0, 'T2-high') };
      validated[k] = val;
    } else if (spec.type === 'integer' || spec.type === 'number') {
      const num = typeof val === 'number' ? val : Number(val);
      if (!Number.isFinite(num) || (spec.type === 'integer' && !Number.isInteger(num))) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" \
must be \${spec.type}\`, raw, t0) };
      if (spec.min !== undefined && num < spec.min) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" < min \${spec.min}\`, raw, t0) };
      if (spec.max !== undefined && num > spec.max) return { mode: 'deopt', packet: __makeDeoptPacket(\`input "\${k}" > max \${spec.max}\`, raw, t0) };
      validated[k] = num;
    } else if (spec.type === 'boolean') validated[k] = Boolean(val);
  }
  return { mode: 'run', inputs: validated, dryRun };
}
`
}
