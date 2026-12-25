import { useState } from 'react';
export function Save({ save }: { save: (n: number) => Promise<string> }) {
  const [state, setState] = useState('idle');
  const form = { submit: async (n: number) => { setState(await save(n)); } };
  return <button id="save" onClick={() => form.submit(2)}>{state}</button>;
}
const save = async (n: number) => `saved ${n}`;
export const FIXTURE_ENTRYPOINT = { fn: Save, params: [{ save }], clicks: ['#save'], sequentialRenders: [{ save }, { save }] };
