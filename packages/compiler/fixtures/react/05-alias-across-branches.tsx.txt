export function Alias({ a, b, same }: { a: string; b: string; same: boolean }) {
  const first: string[] = [];
  let second: string[];
  if (same) {
    second = first;
  } else {
    second = [];
  }
  second.push(a);
  return <p title={b}>{first.join('')}|{second.join('')}</p>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Alias, params: [{ a: 'x', b: 'y', same: true }],
  sequentialRenders: [{ a: 'x', b: 'y', same: true }, { a: 'x', b: 'z', same: true }, { a: 'x', b: 'z', same: false }, { a: 'w', b: 'z', same: true }],
};
