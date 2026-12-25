import { useCallback, useEffect, useState } from 'react';
function Child({ onLoad }: { onLoad: () => void }) {
  useEffect(() => { onLoad(); }, [onLoad]);
  return <i>child</i>;
}
export function Loads({ query, url }: { query: string; url: string }) {
  const [loads, setLoads] = useState(0);
  const load = useCallback(() => { console.log('load', url); setLoads((n) => n + 1); }, [url]);
  const clean = query.trim();
  return <div><Child onLoad={load} />{clean} {loads}</div>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Loads, params: [{ query: 'a', url: '/1' }],
  sequentialRenders: [{ query: 'a', url: '/1' }, { query: 'b', url: '/1' }, { query: 'b', url: '/2' }],
};
