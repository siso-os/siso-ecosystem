export function Icon({ kind }: { kind: 'on' | 'off' | 'none' }) {
  switch (kind) {
    case 'on': return <b>on</b>;
    case 'off': return <i>off</i>;
    default: return <u>none</u>;
  }
}
export const FIXTURE_ENTRYPOINT = { fn: Icon, params: [{ kind: 'on' }], sequentialRenders: [{ kind: 'on' }, { kind: 'off' }, { kind: 'none' }] };
