import { useState } from 'react';
export function Gate({ open, name }: { open: boolean; name: string }) {
  const [seen, setSeen] = useState(0);
  if (!open) return null;
  const label = `${name} (${seen})`;
  return <button id="go" onClick={() => setSeen(seen + 1)}>{label}</button>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Gate, params: [{ open: true, name: 'a' }], clicks: ['#go'],
  sequentialRenders: [{ open: true, name: 'a' }, { open: false, name: 'a' }, { open: true, name: 'b' }],
};
