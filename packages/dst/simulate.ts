// The simulator: seeded clients send session commands through a chaotic network to the pure core.
// A session is split in two so a failure can be shrunk: planSession(seed) draws the command plan, runPlan executes
// it. Every run counts its clock events (`ops`): the cost budget is an op count, never wall time.
// Optional, and off by default so every pinned digest stays put: `model` runs the reference model in lockstep (a
// divergence is the violation `model-divergence`), `kinds` restricts the command alphabet (swarm testing), and a
// Catalog passed to runPlan records always/sometimes properties and drives the BUGGIFY points below.
import { invariant, must, parseCents } from '../contract/index.ts';
import { requireRuns } from '../contract/contract.api.ts';
import { SimulationClock } from './clock.ts';
import { CHAOS, SimulatedNetwork } from './network.ts';
import { SeededRng } from './rng.ts';
import { newSession, reduce, stamp, violations } from './demo-session-core.ts';
import { divergence } from './model.ts';
import type { Catalog } from './catalog.ts';
import type { NetworkFaults } from './network.ts';
import type { Command, CommandDraft, Reducer, Session } from './demo-session-core.ts';

export type SimConfig = {
  readonly rooms: number;
  readonly commands: number;
  readonly faults: NetworkFaults;
  readonly reducer: Reducer;
  /** Resends of a rate-limited command before the client gives up. */
  readonly maxResends: number;
  readonly maxEvents: number;
  /** The reference model, run beside `reducer` on every delivery (the differential oracle). */
  readonly model?: Reducer;
  /** false: the drawn server partition is never applied (swarm testing). Default: applied. */
  readonly partition?: boolean;
  /** The command kinds this session may draw (swarm testing); weights follow KINDS. Default: all. */
  readonly kinds?: readonly Command['kind'][];
};

export const DEFAULT_SIM: SimConfig = { rooms: 3, commands: 24, faults: CHAOS, reducer: reduce, maxResends: 3, maxEvents: 10_000 };

/** The drawn input of one session: when each command is sent, and when the server link is cut and healed. */
export type Plan = {
  readonly seed: number;
  readonly commands: readonly { readonly at: number; readonly draft: CommandDraft }[];
  readonly cut: { readonly at: number; readonly healAfter: number } | null;
};

export type SimResult = {
  readonly seed: number;
  readonly violations: readonly { readonly step: number; readonly broken: readonly string[] }[];
  readonly applied: number;
  readonly rejected: number;
  readonly duplicates: number;
  readonly ops: number;
  /** Commands the reducer saw, in delivery order (duplicates included): a pure core replays from this alone. */
  readonly delivered: readonly CommandDraft[];
  readonly traceHash: string;
  readonly final: Session;
};

export const KINDS = ['go-live', 'go-live', 'start-private', 'end-private', 'go-off-air', 'tip', 'tip', 'tip'] as const;

/** Every property the simulator can assert, so a catalog reports the ones a run never reached. */
export const SIM_PROPERTIES = {
  always: ['invariants-hold', 'model-agrees'],
  sometimes: ['duplicate-delivered', 'go-live-refused-by-private', 'tip-refused-off-air', 'rate-limited-then-applied', 'late-delivery-applied', 'private-show-ran'],
  buggify: ['client.late-send', 'client.ack-lost-resend', 'server.slow-heal'],
} as const;

