type User = { name?: { first?: string }; tags?: string[] };
export function Card({ user }: { user: User | null }) {
  const first = user?.name?.first ?? 'nobody';
  return <p title={user?.tags?.[0]}>{first} {user?.tags?.length ?? 0}</p>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Card, params: [{ user: null }],
  sequentialRenders: [{ user: null }, { user: { name: {} } }, { user: { name: { first: 'Ada' }, tags: ['x', 'y'] } }, { user: null }],
};
