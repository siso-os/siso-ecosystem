import { useState } from 'react';
export function Toggle({ label }: { label: string }) {
  const [on, setOn] = useState(false);
  function flip() {
    setOn(!on);
  }
  return <button id="flip" onClick={flip}>{label}: {on ? 'on' : 'off'}</button>;
}
export const FIXTURE_ENTRYPOINT = { fn: Toggle, params: [{ label: 'x' }], clicks: ['#flip'], sequentialRenders: [{ label: 'x' }, { label: 'y' }, { label: 'y' }] };
