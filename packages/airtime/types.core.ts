// Airtime branded types and strict boundary parsers. Pure: no clock, randomness, or I/O.
import type { MonotonicMs, Parsed } from '../contract/index.ts';
import { err, ok } from '../contract/index.ts';

declare const airtimeBrand: unique symbol;
export type AirtimeBrand<T, Name extends string> = T & { readonly [airtimeBrand]: Name };

/** Non-negative integer kilobits per second (kbps). */
export type Kbps = AirtimeBrand<number, 'Kbps'>;
/** Non-negative integer microseconds (us). */
export type Micros = AirtimeBrand<number, 'Micros'>;
/** Non-negative floating milliseconds for RTT/latency measurements. */
export type RttMs = AirtimeBrand<number, 'RttMs'>;

export type CongestionSource = 'idle' | 'air' | 'line' | 'both';
export type BufferbloatGrade = 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
export type BlameVerdict = 'OURS' | 'LAPTOP' | 'NOT_OURS' | 'HUB_DOWN';
export type HostOs = 'linux' | 'darwin';
export type LinkMedia = 'wifi' | 'wired';

export type { MonotonicMs, Parsed };

export function parseKbps(raw: unknown): Parsed<Kbps> {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100_000_000) {
    return err(`airtime: expected finite kbps in [0, 100000000], got ${String(raw)}`);
  }
  return ok(Math.round(raw) as Kbps);
}

export function parseMicros(raw: unknown): Parsed<Micros> {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 60_000_000) {
    return err(`airtime: expected finite micros in [0, 60000000], got ${String(raw)}`);
  }
  return ok(Math.round(raw) as Micros);
}

export function parseRttMs(raw: unknown): Parsed<RttMs> {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 60_000) {
    return err(`airtime: expected finite rttMs in [0, 60000], got ${String(raw)}`);
  }
  return ok(raw as RttMs);
}

export function kbps(n: number): Kbps {
  return Math.max(0, Math.round(n)) as Kbps;
}

export function micros(n: number): Micros {
  return Math.max(0, Math.round(n)) as Micros;
}

export function rttMs(n: number): RttMs {
  return Math.max(0, n) as RttMs;
}
