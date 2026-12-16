# acme

Orders service. Slices live in packages/; each is entered through its index.ts. Specs in specs/ are black-box only.
Run `npm test`. Money is integer minor units. Every write carries an Idempotency-Key.
