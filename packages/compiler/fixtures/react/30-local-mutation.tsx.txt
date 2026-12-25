export function Groups({ words, extra }: { words: string[]; extra: string }) {
  const groups = new Map<string, string[]>();
  for (const word of words) {
    const list = groups.get(word[0] ?? '') ?? [];
    list.push(word);
    groups.set(word[0] ?? '', list);
  }
  const keys = [...groups.keys()];
  keys.push(extra);
  return <p>{keys.join()} {groups.size}</p>;
}
export const FIXTURE_ENTRYPOINT = {
  fn: Groups, params: [{ words: [], extra: '' }],
  sequentialRenders: [{ words: ['ab', 'ac', 'b'], extra: 'x' }, { words: ['ab', 'ac', 'b'], extra: 'y' }, { words: ['z'], extra: 'y' }],
};
