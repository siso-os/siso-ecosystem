import { createContext, useContext, useReducer } from 'react';
const Theme = createContext('light');
function Inner({ onPick }: { onPick: (name: string) => void }) {
  const theme = useContext(Theme);
  return <button id="pick" onClick={() => onPick(theme)}>{theme}</button>;
}
export function Picker({ theme }: { theme: string }) {
  const [picked, pick] = useReducer((all: string[], name: string) => [...all, name], []);
  return <Theme.Provider value={theme}><Inner onPick={pick} /><i>{picked.join(',')}</i></Theme.Provider>;
}
export const FIXTURE_ENTRYPOINT = { fn: Picker, params: [{ theme: 'dark' }], clicks: ['#pick'], sequentialRenders: [{ theme: 'dark' }, { theme: 'light' }] };
