const css = (parts: TemplateStringsArray, ...values: string[]) => parts.map((part, i) => part + (values[i] ?? '')).join('');
export function Painted({ color }: { color: string }) {
  const name = css`color: ${color}; border: 1px`;
  return <p className={name}>painted</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Painted, params: [{ color: 'red' }], sequentialRenders: [{ color: 'red' }, { color: 'blue' }] };
