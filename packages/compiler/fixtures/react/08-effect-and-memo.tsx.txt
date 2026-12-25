import { useCallback, useEffect, useMemo, useState } from 'react';
export function Counter({ step }: { step: number }) {
  const [count, setCount] = useState(0);
  const double = useMemo(() => count * 2, [count]);
  const add = useCallback(() => setCount((n) => n + step), [step]);
  useEffect(() => {
    console.log('step', step);
    return () => console.log('bye', step);
  }, [step]);
  return <button id="add" onClick={add}>{count}/{double}</button>;
}
export const FIXTURE_ENTRYPOINT = { fn: Counter, params: [{ step: 1 }], clicks: ['#add'], sequentialRenders: [{ step: 1 }, { step: 5 }, { step: 5 }] };
