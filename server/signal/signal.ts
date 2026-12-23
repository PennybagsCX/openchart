// Purpose: Define signal types, thresholds and the chain-neutral subject shape.
//
// A signal is a named market observation with a formula, inputs and thresholds.
// Signals never trade and never hold keys: they describe a condition only.
// Every signal is additive (E6-07) and chain-neutral: a subject is a plain
// venue-qualified market string, never a chain adapter type.

import { Schema } from "effect";

/** The v1 signal types (E6-02). Whale-flow signals stay cut. */
export const SIGNAL_TYPES = ["funding_carry", "level_alert"] as const;
/** Signal type. */
export type SignalType = (typeof SIGNAL_TYPES)[number];

/** A market subject: venue + symbol, e.g. `hyperliquid:BTC`. */
export const Subject = Schema.NonEmptyString;
/** Market subject. */
export type Subject = typeof Subject.Type;

/** A signal's numeric opinion for one subject in one window. */
export interface SignalEvent {
  readonly id: string;
  /** Signal definition name (e.g. `funding_carry`). */
  readonly signal: string;
  /** Market subject. */
  readonly subject: Subject;
  /** Chain (informational; the signal is chain-neutral). */
  readonly chain: string | null;
  /** Window identifier, e.g. `2026-12-23T03:00Z`. */
  readonly window: string;
  /** Window start/end in epoch milliseconds. */
  readonly windowStart: number;
  readonly windowEnd: number;
  /** The computed value that cleared the threshold. */
  readonly value: number;
  /** The threshold that was cleared. */
  readonly threshold: number;
  /** Executable notional in USD (E6-05; null when an input is missing). */
  readonly executableNotional: number | null;
  /** Free-form inputs captured for evidence and backtests. */
  readonly inputs: Readonly<Record<string, number | null>>;
  /** Derived: event time in epoch milliseconds. */
  readonly time: number;
}

/** Stable identity of one signal event: (signal, subject, window). */
export const eventId = (
  signal: string,
  subject: Subject,
  window: string,
): string => `${signal}:${subject}:${window}`;

/** A signal definition: formula, inputs and thresholds (E6-02 doc contract). */
export interface SignalDefinition {
  /** Stable name; part of the event id. */
  readonly name: string;
  /** The signal type in the v1 vocabulary. */
  readonly type: SignalType;
  /** One-line formula (documented for the signal review). */
  readonly formula: string;
  /** Input field names the signal reads. */
  readonly inputs: ReadonlyArray<string>;
  /** Human-readable thresholds with units. */
  readonly thresholds: ReadonlyArray<string>;
  /**
   * Evaluates one subject over one window. Returns null when a required
   * input is missing (E6-05: a row missing any input is excluded, never
   * zero-filled).
   */
  readonly evaluate: (input: SignalInput) => SignalEvent | null;
}

/** Raw inputs a signal may read for one subject in one window. */
export interface SignalInput {
  readonly subject: Subject;
  readonly chain: string | null;
  readonly window: string;
  readonly windowStart: number;
  readonly windowEnd: number;
  readonly time: number;
  /** Annualised funding rate in basis points (interval-normalised). */
  readonly annualizedFundingBps: number | null;
  /** Spot price in USD. */
  readonly spotPriceUsd: number | null;
  /** Perp mark price in USD. */
  readonly perpPriceUsd: number | null;
  /** Open interest in USD. */
  readonly openInterestUsd: number | null;
  /** 24h volume in USD. */
  readonly volume24hUsd: number | null;
  /** Spread in basis points (perp - spot, annualised). */
  readonly spreadBps: number | null;
  /** Spot-leg depth in USD. */
  readonly spotLegDepthUsd: number | null;
  /** A level in USD that was crossed, when the signal is a level alert. */
  readonly levelPriceUsd: number | null;
}
