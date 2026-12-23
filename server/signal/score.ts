// Purpose: Own the executable-notional score (E6-05) and deterministic ranking.
//
// EXECUTABLE NOTIONAL = min(OI, 24h vol) * spread + spot-leg depth.
// The formula is documented on these exports; thresholds and units are TBD in
// the roadmap but the arithmetic here is deterministic for identical inputs.
// A row missing any input is excluded, never zero-filled.

import type { SignalEvent } from "./signal";

/** A ranked candidate: the event plus the computed score inputs. */
export interface RankedSignal {
  readonly event: SignalEvent;
  /** min(openInterestUsd, volume24hUsd) in USD. */
  readonly liquidityUsd: number;
  /** spread in basis points. */
  readonly spreadBps: number;
  /** spot-leg depth in USD. */
  readonly spotLegDepthUsd: number;
  /** Executable notional in USD. */
  readonly executableNotional: number;
}

/** The one status a feed returns when no market clears the minimum. */
export const NO_TRADEABLE_CANDIDATES = "no_tradeable_candidates" as const;
/** Feed status. */
export type FeedStatus = typeof NO_TRADEABLE_CANDIDATES | "ok";

/** Result of a top-N feed query. */
export interface TopNFeed {
  readonly status: FeedStatus;
  readonly candidates: ReadonlyArray<RankedSignal>;
  /** When status is `ok`, the count; when `no_tradeable_candidates`, 0. */
  readonly count: number;
}

/** Minimum executable notional (USD) a market must clear to be listed. */
export const DEFAULT_MIN_EXECUTABLE_NOTIONAL_USD = 0;

/** Number ranking key: -1 when an input is missing (excluded below). */
const num = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Computes executable notional. Returns null when any input is missing,
 * so callers exclude the row instead of zero-filling it.
 */
export function executableNotional(event: SignalEvent): RankedSignal | null {
  const oi = num(event.inputs.openInterestUsd);
  const vol = num(event.inputs.volume24hUsd);
  const spread = num(event.inputs.spreadBps);
  const depth = num(event.inputs.spotLegDepthUsd);
  if (oi === null || vol === null || spread === null || depth === null)
    return null;
  const liquidity = Math.min(oi, vol);
  return {
    event,
    liquidityUsd: liquidity,
    spreadBps: spread,
    spotLegDepthUsd: depth,
    executableNotional: liquidity * spread + depth,
  };
}

/** Deterministic order: notional desc, then subject asc, then window asc. */
export function compareRanked(a: RankedSignal, b: RankedSignal): number {
  if (b.executableNotional !== a.executableNotional) {
    return b.executableNotional - a.executableNotional;
  }
  const subject = a.event.subject.localeCompare(b.event.subject);
  if (subject !== 0) return subject;
  const window = a.event.window.localeCompare(b.event.window);
  if (window !== 0) return window;
  return a.event.id.localeCompare(b.event.id);
}

/**
 * Ranks events by executable notional and returns the top N.
 * Missing-input events are excluded; when nothing clears the minimum the
 * result is the empty set with `no_tradeable_candidates`, never padded.
 */
export function rankTopN(
  events: ReadonlyArray<SignalEvent>,
  limit: number,
  minNotional: number = DEFAULT_MIN_EXECUTABLE_NOTIONAL_USD,
): TopNFeed {
  const ranked: RankedSignal[] = [];
  for (const event of events) {
    const row = executableNotional(event);
    if (row === null) continue;
    if (row.executableNotional < minNotional) continue;
    ranked.push(row);
  }
  ranked.sort(compareRanked);
  const candidates = ranked.slice(0, Math.max(0, Math.floor(limit)));
  if (candidates.length === 0) {
    return { status: NO_TRADEABLE_CANDIDATES, candidates: [], count: 0 };
  }
  return { status: "ok", candidates, count: candidates.length };
}
