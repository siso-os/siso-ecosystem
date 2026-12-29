// Model a cutover plan and retry safety without writing a ledger or performing the effects.
import { randomBytes } from 'node:crypto';
import type { OwnershipRecord } from '../../packages/deploy/index.ts';
import { count, name, record, rows } from './input.ts';

export const durabilityUsage = `  ownership PLAN.json            simulate a legacy-to-target handoff
  redelivery PLAN.json           stress a FIFO idempotency window across restarts
`;

export async function ownership(input: unknown) {
  const { resourceId, steps } = record(input, ['resourceId', 'steps']);
  const id = name(resourceId);
  const { admitOwnership, signDrainReceipt, transitionOwnership } = await import('../../packages/deploy/index.ts');
  // Ephemeral authorities only. A plan describes the side reporting a drain, never a production signature.
  const keys = { ledger: randomBytes(32), legacy: randomBytes(32), target: randomBytes(32) };
  let current: OwnershipRecord = transitionOwnership(null, { resourceId: id, expectedEpoch: 0, to: 'legacy-owned' }, keys);
  for (const item of rows(steps)) {
    const { to, epoch, drained } = record(item, ['to', 'epoch', 'drained']);
    const expectedEpoch = count(epoch, 1);
    if (to !== 'draining-legacy' && to !== 'both-disabled' && to !== 'target-owned') throw new Error('unknown handoff state');
    if (drained !== undefined && drained !== 'target' && drained !== 'legacy') throw new Error('unknown drain side');
    try {
      const proof = drained ? { receipt: signDrainReceipt(keys[drained], id, expectedEpoch, drained) } : {};
      current = transitionOwnership(current, { resourceId: id, expectedEpoch, to, ...proof }, keys);
    } catch (error) { return { ok: false, epoch: current.epoch, reason: String(error) }; }
  }
  return { ok: admitOwnership(current, id, 'target', current.epoch, keys), epoch: current.epoch, state: current.state };
}

interface Delivery { id: string; key: string }
function ledger(capacity: number) {
  const seen = new Map<string, string>(), applied = new Set<string>();
  let error: string | null = null;
  function apply({ id, key }: Delivery) {
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior !== id) error ??= 'key collision';
      return;
    }
    if (applied.has(id)) error ??= 'duplicate effect';
    applied.add(id);
    seen.set(key, id);
    const oldest = seen.keys().next().value;
    if (seen.size > capacity && oldest !== undefined) seen.delete(oldest);
  }
  return { apply, error: () => error, signature: () => [...seen.keys()] };
}

export async function redelivery(input: unknown) {
  const plan = record(input, ['deliveries', 'capacity', 'seed', 'runs']);
  const deliveries = rows(plan['deliveries']).map(item => {
    const { id, key } = record(item, ['id', 'key']);
    return { id: name(id), key: name(key) };
  });
  if (deliveries.length > 64) throw new Error('expected at most 64 deliveries');
  const capacity = count(plan['capacity'], 1), runs = count(plan['runs'], 1, 1000), seed = count(plan['seed'], 0, 0xffffffff);
  const { everyStop, forAll, gen, guidedSearch, shrinkTrace } = await import('../../packages/dst/index.ts');
  const replay = (trace: readonly Delivery[]) => {
    const state = ledger(capacity);
    for (const event of trace) state.apply(event);
    return { failed: state.error() !== null, signature: state.signature() };
  };
  let restart;
  try {
    restart = await everyStop({
      world: () => ledger(capacity),
      start: (world, life) => {
        const port = life.on(world, 'ledger');
        for (const event of deliveries) port.apply(event);
      },
      holds: world => { const error = world.error(); if (error) throw new Error(error); },
    }, { breaks: 1 });
  } catch (error) { restart = { error: String(error) }; }
  const pick = gen.oneOf(deliveries);
  let propertyFailure = null;
  try { forAll(gen.array(pick, deliveries.length * 2), trace => !replay(trace).failed, { runs, seed }); }
  catch (error) { propertyFailure = String(error); }
  const search = guidedSearch<Delivery[]>({
    seed, budget: runs, random: rng => [pick(rng)], mutate: (trace, rng) => [...trace, pick(rng)], run: replay,
  });
  const witness = search.found ?? (replay(deliveries).failed ? deliveries : null);
  const minimal = witness && shrinkTrace(witness, trace => replay(trace).failed, 'local');
  return { ok: !('error' in restart) && !propertyFailure && !witness, restart, propertyFailure, search, minimal };
}
