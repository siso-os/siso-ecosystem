export const List = <T,>({ items, show }: { items: T[]; show: (item: T) => string }) => {
  return <ul>{items.map((item) => <li key={show(item)}>{show(item)}</li>)}</ul>;
};
const show = (n: number) => `#${n}`;
export const FIXTURE_ENTRYPOINT = { fn: List, params: [{ items: [1], show }], sequentialRenders: [{ items: [1, 2], show }, { items: [3], show }] };
