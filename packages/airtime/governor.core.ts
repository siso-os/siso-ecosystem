// Adaptive CAKE/dummynet rate governor modeled on lynxthecat/cake-autorate v3.2 + gateway-vs-internet air/line split.
// Pure state machine: takes MonotonicMs and delay samples, returns updated state and target shaper rate.
import type { CongestionSource, Kbps, Micros, MonotonicMs } from './types.core.ts';
import { kbps, micros } from './types.core.ts';

export interface GovernorConfig {
  readonly minKbps: Kbps;
  readonly baseKbps: Kbps;
  readonly maxKbps: Kbps;
  readonly airDelayThresholdUs: Micros;
  readonly lineDelayThresholdUs: Micros;
  readonly windowSize: number;
  readonly triggerCount: number;
  readonly loadHighRatio: number;
  readonly adjustUpFactor: number;
  readonly adjustDownMinFactor: number;
  readonly adjustDownMaxFactor: number;
  readonly decayFactor: number;
  readonly backoffRefractoryMs: number;
  readonly decayRefractoryMs: number;
  readonly baselineAlphaUp: number;
  readonly baselineAlphaDown: number;
  readonly heavyLoadRatio?: number;
  readonly severeDelayMultiplier?: number;
}

export interface GovernorSample {
  readonly now: MonotonicMs;
  readonly gatewayRttUs: Micros;
  readonly internetRttUs: Micros;
  readonly achievedKbps: Kbps;
}

export interface GovernorState {
  readonly rateKbps: Kbps;
  readonly gatewayBaselineUs: Micros;
  readonly internetBaselineUs: Micros;
  readonly airFlags: readonly boolean[];
  readonly lineFlags: readonly boolean[];
  readonly lastBackoffAt: MonotonicMs | null;
  readonly lastDecayAt: MonotonicMs | null;
  readonly initialized: boolean;
}

export interface GovernorStepResult {
  readonly state: GovernorState;
  readonly rateKbps: Kbps;
  readonly congestion: CongestionSource;
  readonly yieldToHouse: boolean;
  readonly gatewayDeltaUs: Micros;
  readonly internetDeltaUs: Micros;
  readonly reason: string;
}

export const LAPTOP_UPLOAD_PRESET: GovernorConfig = {
  minKbps: kbps(12_000),
  baseKbps: kbps(36_000),
  maxKbps: kbps(42_000),
  airDelayThresholdUs: micros(15_000),
  lineDelayThresholdUs: micros(30_000),
  windowSize: 6,
  triggerCount: 3,
  loadHighRatio: 0.75,
  adjustUpFactor: 1.04,
  adjustDownMinFactor: 0.75,
  adjustDownMaxFactor: 0.95,
  decayFactor: 0.99,
  backoffRefractoryMs: 300,
  decayRefractoryMs: 1_000,
  baselineAlphaUp: 0.005,
  baselineAlphaDown: 0.1,
};

export const LAPTOP_DOWNLOAD_PRESET: GovernorConfig = {
  minKbps: kbps(120_000),
  baseKbps: kbps(380_000),
  maxKbps: kbps(440_000),
  airDelayThresholdUs: micros(15_000),
  lineDelayThresholdUs: micros(30_000),
  windowSize: 6,
  triggerCount: 3,
  loadHighRatio: 0.75,
  adjustUpFactor: 1.04,
  adjustDownMinFactor: 0.75,
  adjustDownMaxFactor: 0.95,
  decayFactor: 0.99,
  backoffRefractoryMs: 300,
  decayRefractoryMs: 1_000,
  baselineAlphaUp: 0.005,
  baselineAlphaDown: 0.1,
};

export const MINI_WIFI_DOWNLOAD_PRESET: GovernorConfig = {
  minKbps: kbps(2_000),
  baseKbps: kbps(6_000),
  maxKbps: kbps(12_000),
  airDelayThresholdUs: micros(12_000),
  lineDelayThresholdUs: micros(30_000),
  windowSize: 6,
  triggerCount: 3,
  loadHighRatio: 0.75,
  adjustUpFactor: 1.03,
  adjustDownMinFactor: 0.7,
  adjustDownMaxFactor: 0.92,
  decayFactor: 0.99,
  backoffRefractoryMs: 300,
  decayRefractoryMs: 1_000,
  baselineAlphaUp: 0.005,
  baselineAlphaDown: 0.1,
};

