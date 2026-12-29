// Run the same proved rules as the live adapters, without opening sockets or taking leases.
import { startRelay } from '../../packages/contract/resilience/index.ts';
import type { ProvedRelayEvent } from '../../packages/contract/reliability.api.ts';
import type { SimConfig } from '../../packages/dst/index.ts';
import { count, name, record, rows } from './input.ts';

export const modelUsage = `  leases CLAIMS.json             try all arrival orders for up to five concurrent claims
  relay TRACE.json               replay a relay from cold start and require flow
  writes RESPONSES.json          classify external write outcomes
  session PLAN.json              compare the built-in reducer with its reference model
`;

export async function leases(input: unknown) {
  const claims = rows(input).map(item => {
    const { owner, path } = record(item, ['owner', 'path']);
    return { owner: name(owner), path: name(path) };
  });
  if (claims.length > 5) throw new Error('expected at most five simultaneous claims');
  const { everyOrder } = await import('../../packages/dst/index.ts');
  const { rattleCores } = await import('../../packages/formal/index.ts');
  const { claimLease, EMPTY_BOOK } = await rattleCores['agent-lease'].load();
  const blocked = new Set<number>();
  const orders = await everyOrder(async pick => {
    let book = EMPTY_BOOK;
    const pending = claims.map((claim, index) => ({ ...claim, index }));
    while (pending.length) {
      const [next] = pending.splice(pick(pending.length), 1);
      if (!next) throw new Error('missing claim');
      // All claims overlap in time. Only ownership and path overlap affect admission.
      const result = claimLease(book, next.owner, next.path, 0, 1);
      if (result.said !== 'yes') blocked.add(next.index);
      book = result.book;
    }
  });
  return { ok: !blocked.size, orders, blocked: [...blocked].toSorted((a, b) => a - b) };
}

function event(item: unknown): ProvedRelayEvent {
  const row = record(item);
  const kind = row['kind'], now = count(row['now']);
  switch (kind) {
    case 'tick': case 'dial': return { kind, now };
    case 'accepted': case 'refused': case 'closed': return { kind, now, epoch: count(row['epoch']) };
    case 'drained': return { kind, now, epoch: count(row['epoch']), bytes: count(row['bytes']) };
    case 'source-bytes': return { kind, now, bytes: count(row['bytes']) };
    case 'credentials-rotated': return { kind, now, version: count(row['version']) };
    default: throw new Error('unknown relay event');
  }
}

export async function relay(input: unknown) {
  const { maxBufferedBytes, maxStallMs, refusalLimit, events } = record(input, ['maxBufferedBytes', 'maxStallMs', 'refusalLimit', 'events']);
  const limits = { maxBufferedBytes: count(maxBufferedBytes, 1), maxStallMs: count(maxStallMs, 1), refusalLimit: count(refusalLimit, 1) };
  const { rattleCores } = await import('../../packages/formal/index.ts');
  const { stepProvedRelay } = await rattleCores['egress-relay'].load();
  let state = startRelay(), flowing = false;
  const actions = rows(events).map(item => {
    const step = stepProvedRelay(state, event(item), limits);
    state = step.state;
    flowing = step.flowing;
    return step.action;
  });
  return { ok: flowing && !actions.some(a => a.kind === 'destroy'), flowing, actions };
}

export async function writes(input: unknown) {
  const { rattleCores } = await import('../../packages/formal/index.ts');
  const { classifyProved } = await rattleCores['external-write'].load();
  const outcomes = rows(input).map(item => {
    const { status, challenged, signedOut, shapeOk } = record(item, ['status', 'challenged', 'signedOut', 'shapeOk']);
    if (typeof challenged !== 'boolean' || typeof signedOut !== 'boolean' || typeof shapeOk !== 'boolean') throw new Error('expected write flags');
    return classifyProved({ status: status === null ? null : count(status, 100, 599), challenged, signedOut, shapeOk });
  });
  return { ok: outcomes.every(outcome => outcome === 'ok'), outcomes };
}

export async function sessionCheck(input: unknown, reducer?: SimConfig['reducer']) {
  const plan = record(input, ['depth', 'sessions', 'seed']);
  const depth = count(plan['depth'], 1, 5), sessions = count(plan['sessions'], 1, 10_000), seed = count(plan['seed'], 0, 0xffffffff);
  const { DEFAULT_SIM, exhaustive, hunt, modelReduce } = await import('../../packages/dst/index.ts');
  const config = { ...DEFAULT_SIM, reducer: reducer ?? DEFAULT_SIM.reducer, model: modelReduce };
  const bounded = exhaustive(config.reducer, { depth, oracle: 'model' });
  const swarm = hunt(sessions, seed, 'magnitude', config);
  return { ok: !bounded.counterexample && swarm.failingSeed === null, bounded, sessions: swarm.sessions,
    failingSeed: swarm.failingSeed, violations: swarm.first?.violations ?? [] };
}
