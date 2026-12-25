export function Progress({ value, className }: { value?: number; className?: string }) {
  return <div className={className}><i style={{ transform: `translateX(-${100 - (value || 0)}%)` }} /></div>;
}
export const FIXTURE_ENTRYPOINT = { fn: Progress, params: [{ value: 0 }], sequentialRenders: [{ value: 0 }, { value: 40 }, { value: 90 }] };
