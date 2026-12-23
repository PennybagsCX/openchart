// Purpose: Describe searchable native Hyperliquid perp identities.

import { Schema } from "effect";
import { defineDataset, k, Layout } from "@openchart/server/data/dataset";

/** Provider-native observation schema; `szDecimals` is the venue's size precision. */
export const hyperliquidSymbologyRow = Schema.Struct({
  coin: Schema.String.check(Schema.isMinLength(1)),
  szDecimals: Schema.Finite.check(Schema.isInt()).check(
    Schema.isGreaterThanOrEqualTo(0),
  ),
  maxLeverage: Schema.Finite.check(Schema.isInt()).check(
    Schema.isGreaterThan(0),
  ),
});

/**
 * Hyperliquid perps retain their native coin name (no slash, no quote suffix).
 * The venue publishes `szDecimals` only; there is no price tick size, so the
 * provider derives display precision from that size precision (see
 * `tickSize` in the symbology Feed adapter).
 * @example const query = {query: 'BTC', limit: 10};
 */
export const hyperliquidSymbology = defineDataset({
  name: "hyperliquid.symbology",
  keys: Schema.Struct({
    /** Exact coin name; omitted lists every listed perp. */
    coin: k.eq(Schema.optionalKey(Schema.NonEmptyString)),
  }),
  schema: hyperliquidSymbologyRow,
  layout: Layout.Row,
  access: { search: true, select: true },
});
