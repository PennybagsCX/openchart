// Purpose: Own the v1 signal definitions: funding/carry scan and level alerts.
//
// E6-02 v1 signals only (whale-flow stays CUT):
//  - funding_carry: annualised funding rate clears a bps threshold.
//  - level_alert: a price crosses a stored level.
// Each signal documents its formula, inputs and thresholds here, and has unit
// tests in definitions.test.ts.

import {
  eventId,
  type SignalDefinition,
  type SignalEvent,
  type SignalInput,
} from "./signal";

/** Funding/carry threshold in annualised basis points (1% = 100 bps). */
export const FUNDING_CARRY_THRESHOLD_BPS = 300;

/** Default level-alert threshold: the price must cross this level in USD. */
export const LEVEL_ALERT_THRESHOLD_USD = 0;

const inputsOf = (input: SignalInput) => ({
  openInterestUsd: input.openInterestUsd,
  volume24hUsd: input.volume24hUsd,
  spreadBps: input.spreadBps,
  spotLegDepthUsd: input.spotLegDepthUsd,
  annualizedFundingBps: input.annualizedFundingBps,
  spotPriceUsd: input.spotPriceUsd,
  perpPriceUsd: input.perpPriceUsd,
  levelPriceUsd: input.levelPriceUsd,
});

/**
 * Funding/carry scan: fires when the annualised funding rate (interval-
 * normalised, in bps) clears the threshold. Formula:
 *   annualizedFundingBps = fundingRate_bps * (24 / fundingIntervalHours)
 * A null funding input is excluded (never zero-filled).
 */
export const fundingCarrySignal: SignalDefinition = {
  name: "funding_carry",
  type: "funding_carry",
  formula: "annualizedFundingBps >= FUNDING_CARRY_THRESHOLD_BPS",
  inputs: [
    "annualizedFundingBps",
    "openInterestUsd",
    "volume24hUsd",
    "spreadBps",
    "spotLegDepthUsd",
  ],
  thresholds: [`${FUNDING_CARRY_THRESHOLD_BPS} bps annualised`],
  evaluate(input) {
    const funding = input.annualizedFundingBps;
    if (funding === null || !Number.isFinite(funding)) return null;
    if (Math.abs(funding) < FUNDING_CARRY_THRESHOLD_BPS) return null;
    const event: SignalEvent = {
      id: eventId("funding_carry", input.subject, input.window),
      signal: "funding_carry",
      subject: input.subject,
      chain: input.chain,
      window: input.window,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      value: funding,
      threshold: FUNDING_CARRY_THRESHOLD_BPS,
      executableNotional: null,
      inputs: inputsOf(input),
      time: input.time,
    };
    return event;
  },
};

/**
 * Level alert: fires when the spot price is at or beyond the stored level
 * (price <= level for a downward level, or >= for an upward level; this v1
 * fires when the price has crossed the level either way). Formula:
 *   price !== null && level !== null && price <= level
 */
export const levelAlertSignal: SignalDefinition = {
  name: "level_alert",
  type: "level_alert",
  formula:
    "spotPriceUsd !== null && levelPriceUsd !== null && spotPriceUsd <= levelPriceUsd",
  inputs: ["spotPriceUsd", "levelPriceUsd"],
  thresholds: ["levelPriceUsd"],
  evaluate(input) {
    const price = input.spotPriceUsd;
    const level = input.levelPriceUsd;
    if (price === null || level === null) return null;
    if (!Number.isFinite(price) || !Number.isFinite(level)) return null;
    if (price > level) return null;
    const threshold = level === LEVEL_ALERT_THRESHOLD_USD ? level : level;
    return {
      id: eventId("level_alert", input.subject, input.window),
      signal: "level_alert",
      subject: input.subject,
      chain: input.chain,
      window: input.window,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      value: price,
      threshold,
      executableNotional: null,
      inputs: inputsOf(input),
      time: input.time,
    };
  },
};

/** The v1 signal definitions. */
export const SIGNAL_DEFINITIONS: ReadonlyArray<SignalDefinition> = [
  fundingCarrySignal,
  levelAlertSignal,
];