function fnv1a(hash: number, text: string): number {
  let h = hash;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

function draft(rng: SeededRng, rooms: readonly string[], n: number, kinds: readonly Command['kind'][]): CommandDraft {
  const kind = rng.pick(kinds);
  const base = { id: `c${n}`, room: rng.pick(rooms) };
  if (kind === 'tip') return { ...base, kind, cents: must(parseCents(rng.int(1, 5000))) };
  return { ...base, kind };
}

const roomIds = (config: SimConfig): string[] => Array.from({ length: config.rooms }, (_, i) => `r${i}`);

export function planSession(seed: number, config: SimConfig = DEFAULT_SIM): Plan {
  const rng = new SeededRng(seed);
  rng.fork(); // stream 1 belongs to the network (runPlan), so plan draws never shift when execution changes
  const rooms = roomIds(config);
  const commands: { at: number; draft: CommandDraft }[] = [];
  let at = 0;
  for (let n = 0; n < config.commands; n++) {
    at += rng.int(0, 40);
    commands.push({ at, draft: draft(rng, rooms, n, config.kinds ? KINDS.filter((k) => config.kinds?.includes(k)) : KINDS) });
  }
  const cut = { at: rng.int(0, at), healAfter: rng.int(1, 120) }; // drawn either way, so no later draw shifts
  return { seed, commands, cut: config.partition === false ? null : cut };
}

export function runPlan(plan: Plan, config: SimConfig = DEFAULT_SIM, catalog?: Catalog): SimResult {
  const netRng = new SeededRng(plan.seed).fork();
  const retryRng = netRng.fork();
  const clock = new SimulationClock();
  const network = new SimulatedNetwork<CommandDraft>(clock, netRng, config.faults);
  let session = newSession(roomIds(config));
  let modelSession = session;
  const order = new Map(plan.commands.map((c, i) => [c.draft.id, i]));
  const limited = new Set<string>();
  let maxApplied = -1;
  catalog?.beginSeed(plan.seed);
  const found: { step: number; broken: string[] }[] = [];
  let applied = 0;
  let rejected = 0;
  let duplicates = 0;
  let hash = 0x811c9dc5;
  let step = 0;
  const delivered: CommandDraft[] = [];

  const transmit = (draftCmd: CommandDraft, resendsLeft: number): void => {
    network.send('server', draftCmd, (delivery) => {
      if (delivery.kind === 'rate-limited') {
        limited.add(delivery.message.id);
        if (resendsLeft > 0) clock.schedule(retryRng.int(10, 100), () => transmit(draftCmd, resendsLeft - 1));
        return;
      }
      delivered.push(delivery.message);
      const cmd = stamp(delivery.message, clock.now());
      const result = config.reducer(session, cmd);
      session = result.session;
      const expected = config.model ? config.model(modelSession, cmd) : null;
      const diverged = expected ? divergence(result, expected, cmd) : null;
      if (expected) modelSession = expected.session;
      step++;
      if (result.outcome === 'applied') applied++;
      else if (result.outcome === 'rejected') rejected++;
      else duplicates++;
      hash = fnv1a(hash, `${clock.now()}|${delivery.message.id}|${result.outcome}|${result.reason};`);
      const broken = [...violations(session), ...(diverged ? ['model-divergence'] : [])];
      if (broken.length > 0) found.push({ step, broken });
      if (catalog) {
        const index = order.get(cmd.id) ?? -1;
        catalog.always('invariants-hold', violations(session).length === 0);
        catalog.always('model-agrees', diverged === null);
        catalog.sometimes('duplicate-delivered', result.outcome === 'duplicate');
        catalog.sometimes('go-live-refused-by-private', cmd.kind === 'go-live' && result.reason.endsWith('a private show is running'));
        catalog.sometimes('tip-refused-off-air', cmd.kind === 'tip' && result.reason.endsWith('is off-air'));
        catalog.sometimes('rate-limited-then-applied', result.outcome === 'applied' && limited.has(cmd.id));
        catalog.sometimes('late-delivery-applied', result.outcome === 'applied' && index < maxApplied);
        catalog.sometimes('private-show-ran', session.rooms.some((r) => r.mode === 'private'));
        if (result.outcome === 'applied') maxApplied = Math.max(maxApplied, index);
        // BUGGIFY: the ack of an applied command is lost and the client resends it, as a real client would.
        if (result.outcome === 'applied' && catalog.buggify('client.ack-lost-resend')) clock.schedule(retryRng.int(1, 400), () => transmit(delivery.message, 0));
      }
    });
  };

  for (const c of plan.commands) {
    // BUGGIFY: a client stalls before sending (GC pause, a slow phone), so its command lands far behind later ones.
    const stall = catalog?.buggify('client.late-send') ? 300 + retryRng.int(0, 700) : 0;
    clock.schedule(c.at + stall, () => transmit(c.draft, config.maxResends));
  }
  if (plan.cut) {
    const { at } = plan.cut;
    // BUGGIFY: the partition heals ten times later than drawn.
    const healAfter = plan.cut.healAfter * (catalog?.buggify('server.slow-heal') ? 10 : 1);
    clock.schedule(at, () => network.setPartition('server', true));
    clock.schedule(at + healAfter, () => network.setPartition('server', false));
  }
  const ops = clock.runUntilIdle(config.maxEvents);
  invariant(clock.pending === 0, `runPlan(${plan.seed}): event budget ${config.maxEvents} exhausted`);
  return { seed: plan.seed, violations: found, applied, rejected, duplicates, ops, delivered, traceHash: hash.toString(16).padStart(8, '0'), final: session };
}

export const simulateSession = (seed: number, config: SimConfig = DEFAULT_SIM): SimResult => runPlan(planSession(seed, config), config);

export type BatchResult = { readonly sessions: number; readonly failingSeeds: readonly number[]; readonly applied: number; readonly ops: number; readonly digest: string };

/** Runs `count` sessions with seeds baseSeed, baseSeed+1, ...; the digest pins the whole batch. */
export function simulateMany(count: number, baseSeed: number, config: SimConfig = DEFAULT_SIM): BatchResult {
  requireRuns('simulateMany count', count);
  const failingSeeds: number[] = [];
  let applied = 0;
  let ops = 0;
  let digest = 0x811c9dc5;
  for (let i = 0; i < count; i++) {
    const r = simulateSession(baseSeed + i, config);
    applied += r.applied;
    ops += r.ops;
    digest = fnv1a(digest, r.traceHash);
    if (r.violations.length > 0) failingSeeds.push(r.seed);
  }
  return { sessions: count, failingSeeds, applied, ops, digest: digest.toString(16).padStart(8, '0') };
}

