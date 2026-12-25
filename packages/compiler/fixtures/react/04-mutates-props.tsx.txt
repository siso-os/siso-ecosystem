export function Grows(props: { items: number[] }) {
  props.items.push(1);
  return <p>{props.items.length}</p>;
}
const items: number[] = [];
export const FIXTURE_ENTRYPOINT = { fn: Grows, params: [{ items }], sequentialRenders: [{ items }, { items }, { items }] };
