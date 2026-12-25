import { memo, forwardRef } from 'react';
const Row = ({ name }: { name: string }) => <li>{name}</li>;
export const Kept = memo(({ name }: { name: string }) => <Row name={name.toUpperCase()} />);
const Field = forwardRef<HTMLInputElement, { label: string }>(function Field({ label }, ref) {
  return <label>{label}<input ref={ref} /></label>;
});
function Both({ name }: { name: string }) {
  return <ul><Kept name={name} /><Field label={name} /></ul>;
}
export { Both, Field as Input };
export const FIXTURE_ENTRYPOINT = { fn: Both, params: [{ name: 'a' }], sequentialRenders: [{ name: 'a' }, { name: 'b' }] };
