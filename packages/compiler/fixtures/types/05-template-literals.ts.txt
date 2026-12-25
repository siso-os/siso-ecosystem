// A route is taken apart by a template literal type.
// @expect: TS2353, TS2741
type Params<S extends string> = S extends `${string}:${infer P}/${infer Rest}` ? P | Params<`/${Rest}`> : S extends `${string}:${infer P}` ? P : never;
declare function go<S extends string>(route: S, params: Record<Params<S>, string>): void;
go('/users/:id/posts/:post', { id: '1', post: '2' });
go('/users/:id/posts/:post', { id: '1' });
go('/users/:id', { id: '1', post: '2' });
export {};
