export default {
  // What you type to start it, and its settings by the names they have there. Nothing else from outside reaches it.
  start: 'node packages/truth/fixtures/repeat-site/server.mjs',
  settings: ({ port }) => ({ PORT: port, FAULT: process.env.FAULT ?? '' }),

  // Two people who may both make things: 0 and 1.
  enter: (ask, who) => ask('POST', '/enter', { who }),
  // One thing with this name, and the number of the request.
  make: (ask, name, key) => ask('POST', '/orders', { name }, { 'Idempotency-Key': key }),
  list: (ask) => ask('GET', '/orders'),
};
