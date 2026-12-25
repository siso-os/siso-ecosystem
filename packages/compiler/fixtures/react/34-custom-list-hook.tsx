import { useState } from 'react';
function useToggle(start: boolean): Iterable<unknown> {
  const [on, set] = useState(start);
  return new Set<unknown>([on, () => set(!on)]);
}
export function Lamp({ start }: { start: boolean }) {
  const [on, flip] = useToggle(start) as [boolean, () => void];
  return <button id="lamp" onClick={flip}>{on ? 'lit' : 'dark'}</button>;
}
export const FIXTURE_ENTRYPOINT = { fn: Lamp, params: [{ start: true }], clicks: ['#lamp'], sequentialRenders: [{ start: true }, { start: true }] };
