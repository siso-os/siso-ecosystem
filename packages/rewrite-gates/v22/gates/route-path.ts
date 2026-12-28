// One spelling for a route path, shared by everything that reads one.
export interface Route {
  readonly method: string;
  readonly path: string;
}

/** `/a/${id}/b?x=1` and `/a/:id/b` and `/a/{id}/b` all become `/a/:p/b`. */
export function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? '';
  const segs = bare.split('/').filter((s) => s !== '').map((s) => (/^:|^\{.*\}$|\$X/.test(s) ? ':p' : s));
  return `/${segs.join('/')}`;
}
