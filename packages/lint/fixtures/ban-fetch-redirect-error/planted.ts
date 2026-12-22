// Planted: below Node 24.14.1 this time limit is lost once the answer has started, and the read never ends.
export const get = (url: string): Promise<Response> => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
