# Checks for an app

Each takes the app's folders as settings, so it runs on any repo. A check that saw nothing says NOT MEASURED, not pass.

## What production loads, and what can be deleted

`node bin/siso.ts connected-check --census --repo DIR --config FILE [--strict] [--explain FILE]`

Settings and output: [packages/code-grader/README.md](../packages/code-grader/README.md).

## Every screen call has a route on the server

`node bin/siso.ts screen-calls --repo DIR --config FILE [--json]`

Reads `fetch`, `api.post` and your own helpers against routes, OpenAPI files and `path === '/x'` comparisons. It reads source
and sends nothing. Settings, under `routeWire`:

```json
{ "routeWire": { "clientRoots": ["src"], "serverRoots": ["src/server"], "manifests": [], "ignorePrefixes": [],
  "helpers": { "get": "GET", "send": "POST" }, "clientPrefixes": ["/api"],
  "routeVariables": ["path"], "routeMatchers": ["is"] } }
```

It also counts what it could not prove: calls whose address is built elsewhere, and calls that only a path prefix answers.
