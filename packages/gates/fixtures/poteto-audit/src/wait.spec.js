// Planted: a fixed sleep and a focused test.
import { test } from 'node:test';
test.only('waits', async () => { await new Promise((r) => { setTimeout(r, 1000); }); });
