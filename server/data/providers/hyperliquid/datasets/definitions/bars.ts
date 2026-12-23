// Purpose: Describe Hyperliquid perp 1-minute-or-bigger candles without provider I/O.

import { Schema } from "effect";
import { defineDataset, k, Layout } from "@openchart/server/data/dataset";

/** Hyperliquid's native candle interval names; uppercase M means a calendar month. */
export const HyperliquidInterval = Schema.Literals([
  "1m",
  "5m",
  "15m",
  "30m",
  "1h",
  "4h",
  "1d",
  "1w",
  "1M",
]);
export type HyperliquidInterval = typeof HyperliquidInterval.Type;
/** Provider-native observation schema. */
export const hyperliquidBarsRow = Schema.Struct({
  time: Schema.Finite.check(Schema.isInt()),
  open: Schema.Finite,
  high: Schema.Finite,
  low: Schema.Finite,
  close: Schema.Finite,
  volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  trades: Schema.Finite.check(Schema.isInt()).check(
    Schema.isGreaterThanOrEqualTo(0),
  ),
  final: Schema.Boolean,
  asOf: Schema.Finite.check(Schema.isInt()),
});

/**
 * Unadjusted perp candle OHLCV. Time bounds are inclusive/exclusive
 * milliseconds. `trades` orders REST and WebSocket observations of the same
 * bucket; `asOf` is the WebSocket receive time or REST observation time, not a
 * global revision. `final` is true once a REST candle ends before the
 * observation or a WebSocket candle is closed (its update no longer matches).
 * @example const query = {coin: 'BTC', interval: '1m', time: {}, count: 500};
 */
export const hyperliquidBars = defineDataset({
  name: "hyperliquid.bars",
  keys: Schema.Struct({
    coin: k.eq(Schema.NonEmptyString),
    interval: k.eq(HyperliquidInterval),
    time: k.range(Schema.Finite.check(Schema.isInt())),
  }),
  schema: hyperliquidBarsRow,
  layout: Layout.Timeseries,
  access: { select: true, stream: true },
});
