// Planted: a raw retry loop around fetch with a sleep between attempts.
declare const sleep: (ms: number) => Promise<void>
export const get = async (url: string): Promise<Response> => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await fetch(url, { signal: AbortSignal.timeout(5_000) }) } catch { await sleep(100 * attempt) }
  }
  throw new Error('gave up')
}
