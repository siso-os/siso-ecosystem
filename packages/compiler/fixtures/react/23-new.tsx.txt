export function Dates({ iso, tags }: { iso: string; tags: string[] }) {
  const year = new Date(iso).getUTCFullYear();
  const unique = [...new Set(tags)];
  return <p title={new Intl.NumberFormat('en-US').format(year)}>{year} {unique.join()}</p>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Dates, params: [{ iso: '2020-01-01', tags: [] }],
  sequentialRenders: [{ iso: '2020-01-01T00:00:00Z', tags: ['a', 'a'] }, { iso: '2021-05-01T00:00:00Z', tags: ['a', 'b'] }],
};
