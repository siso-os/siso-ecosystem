import { useState } from 'react';
export function Follow({ value }: { value: number }) {
  const [last, setLast] = useState(value);
  const [moves, setMoves] = useState(0);
  if (value !== last) {
    setLast(value);
    setMoves(moves + 1);
  }
  return <p>{value} after {moves}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Follow, params: [{ value: 1 }], sequentialRenders: [{ value: 1 }, { value: 2 }, { value: 2 }, { value: 3 }] };
