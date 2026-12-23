// Purpose: Own the forward-test paper tracker (E6-06): every emitted signal is
// auto-tracked and its PnL series is queryable by signal.
//
// Tracking is a plain in-memory ledger: on emission the signal is entered at
// the spot price with 1 unit of notional; on each price tick the PnL is
// recorded. A signal with no price is tracked with a null PnL (never 0).

import type { SignalEvent } from "./signal";

/** One tracked position, opened when the signal was emitted. */
export interface PaperPosition {
  readonly eventId: string;
  readonly signal: string;
  readonly subject: string;
  readonly entryPriceUsd: number | null;
  readonly openedAt: number;
  /** Current unrealised PnL in USD; null until a price arrives. */
  readonly pnlUsd: number | null;
}

/** One point on a PnL series, queryable by signal. */
export interface PnlPoint {
  readonly eventId: string;
  readonly subject: string;
  readonly time: number;
  readonly pnlUsd: number | null;
}

/** The forward-test tracker contract. */
export interface ForwardTracker {
  /** Auto-tracks every emitted signal; returns the opened position. */
  readonly track: (
    event: SignalEvent,
    spotPriceUsd: number | null,
  ) => PaperPosition;
  /** Records a new price for every tracked position on the subject. */
  readonly mark: (subject: string, priceUsd: number, time: number) => void;
  /** PnL series for one signal name, in time order. */
  readonly pnlSeries: (signal: string) => ReadonlyArray<PnlPoint>;
  /** Current positions for one signal name. */
  readonly positions: (signal: string) => ReadonlyArray<PaperPosition>;
}

/** Builds the forward tracker: tracked events always populate a position. */
export function createForwardTracker(): ForwardTracker {
  const tracked = new Map<string, PaperPosition>();
  const series = new Map<string, PnlPoint[]>();
  return {
    track: (event, spotPriceUsd) => {
      const position: PaperPosition = {
        eventId: event.id,
        signal: event.signal,
        subject: event.subject,
        entryPriceUsd: spotPriceUsd,
        openedAt: event.time,
        pnlUsd: spotPriceUsd === null ? null : 0,
      };
      tracked.set(event.id, position);
      return position;
    },
    mark: (subject, priceUsd, time) => {
      for (const [id, position] of tracked) {
        if (position.subject !== subject) continue;
        if (position.entryPriceUsd === null || position.entryPriceUsd <= 0)
          continue;
        const pnlUsd = priceUsd - position.entryPriceUsd;
        tracked.set(id, { ...position, pnlUsd });
        let points = series.get(position.signal);
        if (!points) {
          points = [];
          series.set(position.signal, points);
        }
        points.push({ eventId: id, subject, time, pnlUsd });
      }
    },
    pnlSeries: (signal) => series.get(signal) ?? [],
    positions: (signal) => {
      const out: PaperPosition[] = [];
      for (const position of tracked.values()) {
        if (position.signal === signal) out.push(position);
      }
      return out;
    },
  };
}
