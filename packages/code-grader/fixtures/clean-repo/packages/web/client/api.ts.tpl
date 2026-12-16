// Browser client: every call is bounded by a timeout signal.
export async function fetchOrderCount(): Promise<number> {
  const res = await fetch('/v1/orders', { signal: AbortSignal.timeout(5000) });
  const body: unknown = await res.json();
  return typeof body === 'object' && body !== null && 'count' in body && typeof body.count === 'number' ? body.count : 0;
}
