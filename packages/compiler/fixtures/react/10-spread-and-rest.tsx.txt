export function Box({ className, children, ...rest }: { className?: string; children?: string; title?: string; id?: string }) {
  const all = { ...rest, className: ['box', className].filter(Boolean).join(' ') };
  return <div {...all}>{children ?? 'empty'}</div>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Box, params: [{ className: 'a' }],
  sequentialRenders: [{ className: 'a', title: 't' }, { className: 'a', title: 'u', children: 'full' }, { id: 'x' }],
};
