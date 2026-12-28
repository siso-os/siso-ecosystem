// press/safety: loopback-only origin guard (via dev-fuzz-guard) and extensible never-press blocklist.
import { assertDrillOrigin, classifyOrigin } from '../dev-fuzz-guard.ts';
import { isDestructiveLabel } from '../smoke.ts';

export interface PressBlockPolicy {
  /** Extra label substrings or regexes never to press (merged with the built-in destructive defaults). */
  readonly blockedWords?: readonly (string | RegExp)[] | undefined;
  /** Control kinds / ARIA roles never to press (case-insensitive, e.g. ['link', 'menuitem']). */
  readonly blockedRoles?: readonly string[] | undefined;
  /** Disable default destructive-word blocking only for isolated tests; defaults to true. */
  readonly includeDefaults?: boolean | undefined;
}

export const DEFAULT_BLOCKED_WORDS: readonly RegExp[] = [
  /\b(?:sign[\s-]?out|log[\s-]?out|logout)\b/i,
  /\b(?:pay\s+for\s+real|pay\s+now|place\s+order|complete\s+purchase|confirm\s+payment|charge\s+card|send\s+money|wire\s+transfer)\b/i,
  /\b(?:delete\s+account|close\s+account|deactivate\s+account|erase\s+all|wipe\s+data|factory\s+reset)\b/i,
];

/** Enforce loopback-only target origin through dev-fuzz-guard. Refuses remote, dev, live, and invalid origins. */
export function assertLoopbackOrigin(rawUrl: string, env?: NodeJS.ProcessEnv): URL {
  const verdict = classifyOrigin(rawUrl, env);
  if (!verdict.allowed) {
    throw new Error(`press: REFUSED ${rawUrl}: ${verdict.reason}`);
  }
  if (env === undefined) assertDrillOrigin(rawUrl);
  if (verdict.kind !== 'loopback') {
    throw new Error(
      `press: REFUSED ${rawUrl}: loopback-only (127.0.0.1, localhost, [::1]); got ${verdict.kind} host "${verdict.host}"`,
    );
  }
  return new URL(rawUrl);
}

/** True when a browser sub-request stays on loopback or is an in-memory data:/blob:/about: resource. */
export function isLoopbackRequestUrl(rawUrl: string, env?: NodeJS.ProcessEnv): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
    return true;
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const httpLike = `${parsed.protocol === 'wss:' ? 'https' : 'http'}://${parsed.host}${parsed.pathname}`;
    const v = classifyOrigin(httpLike, env);
    return v.allowed && v.kind === 'loopback';
  }
  const v = classifyOrigin(rawUrl, env);
  return v.allowed && v.kind === 'loopback';
}

const escapeRegExp = (s: string): string => s.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchWord = (label: string, pattern: string | RegExp): string | null => {
  if (typeof pattern === 'string') {
    const trimmed = pattern.trim();
    if (trimmed === '') return null;
    const re = new RegExp(escapeRegExp(trimmed), 'i');
    return re.test(label) ? trimmed : null;
  }
  return pattern.test(label) ? pattern.source : null;
};

/** Return a human-readable block reason when a control must never be pressed, or null when safe. */
export function blockReason(
  target: { readonly kind: string; readonly name: string },
  policy?: PressBlockPolicy,
): string | null {
  const kind = target.kind.trim().toLowerCase();
  const roles = policy?.blockedRoles ?? [];
  for (const role of roles) {
    if (role.trim().toLowerCase() === kind) {
      return `blocked-role:${kind}`;
    }
  }
  const label = target.name.trim();
  if (label === '') return null;

  const useDefaults = policy?.includeDefaults !== false;
  if (useDefaults) {
    for (const re of DEFAULT_BLOCKED_WORDS) {
      const m = re.exec(label);
      if (m !== null) return `blocked-word:${m[0]}`;
    }
    if (isDestructiveLabel(label)) {
      return `blocked-word:destructive(${label.slice(0, 48)})`;
    }
  }

  for (const extra of policy?.blockedWords ?? []) {
    const matched = matchWord(label, extra);
    if (matched !== null) return `blocked-word:${matched}`;
  }
  return null;
}
