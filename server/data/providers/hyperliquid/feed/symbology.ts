// Purpose: Adapt Hyperliquid perps without rewriting source identity.
import { Effect } from "effect";
import type { RowOf } from "@openchart/server/data/dataset";
import type { ProviderId } from "@openchart/market";
import type { Dataset } from "@openchart/server/data/dataset";
import { datasetFailure } from "@openchart/server/feed/errors";
import type { SymbologySource } from "@openchart/server/feed/symbology/service";
import { hyperliquidSymbology } from "@openchart/server/data/providers/hyperliquid/datasets/definitions/symbology";
/** Map native perp coins to consumer listings; provenance is not inferred from symbols.
 * The venue publishes size precision only (`szDecimals`); display precision is
 * derived by the chart from prices, so no tick size is invented here.
 * @example const symbols = hyperliquidSymbologyFeed(dataset, providerId);
 */
export function hyperliquidSymbologyFeed(
  dataset: Dataset<typeof hyperliquidSymbology>,
  providerId: ProviderId,
): SymbologySource {
  const adapt = (rows: readonly RowOf<typeof hyperliquidSymbology>[]) =>
    rows.map((row) => ({
      provider: providerId,
      listing: {
        symbol: row.coin,
        name: `${row.coin} perpetual`,
        class: "crypto" as const,
        venue: "Hyperliquid",
        currency: "USD",
        primary: true,
      },
    }));
  return {
    providerId,
    search: (request) =>
      dataset
        .search({ query: request.query })
        .pipe(Effect.mapError(datasetFailure(providerId)), Effect.map(adapt)),
    // The shared Symbology index is Binance-only (SymbolIndexRequest names
    // providerId "binance" and a quoteAsset filter), so this provider is
    // search-only; `select` is unused and omitted, as yfinance does.
  };
}
