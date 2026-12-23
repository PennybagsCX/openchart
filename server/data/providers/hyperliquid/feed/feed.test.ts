// Purpose: Prove Hyperliquid Feed bindings publish native coin names in USD and no calendar.
import { Effect } from "effect";
import { expect, test } from "vitest";
import { CalendarRequest, SymbolSearchRequest } from "@openchart/feed";
import { ProviderId } from "@openchart/market";
import { makeDataset } from "@openchart/server/data/dataset/dataset";
import { calendarFeed } from "@openchart/server/feed/calendar/calendar";
import { hyperliquidSymbology } from "@openchart/server/data/providers/hyperliquid/datasets/definitions";
import { HyperliquidProvider } from "@openchart/server/data/providers/hyperliquid/hyperliquid";
import { feeds as hyperliquidFeeds } from "./feed";
import { hyperliquidSymbologyFeed } from "./symbology";

const providerId = ProviderId.make("hyperliquid");
const listing = {
  symbol: "BTC",
  name: "BTC perpetual",
  class: "crypto" as const,
  venue: "Hyperliquid",
  currency: "USD",
  primary: true,
};

/** Serve one symbology search through the real Feed adapter and Dataset admission. */
function search(query: string) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const dataset = yield* makeDataset(hyperliquidSymbology, {
          select: () => Effect.succeed([]),
          search: () =>
            Effect.succeed([{ coin: "BTC", szDecimals: 5, maxLeverage: 40 }]),
        });
        const source = hyperliquidSymbologyFeed(dataset, providerId);
        const request = {
          query,
          indexed: false,
          assetClass: "crypto",
          limit: 10,
        } as SymbolSearchRequest;
        return yield* source.search(request);
      }),
    ),
  );
}

test("emits the venue's native coin name with USD and the Hyperliquid venue", async () => {
  // Pick 1: symbol mapping stays native (BTC, ETH; not BTCUSDT, not the B4 map).
  // Pick 3: perps are USD-margined, so currency is USD.
  expect(await search("BTC")).toEqual([{ provider: providerId, listing }]);
});

test("has no calendar binding, so feed.calendar.get is SourceUnavailable for Hyperliquid", async () => {
  // Pick 2: keep the 503 SourceUnavailable for v1; there is no 24h calendar.
  const request = {
    provider: providerId,
    listing,
    start: Date.UTC(2026, 11, 22),
    end: Date.UTC(2026, 11, 23),
    timezone: "UTC",
  } as CalendarRequest;
  // The provider declares bars and symbology only: no calendar adapter exists, so
  // the Feed never routes a Hyperliquid calendar read to one.
  expect(hyperliquidFeeds.calendar).toBeUndefined();
  expect(HyperliquidProvider.feeds).toBe(hyperliquidFeeds);
  const error = await Effect.runPromise(
    Effect.flip(calendarFeed().getCalendar(request)),
  );
  expect(error.reason).toMatchObject({
    _tag: "Feed.SourceUnavailable",
    provider: "hyperliquid",
  });
});
