// Generators, async iteration and what await gives back.
// @target: es2022
// @lib: es2022,esnext.disposable
// @expect: TS2322, TS2488, TS2504, TS2741
function* count(): Generator<number, string, boolean> { const more: string = yield 1; return more; }
async function* pages(): AsyncGenerator<string> { yield 'a'; yield 1; }
async function read(): Promise<number> {
  for await (const page of pages()) page.toUpperCase();
  for await (const n of { length: 1 }) void n;
  for (const page of pages()) void page;
  const text = await Promise.all([Promise.resolve(1), 'x' as const]);
  const [a, b]: [string, 'x'] = text;
  using handle = { close(): void {} };
  return Promise.resolve(`${a}${b}`);
}
export { count, read };
