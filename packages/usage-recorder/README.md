# usage-recorder: which pages people open and which buttons they press

A product needs one import, one route and one table.

```ts
// 1. The import, once in each app of the product
import { startUsage } from './packages/usage-recorder/recorder.ts';
startUsage({ app: 'office', endpoint: '/api/usage' });

// 2. The route, on the server
import { createUsage } from './packages/usage-recorder/usage.ts';
const usage = createUsage({ query: async (sql, values) => (await pool.query(sql, values)).rows }, {
  apps: { office: { pages: ['/', '/orders', '/orders/:id'] } },   // your apps, and the pages each one has
  who: async (request) => sessionOf(request),                     // { id, role, scope? } from your session, or null
  mayRead: (person) => can(person, 'usage.read'),                 // who may read everybody's usage
});
const answer = await usage.handle(request);                       // a Response, or null: not for us, carry on
```

3\. The table: put `usage.sql` in a new migration. It runs on PostgreSQL and on SQLite.

Get it with `node bin/siso.ts adopt --add usage-recorder <your repo>` from a Bedrock checkout: it copies these files to
`packages/usage-recorder` with their test, and `adopt --upgrade` brings later versions. It depends on nothing.

## Read it

`GET /api/usage?days=30&app=&role=&who=` answers those `mayRead` lets in: pages, presses, steps from page to page, pages nobody
opened, by role, by person and by day. `who` is an id or part of a name. From a terminal:

```
USAGE_TOKEN=... node packages/usage-recorder/read.ts --url https://app.example.com/api/usage --days 30 --who olive
```

`USAGE_COOKIE` works in its place. `--json` gives the whole answer, for an agent.

## What it promises

- **Who and role come only from `who(request)`.** A browser that names a person is refused with 422.
- **No ids, tokens or names in a page.** The table takes only pages on your list. The rest is counted as `(another page)`: when that
  number grows, a page is missing from the list.
- **No typed text.** A field is `[field]`. A control in a table, a list or beside a picture is only its kind, such as `[button]`.
- **Under 3 KB in the browser,** measured by a test.
- **A lost count costs nobody the page.** Nothing is sent twice, and the browser gets 204 when your database is down. `onLost` tells you.

A label is a guess: a button outside a list that shows a person's name, or something they typed, looks like any other button.
Give the server `people` and names are cut there, whatever the browser sent. Put `data-use-off` on what shows typed text.

## Settings

| In the page | |
|---|---|
| `pagesOnly` | `true`, or a function asked at every press: no presses while it says so, for example while somebody is live on camera |
| `page` | the page, when the address does not say it |
| `knownNames` | names on the screen, so that no label with one leaves the browser |
| `headers` | for an app that signs in with a header and not a cookie |
| `usage.step('address')` | a step of a form that the address does not show; put `/join/address` on the list |
| `data-use="Open profile"` | names a control on purpose |
| `data-use-data`, `data-use-off` | this box holds data; record nothing in here |

| On the server | |
|---|---|
| `apps.<app>.pagesOnly`, `apps.<app>.signedOut` | keep no presses; take counts from people who are not signed in (a sign-up form) |
| `pagesOnly(person, app)` | the same quiet time, held by the server, whatever the browser sends |
| `people(scope)` | `{ id, name }` of a tenant's people: cut from labels, shown to a reader, never stored. Asked every five minutes at most |
| `signedOutScope` | the tenant that signed-out people count under |
| `keepDays` | 90: then single events become one total a day, by themselves, on the first count of a day |
| `onLost` | told when something could not be kept |

A server without `Request` (plain `node:http`) can make one in three lines, or call `usage.record(person, message)` and
`usage.summary(scope, { days: 30 })`; then it checks the size, the rate and `mayRead` itself. On SQLite, `query` is
`(sql, values) => db.prepare(sql.replaceAll('$', '?')).all(...values)`.

Each tenant's rows carry its `scope`, and a reader only ever gets their own. If your database walls tenants by row security, add your
policy on that column, and let `tidy` past it. The limit of 120 messages a minute for each person is held in memory, by each server.

Tell your people that you count this. It is not session replay, heat maps, A/B tests or marketing.
