// The app laws beside the seven screen laws: types switched off, components that grew too long, locked files changed
// without a receipt, idempotency keys that are random or constant, made-up money, and a Promise.all that can hide a refusal.
// They read masked source handed in by ui-law-lint, so comments and strings are judged the same way for every law.

export type AppLawRuleId =
  | 'NO_ANY_OR_SUPPRESSION'
  | 'NO_OVERLONG_COMPONENT'
  | 'NO_LOCKED_FILE_CHANGE'
  | 'NO_RANDOM_IDEMPOTENCY_DEFAULT'
  | 'NO_RANDOM_MONEY'
  | 'NO_CONSTANT_IDEMPOTENCY_KEY'
  | 'NO_BARE_PROMISE_ALL_ON_REFUSAL';

export const APP_LAW_RULES: readonly AppLawRuleId[] = [
  'NO_ANY_OR_SUPPRESSION', 'NO_OVERLONG_COMPONENT', 'NO_LOCKED_FILE_CHANGE', 'NO_RANDOM_IDEMPOTENCY_DEFAULT',
  'NO_RANDOM_MONEY', 'NO_CONSTANT_IDEMPOTENCY_KEY', 'NO_BARE_PROMISE_ALL_ON_REFUSAL',
];

export interface AppLawOptions {
  /** Most lines a .tsx component file may hold. Default: 200. */
  readonly maxComponentLines?: number;
  /** Files that may only change with a receipt, and the files this change touches. Neither set: the law has nothing to judge. */
  readonly lockedFiles?: ReadonlySet<string>;
  readonly changedFiles?: ReadonlySet<string>;
  /** Locked files this change holds a receipt for. */
  readonly unlockedFiles?: ReadonlySet<string>;
}

export interface AppLawSource {
  readonly path: string;
  /** A command-line or build file, not a screen. */
  readonly tool?: boolean;
  readonly raw: string;
  /** Comments blanked, strings kept; same offsets as `raw`. */
  readonly noComments: string;
  /** Comments and string contents blanked; same offsets as `raw`. */
  readonly codeOnly: string;
}

export interface AppLawHit {
  readonly rule: AppLawRuleId;
  readonly offset: number;
  readonly message: string;
}

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|fixtures)\//;
const TS_FILE = /\.[cm]?tsx?$/;
const RANDOM_DEFAULT = /(?<=[(,])\s*\bidempotency\w*(?:\s*:\s*[^=,;)]+)?\s*=\s*[^,;)]*?\b(?:randomUUID|Math\.random)\s*\(/gi;
const MONEY = 'revenue|income|earnings|payout|balance|subscriptions|tips|sales|commission|profit|amount|analytics';
const MONEY_WORDS = String.raw`(?:${MONEY}|\w*(?:cents|minor)|idem\w*Key)`;
const RANDOM_MONEY = new RegExp(String.raw`\b${MONEY_WORDS}\b\s*[:=]\s*[^,;)]*?\bMath\.random\s*\(`, 'gi');
const CONSTANT_KEY = /\bidempotencyKey\s*:\s*(?:'[^'\n]*'|"[^"\n]*"|`[^`$]*`)(?=\s*(?:[,}]|$))/gm;
const REFUSAL = /\b(?:401|403|isAccessRefusal|isReadRefusal|isRefused|refusal|AccessRefused)\b/;

export function appLawHits(source: AppLawSource, options: AppLawOptions): AppLawHit[] {
  const { path, raw, noComments, codeOnly } = source;
  const hits: AppLawHit[] = [];
  if (options.lockedFiles?.has(path) === true && options.changedFiles?.has(path) === true && options.unlockedFiles?.has(path) !== true) {
    hits.push({ rule: 'NO_LOCKED_FILE_CHANGE', offset: 0, message: 'this change touches a locked file and names no receipt for it' });
  }
  if (!TS_FILE.test(path) && !/\.[cm]?jsx?$/.test(path)) return hits;
  if (TEST_FILE.test(path)) return hits;
  const each = (text: string, pattern: RegExp, rule: AppLawRuleId, message: string): void => {
    for (const m of text.matchAll(pattern)) hits.push({ rule, offset: m.index + Math.max(0, m[0].search(/\S/)), message });
  };

  if (TS_FILE.test(path)) {
    // The directive lives in a comment, so it is looked for where comments still stand, and only outside strings.
    for (const m of raw.matchAll(/(?:\/\/|\/\*)\s*(?:@ts-ignore|@ts-nocheck|eslint-disable)/g)) {
      if (codeOnly[m.index] === ' ' && noComments[m.index] === ' ') {
        hits.push({ rule: 'NO_ANY_OR_SUPPRESSION', offset: m.index, message: 'a check is switched off; delete the directive and fix what it hid' });
      }
    }
    each(codeOnly, /(?<!\?):\s*any\b|\bas\s+any\b|<any>/g, 'NO_ANY_OR_SUPPRESSION', '`any` erases the contract; use the real type, or unknown and a parse');
  }
  const max = options.maxComponentLines ?? 200;
  const lines = raw.split('\n');
  const count = raw.endsWith('\n') ? lines.length - 1 : lines.length;
  if (path.endsWith('.tsx') && count > max) {
    const offset = lines.slice(0, max).join('\n').length + 1;
    hits.push({ rule: 'NO_OVERLONG_COMPONENT', offset, message: `component file has ${count} lines (more than ${max}); split it` });
  }
  each(noComments, RANDOM_DEFAULT, 'NO_RANDOM_IDEMPOTENCY_DEFAULT', 'a random default makes every retry a new write; the caller owns the key');
  each(noComments, RANDOM_MONEY, 'NO_RANDOM_MONEY', 'Math.random() is standing in for money, a metric or a key; read real data');
  each(noComments, CONSTANT_KEY, 'NO_CONSTANT_IDEMPOTENCY_KEY', 'one constant key makes later writes look already done; key on the thing written');
  if (source.tool !== true && REFUSAL.test(noComments)) {
    const why = 'the first failure wins, so a 500 can hide a 401 or 403; settle all first';
    each(codeOnly, /\bPromise\.all\s*\(/g, 'NO_BARE_PROMISE_ALL_ON_REFUSAL', why);
  }
  return hits;
}
