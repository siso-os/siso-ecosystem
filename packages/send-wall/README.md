# send-wall: a message leaves only with the owner's yes, and leaves a receipt

The app library (`foundation.js`) ships this as the plug `send-wall`. It puts the rules of [`comms-gate`](../comms-gate/README.md) in front
of every message a running app sends. It needs `ports.sql` and the tables from `schema()`.

```ts
// Once, when the owner agrees on a screen that only the owner can open.
const id = grantSendConsent(ports, { approver: owner.name, tenant: 'one', channel: 'email', audience: 'client' });

// In the transaction that queues the message. Throws `Refused`, with the reasons, when it may not go.
app.run('send', { phase: 'before', id: message.id, channel: 'email', audience: 'client', criticality: 'transactional',
  recipient, timeZone: 'Asia/Ho_Chi_Minh', subject, body, firstContact: false, tenant: { id: 'one', brand: 'One', otherBrands } });

// When the provider answers, and again when it confirms.
app.run('send', { phase: 'after', id: message.id, status: 'sent', providerId });
app.run('send', { phase: 'after', id: message.id, status: 'delivered' });
```

- **Standing consent.** One yes covers every later message of that tenant, channel and audience until `until` or `revokeSendConsent`.
  Writing to a stranger, or in quiet hours in an emergency, needs its own yes (`firstContact`, `emergency`). An internal consent names an
  address or `@domain`, so that calling a client "internal" gets a message nowhere.
- **The wall.** Quiet hours where the reader is, other tenants' names and people, secrets, sign-in links and internal links: all of
  `comms-gate`, and whatever is added there later. The time is the app's own clock, not the caller's.
- **Receipts.** A message goes once. It may go again only after `failed`. `sent` and `delivered` need the provider's id, and a late answer
  never moves a message back. `lateReceipts(ports)` lists the ones with no proof that they arrived.
- **Kept:** ids, times and states. Never the words, and never who it was for.

An app that does not want it: `createFoundation(ports, { off: ['send-wall'] })`. Its record then says that it is switched off.
