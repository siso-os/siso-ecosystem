// What one opening of one screen proves about a role: a screen on its menu must work, a screen that is not for it must not open.
export interface Visit {
  readonly asked: string;
  /** Why it did not open at all, such as a refused connection. */
  readonly why: string | null;
  readonly status: number | null;
  /** The address it ended on. */
  readonly landed: string;
  /** The title and the headings: where a page says what it is. */
  readonly names: readonly string[];
  readonly lines: readonly string[];
  /** Fields, pictures and buttons that can be seen. A page without words or any of these is blank. */
  readonly things: number;
  readonly password: boolean;
  /** It still said that it was loading when the time was up. */
  readonly waiting: boolean;
  /** Errors nobody caught. */
  readonly crashes: readonly string[];
  /** Data it asked for and did not get, as `403 /api/orders`. */
  readonly refused: readonly string[];
}
export interface WalkProblem { readonly rule: string; readonly message: string }
const problem = (rule: string, message: string): WalkProblem => ({ rule: `role-walk/${rule}`, message });

const pathOf = (address: string): string => new URL(address, 'https://x').pathname.replace(/(.)\/+$/, '$1');
const SIGN_IN = /(?:^|\/)(?:log-?in|sign-?in|auth|sso)(?:\/|$)/i;
const CODE = (codes: string): RegExp => new RegExp(`^(?:error\\s*)?(?:${codes})(?:$|\\s*[-–—:|.]|\\s+(?:page|error|not|forbidden|unauth))`, 'i');
const TURNED_AWAY = new RegExp([
  /\b(?:not found|could not be found|forbidden|access denied|no access|not (?:allowed|authori[sz]ed)|unauthori[sz]ed)\b/,
  /\b(?:don.t|do not) have (?:access|permission)\b|không có quyền|không tìm thấy|từ chối truy cập/,
].map((one) => one.source).join('|'), 'i');
const BROKEN = /\b(?:something went wrong|application error|internal server error|unexpected error)\b|đã xảy ra lỗi/i;
const signIn = (v: Visit): boolean => !SIGN_IN.test(pathOf(v.asked)) && (v.password || SIGN_IN.test(pathOf(v.landed)));
const says = (v: Visit, code: RegExp, words: RegExp): string | undefined => v.names.find((name) => code.test(name) || words.test(name));
const turnedAway = (v: Visit, own: RegExp | null): string | undefined =>
  says(v, CODE('401|403|404'), TURNED_AWAY) ?? (own ? v.lines.find((line) => own.test(line)) : undefined);
const blank = (v: Visit): boolean => v.lines.length === 0 && v.things === 0;

/** A screen the role is offered. Every reason it does not work. */
export function judgeOffered(v: Visit, own: RegExp | null = null): WalkProblem[] {
  if (v.status === null && v.why !== null) return [problem('unopened', `did not open: ${v.why}`)];
  if (v.status !== null && v.status >= 400) return [problem('refused', `is on the menu and answers ${v.status}`)];
  if (signIn(v)) return [problem('sign-in', 'is on the menu and asks to sign in again')];
  if (pathOf(v.landed) === '/' && pathOf(v.asked) !== '/') return [problem('sent-home', 'is on the menu and sends the person back to the start')];
  const away = turnedAway(v, own), broken = says(v, CODE('5\\d\\d'), BROKEN);
  return [
    ...(away === undefined ? [] : [problem('refused', `is on the menu and says "${away.slice(0, 80)}"`)]),
    ...(broken === undefined ? [] : [problem('broken', `says "${broken.slice(0, 80)}"`)]),
    ...(v.crashes[0] === undefined ? [] : [problem('crash', `crashed: ${v.crashes[0].slice(0, 160)}`)]),
    ...(blank(v) ? [problem('blank', 'is empty')] : v.waiting ? [problem('stuck', 'never stops loading')] : []),
    ...(v.refused.length > 0 ? [problem('data-refused', `opens without its data: ${v.refused.slice(0, 3).join(', ')}`)] : []),
  ];
}
/** A screen that is not for the role. Only a clear no counts: a page that broke or stayed empty has not refused anybody. */
export function judgeBlocked(v: Visit, own: RegExp | null = null): WalkProblem[] {
  if (v.status !== null && [401, 403, 404, 410].includes(v.status)) return [];
  const from = pathOf(v.asked), to = pathOf(v.landed);
  if (signIn(v) || (to !== from && !to.startsWith(`${from}/`)) || turnedAway(v, own) !== undefined) return [];
  if (v.why !== null || (v.status !== null && v.status >= 500) || blank(v) || v.waiting || v.crashes.length > 0) {
    return [problem('blocked-unclear', 'is not for this role, and it broke instead of refusing')];
  }
  return [problem('blocked-open', 'is not for this role and opens')];
}
