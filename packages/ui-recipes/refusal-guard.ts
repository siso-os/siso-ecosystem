export function httpStatusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object' || !('status' in error)) return undefined;
  const { status } = error;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined;
}

export function isAccessRefusal(error: unknown): boolean {
  const status = httpStatusOf(error);
  return status === 401 || status === 403;
}

type ReadOptions = { readonly failClosedOn503?: boolean };

export function isReadRefusal(error: unknown, opts?: ReadOptions): boolean {
  return isAccessRefusal(error) || (opts?.failClosedOn503 === true && httpStatusOf(error) === 503);
}

/** Wait for every read. Access refusals take priority, then optional 503s, then other failures, each in input order. */
export function settleAllPreservingRefusal<T extends readonly unknown[]>(
  promises: { readonly [K in keyof T]: Promise<T[K]> }, opts?: ReadOptions,
): Promise<T>;
export async function settleAllPreservingRefusal(promises: readonly Promise<unknown>[], opts?: ReadOptions): Promise<readonly unknown[]> {
  // The reads are already running. Attach a handler to each before awaiting the first.
  const settling = promises.map(read => Promise.allSettled([read]));
  const results: PromiseSettledResult<unknown>[] = [];
  for (const batch of settling) results.push(...await batch);
  const failures = results.filter(row => row.status === 'rejected');
  const failure = failures.find(row => isAccessRefusal(row.reason)) ?? failures.find(row => isReadRefusal(row.reason, opts)) ?? failures[0];
  if (failure) throw failure.reason;
  return results.filter(row => row.status === 'fulfilled').map(row => row.value);
}