export function createGovernorState(config: GovernorConfig): GovernorState {
  return {
    rateKbps: config.baseKbps,
    gatewayBaselineUs: micros(0),
    internetBaselineUs: micros(0),
    airFlags: [],
    lineFlags: [],
    lastBackoffAt: null,
    lastDecayAt: null,
    initialized: false,
  };
}

function updateBaseline(prev: number, current: number, alphaUp: number, alphaDown: number): Micros {
  const alpha = current < prev ? alphaDown : alphaUp;
  return micros(prev + alpha * (current - prev));
}

function pushWindow(prev: readonly boolean[], value: boolean, limit: number): readonly boolean[] {
  const next = [...prev, value];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

function countTrue(flags: readonly boolean[]): number {
  let n = 0;
  for (const f of flags) {
    if (f) n += 1;
  }
  return n;
}

function clampKbps(value: number, min: Kbps, max: Kbps): Kbps {
  return kbps(Math.min(max, Math.max(min, value)));
}

function classifyCongestion(airHits: number, lineHits: number, trigger: number): CongestionSource {
  const air = airHits >= trigger;
  const line = lineHits >= trigger;
  if (air && line) return 'both';
  if (air) return 'air';
  if (line) return 'line';
  return 'idle';
}

export function stepGovernor(
  state: GovernorState,
  sample: GovernorSample,
  config: GovernorConfig,
): GovernorStepResult {
  if (!state.initialized) {
    const nextState: GovernorState = {
      rateKbps: config.baseKbps,
      gatewayBaselineUs: sample.gatewayRttUs,
      internetBaselineUs: sample.internetRttUs,
      airFlags: [false],
      lineFlags: [false],
      lastBackoffAt: null,
      lastDecayAt: null,
      initialized: true,
    };
    return {
      state: nextState,
      rateKbps: nextState.rateKbps,
      congestion: 'idle',
      yieldToHouse: false,
      gatewayDeltaUs: micros(0),
      internetDeltaUs: micros(0),
      reason: 'baseline_seeded',
    };
  }

  const gatewayDeltaUs = micros(Math.max(0, sample.gatewayRttUs - state.gatewayBaselineUs));
  const rawInternetDelta = Math.max(0, sample.internetRttUs - state.internetBaselineUs);
  // Subtract gateway air delay so WAN line congestion is measured cleanly without double-counting Wi-Fi spikes.
  const internetDeltaUs = micros(Math.max(0, rawInternetDelta - gatewayDeltaUs));

  const airDelayed = gatewayDeltaUs >= config.airDelayThresholdUs;
  const lineDelayed = internetDeltaUs >= config.lineDelayThresholdUs;

  const airFlags = pushWindow(state.airFlags, airDelayed, config.windowSize);
  const lineFlags = pushWindow(state.lineFlags, lineDelayed, config.windowSize);
  let congestion = classifyCongestion(countTrue(airFlags), countTrue(lineFlags), config.triggerCount);

  // Single-spike fast backoff while THIS host is heavy-uploading/downloading:
  // if we are pushing >=50% of ceiling and router/WAN RTT jumps >=2x threshold (e.g. +30ms air / +60ms line),
  // back off on the very first spike instead of letting a 100ms+ burst stall the house for 3 ticks.
  const heavyRatio = config.heavyLoadRatio ?? 0.5;
  const severeMult = config.severeDelayMultiplier ?? 2;
  const isHeavySelfLoad = sample.achievedKbps >= state.rateKbps * heavyRatio;
  const severeAir = isHeavySelfLoad && gatewayDeltaUs >= config.airDelayThresholdUs * severeMult;
  const severeLine = isHeavySelfLoad && internetDeltaUs >= config.lineDelayThresholdUs * severeMult;
  const fastBackoff = congestion === 'idle' && (severeAir || severeLine);
  if (fastBackoff) {
    congestion = severeAir && severeLine ? 'both' : severeAir ? 'air' : 'line';
  }

  const nextGatewayBase = updateBaseline(
    state.gatewayBaselineUs,
    sample.gatewayRttUs,
    config.baselineAlphaUp,
    config.baselineAlphaDown,
  );
  const nextInternetBase = updateBaseline(
    state.internetBaselineUs,
    sample.internetRttUs,
    config.baselineAlphaUp,
    config.baselineAlphaDown,
  );

  let nextRate = state.rateKbps;
  let lastBackoffAt = state.lastBackoffAt;
  let lastDecayAt = state.lastDecayAt;
  let reason = 'hold';

  // House-Active Auto-Yield ("Dad Mode"): if Wi-Fi air or WAN line spikes while THIS host is quiet,
  // someone else in the house is actively using the router -> clamp ceiling to yield immediately.
  const yieldToHouse = congestion !== 'idle' && sample.achievedKbps < config.baseKbps * 0.25;

  if (congestion !== 'idle') {
    const canBackoff = lastBackoffAt === null || sample.now - lastBackoffAt >= config.backoffRefractoryMs;
    if (canBackoff) {
      const excessRatio = Math.min(
        1,
        Math.max(
          gatewayDeltaUs / Math.max(1, config.airDelayThresholdUs * 3),
          internetDeltaUs / Math.max(1, config.lineDelayThresholdUs * 3),
        ),
      );
      const factor = config.adjustDownMaxFactor - excessRatio * (config.adjustDownMaxFactor - config.adjustDownMinFactor);
      const anchor = yieldToHouse
        ? Math.min(state.rateKbps, config.baseKbps * 0.6)
        : Math.min(state.rateKbps, Math.max(config.minKbps, sample.achievedKbps));
      nextRate = clampKbps(anchor * factor, config.minKbps, config.maxKbps);
      lastBackoffAt = sample.now;
      reason = yieldToHouse
        ? `yield_to_house_${congestion}`
        : fastBackoff
          ? `fast_backoff_${congestion}`
          : `backoff_${congestion}`;
    } else {
      reason = `refractory_${congestion}`;
    }
  } else if (sample.achievedKbps >= state.rateKbps * config.loadHighRatio) {
    nextRate = clampKbps(state.rateKbps * config.adjustUpFactor, config.minKbps, config.maxKbps);
    reason = 'ramp_up_high_load';
  } else {
    const canDecay = lastDecayAt === null || sample.now - lastDecayAt >= config.decayRefractoryMs;
    if (canDecay && state.rateKbps !== config.baseKbps) {
      const towardBase =
        state.rateKbps > config.baseKbps
          ? Math.max(config.baseKbps, state.rateKbps * config.decayFactor)
          : Math.min(config.baseKbps, state.rateKbps / config.decayFactor);
      nextRate = clampKbps(towardBase, config.minKbps, config.maxKbps);
      lastDecayAt = sample.now;
      reason = 'decay_toward_base';
    }
  }

  const nextState: GovernorState = {
    rateKbps: nextRate,
    gatewayBaselineUs: nextGatewayBase,
    internetBaselineUs: nextInternetBase,
    airFlags,
    lineFlags,
    lastBackoffAt,
    lastDecayAt,
    initialized: true,
  };

  return {
    state: nextState,
    rateKbps: nextRate,
    congestion,
    yieldToHouse,
    gatewayDeltaUs,
    internetDeltaUs,
    reason,
  };
}

export interface DoubleHopAirtimeInput {
  readonly senderGoodputKbps: Kbps;
  readonly receiverGoodputKbps: Kbps;
  readonly maxAirtimeShare: number;
}

/**
 * Computes safe LAN rate cap when BOTH peers share the same Wi-Fi AP (each byte crosses the air twice).
 * Airtime fraction per kbps = 1/senderGoodput + 1/receiverGoodput.
 */
export function computeDoubleHopLanCapKbps(input: DoubleHopAirtimeInput): Kbps {
  const share = Math.min(0.6, Math.max(0.05, input.maxAirtimeShare));
  const s = Math.max(1_000, input.senderGoodputKbps);
  const r = Math.max(1_000, input.receiverGoodputKbps);
  const effectiveGoodput = 1 / (1 / s + 1 / r);
  return kbps(effectiveGoodput * share);
}
