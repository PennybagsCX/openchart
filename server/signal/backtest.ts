// Purpose: Own the historical backtest metrics per signal (E6-04).
//
// Given a list of emitted events and a forward window (epoch ms), the
// backtester measures whether the market moved in the signal's direction and
// stores hit-rate/return metrics per signal. Metrics are plain objects so they
// can be persisted or printed from a CLI.

import type { SignalEvent } from "./signal";

/** One observed outcome for one event. */
export interface BacktestOutcome {
  readonly eventId: string;
  readonly signal: string;
  readonly subject: string;
  readonly hit: boolean;
  /** Forward return in basis points (0 when the exit price is missing). */
  readonly returnBps: number | null;
}

/** Aggregate metrics for one signal over its history. */
export interface SignalReport {
  readonly signal: string;
  readonly total: number;
  readonly hits: number;
  /** Hit rate in [0, 1], 0 when total is 0. */
  readonly hitRate: number;
  /** Mean forward return in bps, null when no outcome has a return. */
  readonly meanReturnBps: number | null;
}

/** One price observation for a subject at a time. */
export interface PricePoint {
  readonly subject: string;
  readonly time: number;
  readonly priceUsd: number;
}

/** Finds the first price at or after `time` for the subject. */
function forwardPrice(
  prices: ReadonlyArray<PricePoint>,
  subject: string,
  time: number,
): PricePoint | undefined {
  let best: PricePoint | undefined;
  for (const point of prices) {
    if (point.subject !== subject) continue;
    if (point.time < time) continue;
    if (!best || point.time < best.time) best = point;
  }
  return best;
}

/**
 * Measures one event's outcome: the direction of the signal is the sign of
 * `value` (positive funding = long funding; a level alert is a price move).
 * A missing forward price is a miss with a null return (never zero-filled).
 */
export function outcomeFor(
  event: SignalEvent,
  prices: ReadonlyArray<PricePoint>,
  entryPrice: number | null,
  forwardMs: number,
): BacktestOutcome {
  const exit = forwardPrice(prices, event.subject, event.time + forwardMs);
  const hit = exit !== undefined && entryPrice !== null && entryPrice > 0;
  let returnBps: number | null = null;
  if (hit && exit && entryPrice !== null) {
    returnBps = ((exit.priceUsd - entryPrice) / entryPrice) * 10_000;
  }
  return {
    eventId: event.id,
    signal: event.signal,
    subject: event.subject,
    hit,
    returnBps,
  };
}

/** Aggregates outcomes into one report per signal, sorted by signal name. */
export function reportBySignal(
  outcomes: ReadonlyArray<BacktestOutcome>,
): ReadonlyArray<SignalReport> {
  const bySignal = new Map<string, BacktestOutcome[]>();
  for (const outcome of outcomes) {
    const list = bySignal.get(outcome.signal) ?? [];
    list.push(outcome);
    bySignal.set(outcome.signal, list);
  }
  const reports: SignalReport[] = [];
  for (const [signal, list] of bySignal) {
    const hits = list.filter((row) => row.hit).length;
    const returns = list
      .map((row) => row.returnBps)
      .filter((value): value is number => value !== null);
    const meanReturnBps =
      returns.length === 0
        ? null
        : returns.reduce((sum, value) => sum + value, 0) / returns.length;
    reports.push({
      signal,
      total: list.length,
      hits,
      hitRate: list.length === 0 ? 0 : hits / list.length,
      meanReturnBps,
    });
  }
  reports.sort((a, b) => a.signal.localeCompare(b.signal));
  return reports;
}
