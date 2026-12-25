export function Parsed({ text }: { text: string }) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = 'not json';
  }
  return <p>{String(value)}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Parsed, params: [{ text: '1' }], sequentialRenders: [{ text: '1' }, { text: '{' }, { text: '2' }] };
