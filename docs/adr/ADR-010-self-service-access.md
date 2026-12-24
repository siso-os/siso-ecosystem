# ADR-010 · A client gives access by themselves, and sees where their work stands

Proposed 2026-12-24.

A pattern for an agency or a platform that works in its clients' own Cloudflare accounts. It replaces two habits: asking a client
to paste a key into a chat, and answering "how is it going?" by hand. This is a design, not a package: nothing here has been run
against a live account. What Cloudflare's own pages say is marked with its source; read them again before you build.

## Part 1: access without anyone sending a key

```
client's browser ── prefilled link ──> Cloudflare: the client reads the list, presses Create
        │ pastes the token once, into a form on your site (TLS, never a chat, a mail or a ticket)
        v
   the vault ── verify ── refuse what is too wide ── seal ── forget the clear text
        ^
   the broker ── one job, one resource, minutes ──> a short-lived key ──> the worker or agent that does the job
```

1. **The link asks for the least.** A template link opens Cloudflare's own form with the permissions filled in; the client still
   presses the button. The account form is `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=<encoded JSON>&name=<name>`,
   with `[{"key":"dns","type":"edit"}]` as the list
   [PRIMARY: https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/]. On the user form a key it does
   not know is dropped without a word, so step 3 checks what really came back.
2. **An account token, not a person's.** It keeps working when the person who made it leaves
   [PRIMARY: https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/]. Making one needs an administrator, or
   a member allowed to provision tokens. A few products do not take account tokens yet; that page lists them.
3. **Check before you keep.** Ask `GET /accounts/{account_id}/tokens/verify` (the user address does not know account tokens), then try one
   harmless read for each permission you need. Missing one: show the client the link again and name what was missing. Then try one read you
   should *not* have: when that works the token is too wide, so refuse it and say so.
4. **Seal it.** Encrypt with a key that lives in another system than the database. Store who gave it, for what, and when it ends. The
   page that took it never shows it again, and no log, error or screenshot holds more than its last four characters.
5. **Nobody holds the parent.** A job asks the broker for `{ client, capability, resource, minutes }`. The broker looks the
   capability up in a fixed table, and hands out a key for that alone.
6. **The way out is as easy as the way in.** One button ends every key you made and then the parent, and tells the client where in
   Cloudflare they can do the same without you. Try it on day one, on a real account, not on the day you need it.

### The one that needs care: a token that makes tokens

Short-lived children can be made with `POST /accounts/{account_id}/tokens`, with `expires_on` and an address list in `condition`
[PRIMARY: https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/]. The parent then needs the permission to edit API
tokens. Treat such a parent as the key to the whole account: Cloudflare warns that a user token of this kind can make tokens for
anything its user can reach. So:

- Prefer not to ask for it. For files, R2 gives temporary keys from an ordinary scoped token
  [PRIMARY: https://developers.cloudflare.com/r2/api/tokens/]. For one job a week, one narrow token with an end date is simpler.
- When you do need it: that token has no other permission, works only from the broker's own addresses, and is used by one program.
  An agent or a model never sees it, not even in its environment.
- The broker builds each request from its table. A caller names a capability; it never sends a policy, a permission id or a resource string.
- A child that is not ended by its own clock is swept: each hour, list the tokens with your prefix, and end those no open job owns.

### What must be true, and how to try to break it

| Always | Try this on a test account |
| --- | --- |
| No clear key outside the form, the vault and the job | Paste a marked token, run every path, then search logs, errors, traces and backups for it |
| A key reaches one client only | With client A's session ask for B's resource, by id, by name and by an encoded name |
| Too wide is refused | Give a token with every permission |
| An ended key is dead | End it, then use it from a job that was already running |
| Two presses make one key | Send the same form twice at once: use `doOnce` from `packages/contract` |
| The broker being down stops new work, and nothing else | Stop it during a job |

## Part 2: a status desk the client reads

One page for each client, from the same records the team works from. Nobody writes reports for it.

- **Four things on it, in this order.** What needs *you* (one button each), what we are doing now, what was finished with a link to
  see it, and what is waiting and for whom. When nothing needs them, it says so.
- **A row has a state, never a feeling.** `asked → started → ready to look at → live`, or `waiting for <name>`. `live` is written by a
  check that opened the live thing, not by the person who built it.
- **Every line has a time and an owner**, and a page whose source has gone quiet says since when. An old page that looks fresh is worse than none.
- **Words for the client are a field of their own.** Internal notes, other clients' names, costs, keys and stack traces cannot
  reach the page, because the page's query does not select them. Test it: put a marked word in every internal field, then look for it on the page.
- **What a client types there is a stranger's text.** Before any model reads it, it goes through `packages/llm-fence`.
- **One message a day at most**, made from what changed on the page. The page is the truth; the message points at it.
- **Sign-in**: a link by mail that works once and dies in minutes, then a session bound to one client. A page address is never the secret.

## The first day, for the client

1. They open one link and sign in. The desk shows one thing: "Give us access", with the list of what we will and will not be able to do.
2. They press through to Cloudflare, create, and paste. The desk checks at once and says "It works" or what is missing.
3. The first finished thing appears while they are still there: a small read-only check of their site, so that they have seen the desk work.
4. The "End our access" button is on the same page from that moment.

Build it in that order too: the check and the end button come before the first capability, and the desk before the second client.
