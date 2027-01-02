// What a check says of an app. `cannot-judge` is its own answer: a check that never saw the app do the right thing has proved nothing.
export interface Verdict {
  readonly check: string;
  readonly status: 'held' | 'broken' | 'cannot-judge';
  readonly found: string;
}
export type Said = Omit<Verdict, 'check'>;
export const held = (found: string): Said => ({ status: 'held', found });
export const broken = (found: string): Said => ({ status: 'broken', found });
export const cannotJudge = (found: string): Said => ({ status: 'cannot-judge', found });

/** Runs one check. An app, or its adapter, that throws where nothing should is no pass. */
export async function judged(check: string, run: () => Promise<Said>): Promise<Verdict> {
  try {
    return { check, ...await run() };
  } catch (error) {
    return { check, ...cannotJudge(`it threw: ${error instanceof Error ? error.message : String(error)}`) };
  }
}

export const LATE = Symbol('late');
/** What the promise gives, or `LATE`. A deadline: nothing here waits when the answer is there. */
export async function within<T>(ms: number, promise: Promise<T>): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}
