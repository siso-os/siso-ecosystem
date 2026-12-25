export function Slug({ title }: { title: string }) {
  const clean = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const ok = /^[a-z-]+$/i.test(clean);
  return <p title={ok ? 'yes' : 'no'}>{clean}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Slug, params: [{ title: 'A b' }], sequentialRenders: [{ title: 'Hello, World' }, { title: 'a 1' }, { title: 'a 1' }] };
