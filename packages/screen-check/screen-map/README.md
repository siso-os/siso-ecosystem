# screen-map: open every screen, as every person who uses it

`siso screen-map` walks the screens a map names (`walkScreens`), `mapGaps` holds that map against the code, and `provePlants` proves the
walk finds planted mistakes. The two walks below need no map. Browser, cookies and the read-only guard come from `packages/ui-verify`.

## Every screen a role is offered (`role-walk`)

Signs in as each role, opens every link on its menu, and opens the screens it must not have. Every visit is a fresh browser that only reads.

```sh
node packages/screen-check/screen-map/bin/siso-walks.ts role-walk --url http://127.0.0.1:3000 --manifest roles.json [--json]
```

```json
{
  "home": "/",
  "menu": "nav a[href]",
  "denied": "^Ask the owner for access$",
  "roles": [
    { "name": "owner", "cookieFile": "owner.cookies", "offered": ["/reports"] },
    { "name": "cook", "cookieFile": "cook.cookies", "blocked": ["/reports", "/settings/pay"] },
    { "name": "visitor", "blocked": ["/reports"] }
  ]
}
```

- A cookie file is mode 0600, one `name=value` a line, found from the manifest's folder. Never commit one. In code a role may sign in by
  itself with `signIn(page, base)`.
- An offered screen fails on 4xx, 5xx, a sign-in form, a trip back to the start, a heading that refuses, an uncaught error, an empty page,
  one that never stops loading, or data refused behind it. Write `denied` if your app says no in other words.
- A blocked screen passes on 401, 403, 404, a sign-in, another address, or a heading that refuses. Breaking is not refusing.
- A blocked address that no other role can open is a finding, because a misspelt one is "blocked" for everybody. So is a role without a
  menu, because after a session runs out everything is blocked.

## Fields that stay put (`form-walk`)

```sh
node packages/screen-check/screen-map/bin/siso-walks.ts form-walk --url http://127.0.0.1:3000/orders/new [<page>...] [--cookie-file me.cookies] [--json]
```

Types into every field with real keys and looks after each: is the keyboard still there, is the text what was typed, does the next key go to
the end, is the field where it was? It waits half-way and at the end, when a late save or refresh would wipe it. A field that tidies what is
typed (`4,821`) is fine. It submits nothing, but what the page saves by itself while you type is saved, so it opens loopback and `dev.*`
only. Dates, choices and files are listed as left out.

Both exit 0 clean, 1 with findings, 2 when they could not run. In code: `walkRoles` and `walkForms`.
