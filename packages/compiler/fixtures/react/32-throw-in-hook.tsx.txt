import { createContext, useContext } from 'react';
const Chart = createContext<{ name: string } | null>(null);
function useChart() {
  const chart = useContext(Chart);
  if (!chart) throw new Error('useChart needs a <Chart />');
  return chart;
}
function Title() {
  const { name } = useChart();
  return <h2>{name}</h2>;
}
export function Page({ name }: { name: string }) {
  return name === '' ? <p>no chart</p> : <Chart.Provider value={{ name }}><Title /></Chart.Provider>;
}
export const FIXTURE_ENTRYPOINT = { fn: Page, params: [{ name: 'a' }], sequentialRenders: [{ name: 'a' }, { name: '' }, { name: 'b' }] };
