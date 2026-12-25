export function Notice({ n }: { n: number }) {
  return <p>Don't stop, it's "{n}" // o'clock at http://example.com/*</p>;
}
export const after = 'it\'s still here';
export const FIXTURE_ENTRYPOINT = { fn: Notice, params: [{ n: 1 }], sequentialRenders: [{ n: 1 }, { n: 2 }] };
