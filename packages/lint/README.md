# lint

The lint rules every SISO repo shares: oxlint, ast-grep and tsgolint settings, a cache for knip, and a count of test mocks that may only go down.

`npm run typecheck:fast` checks types with the fastest TypeScript here (Go, else JavaScript) and keeps what it learned in `.out/typecheck`.
`npm run typecheck:fast -- --parity` runs both compilers from nothing and is red when their answers differ.
