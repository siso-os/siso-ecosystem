import { useEffect, useRef, useState } from 'react';
export function Clicks({ name }: { name: string }) {
  const clicks = useRef(0);
  const [shown, show] = useState(0);
  useEffect(() => { console.log('name', name, clicks.current); }, [name]);
  return <button id="hit" onClick={() => { clicks.current += 1; if (clicks.current % 2 === 0) show(clicks.current); }}>{name} {shown}</button>;
}
export const FIXTURE_ENTRYPOINT = { fn: Clicks, params: [{ name: 'a' }], clicks: ['#hit', '#hit'], sequentialRenders: [{ name: 'a' }, { name: 'b' }] };
