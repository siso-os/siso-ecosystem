// JSX: missing, extra and generic props, children and keys.
// @jsx: preserve
// @filename: jsx.d.ts
declare namespace JSX {
  interface Element { readonly tag: string }
  interface ElementChildrenAttribute { children: {} }
  interface IntrinsicAttributes { key?: string | number }
  interface IntrinsicElements { p: { title?: string; children?: unknown }; input: { value: string; onChange(event: { value: string }): void } }
}
// @filename: app.tsx
// @expect: TS2322, TS2339, TS2551, TS2604
function List<T>(props: { items: readonly T[]; children: (item: T) => JSX.Element }): JSX.Element { return <p>{props.items.map(props.children)}</p>; }
const fine = <List items={[1, 2]}>{(n) => <p key={n}>{n.toFixed()}</p>}</List>;
const wrong = <List items={['a']}>{(s) => <p title={s.length}>{s}</p>}</List>;
const missing = <List items={[1]} />;
const input = <input value="a" onChange={(event) => event.value.toFixed()} />;
const unknownTag = <blink />;
const notOne = { a: 1 };
const odd = <notOne.a />;
export { fine, wrong, missing, input, unknownTag, odd };
