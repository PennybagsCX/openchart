// Purpose: Enumerate and search active Hyperliquid perps using the public meta endpoint.

import { Effect, Schema } from "effect";
import {
  type SearchQuery,
  type SelectQuery,
} from "@openchart/server/data/dataset";
import type { hyperliquidSymbology } from "@openchart/server/data/providers/hyperliquid/datasets/definitions";
import { hyperliquidSymbologyRow } from "@openchart/server/data/providers/hyperliquid/datasets/definitions/symbology";
import {
  request,
  type HyperliquidOptions,
} from "@openchart/server/data/providers/hyperliquid/client";
import { hyperliquidError } from "@openchart/server/data/providers/hyperliquid/errors";

const Meta = Schema.Struct({
  universe: Schema.Array(
    Schema.Struct({
      name: hyperliquidSymbologyRow.fields.coin,
      szDecimals: hyperliquidSymbologyRow.fields.szDecimals,
      maxLeverage: hyperliquidSymbologyRow.fields.maxLeverage,
      isDelisted: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

/** Read the venue's perp list once per request; delisted coins are excluded.
 * @example const rows = yield* readPerps({});
 */
const readPerps = Effect.fn("Hyperliquid.readPerps")(function* (
  options: HyperliquidOptions,
) {
  const body = yield* request(options, { type: "meta" });
  const meta = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Meta)(body),
    catch: hyperliquidError,
  });
  return meta.universe
    .filter((row) => row.isDelisted !== true)
    .map(({ name, szDecimals, maxLeverage }) => ({
      coin: name,
      szDecimals,
      maxLeverage,
    }));
});

/** List active perps, optionally one exact coin. Count caps the rows returned.
 * @example yield* selectPerps({}, {coin: 'BTC'});
 */
export const selectPerps = Effect.fn("Hyperliquid.selectPerps")(function* (
  options: HyperliquidOptions,
  query: SelectQuery<typeof hyperliquidSymbology>,
) {
  const rows = yield* readPerps(options);
  return rows
    .filter((row) => query.coin === undefined || row.coin === query.coin)
    .slice(0, query.count);
});

/** Search the same perp list used by enumeration; exact and prefix matches lead.
 * @example yield* searchPerps({}, {query: 'BTC'});
 */
export const searchPerps = Effect.fn("Hyperliquid.searchPerps")(function* (
  options: HyperliquidOptions,
  query: SearchQuery,
) {
  const source = yield* readPerps(options);
  const text = query.query.trim().toUpperCase();
  const rank = (coin: string) =>
    coin === text ? 0 : coin.startsWith(text) ? 1 : 2;
  const rows = source.filter((row) => row.coin.includes(text));
  rows.sort(
    (a, b) => rank(a.coin) - rank(b.coin) || a.coin.localeCompare(b.coin),
  );
  return rows.slice(0, query.limit);
});
