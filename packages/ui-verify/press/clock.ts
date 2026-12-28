// How long a press run may take, so that a slow or stuck page is named and can never hold a release for ever.
export interface TimeLimits {
  /** One control: getting back to it, pressing it and reading the screen. Also the first opening of a page. */
  readonly controlMs: number;
  readonly pageMs: number;
  readonly runMs: number;
}

export const TIME_LIMITS: TimeLimits = { controlMs: 90_000, pageMs: 900_000, runMs: 3_600_000 };

export class Overran extends Error {}

/** The answer of `work`, or `Overran` after `ms`. The work itself is left behind: the caller must stop using what it was using. */
export const within = async <T>(ms: number, work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => { no(new Overran(`no answer in ${String(ms)} ms`)); }, ms); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
};

/** The presser's own browser flags. No back/forward cache: a page kept there holds its live connection, six of them fill Chrome's limit for one server. */
export const PRESS_FLAGS: readonly string[] = ['--disable-gpu-compositing', '--num-raster-threads=1', '--disable-features=BackForwardCache'];
