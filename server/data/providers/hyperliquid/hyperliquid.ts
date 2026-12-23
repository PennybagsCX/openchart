// Purpose: Own Hyperliquid's public Dataset service and scoped activation Layer.

import { Context, Effect, Layer, type Deferred } from "effect";
import {
  hyperliquidBars,
  hyperliquidSymbology,
} from "@openchart/server/data/providers/hyperliquid/datasets/definitions";
import { makeDataset } from "@openchart/server/data/dataset/dataset";
import { configuredDatasets } from "@openchart/server/data/providers/configured";
import { type AccessCheckedDatasetProvider } from "@openchart/server/data/provider";

import {
  cachedSelectBars,
  selectBars,
  streamBars,
} from "@openchart/server/data/providers/hyperliquid/datasets/bars";
import {
  searchPerps,
  selectPerps,
} from "@openchart/server/data/providers/hyperliquid/datasets/symbology";
import { config } from "./config";
import { feeds } from "@openchart/server/data/providers/hyperliquid/feed/feed";
import { makeClient, type HyperliquidOptions } from "./client";

export { config } from "./config";

/** Hyperliquid perps are public venue data: no API key, no calendar. Activations
 * own cancellable handles; candles and meta share one rate-limit budget. */
export class HyperliquidProvider extends Context.Service<
  HyperliquidProvider,
  AccessCheckedDatasetProvider
>()("data/providers/Hyperliquid") {
  /** Source-owned Feed bindings; construction acquires no resources. */
  static readonly feeds = feeds;

  /** Default Provider with native fetch and scoped activation.
   * @example HyperliquidProvider.layer;
   */
  static readonly layer = HyperliquidProvider.makeLayer({});

  /** Build a Provider with injected I/O or endpoints for tests.
   * @example HyperliquidProvider.makeLayer({ fetch: testFetch });
   */
  static makeLayer(options: HyperliquidOptions) {
    const acquire = Effect.fn("HyperliquidProvider.acquire")(function* (
      retired: Deferred.Deferred<void>,
      options: HyperliquidOptions,
    ) {
      const bars = yield* makeDataset(hyperliquidBars, {
        // Cached history reads through the shared client; a changed host keeps
        // spans valid because every host serves the same venue data.
        select: (yield* cachedSelectBars((query) => selectBars(options, query)))
          .select,
        stream: (query) => streamBars(options, query, retired),
      });
      const symbology = yield* makeDataset(hyperliquidSymbology, {
        select: (query) => selectPerps(options, query),
        search: (query) => searchPerps(options, query),
      });
      return [bars, symbology];
    });
    return Layer.effect(
      HyperliquidProvider,
      Effect.gen(function* () {
        const client = yield* makeClient(options.fetch);
        const limitedOptions = {
          ...options,
          fetch: client.fetch,
        };
        const checkAccess = () =>
          Effect.succeed({ status: "granted" } as const);
        const stream = yield* configuredDatasets(
          config,
          (retired) => acquire(retired, limitedOptions),
          checkAccess,
        );
        return {
          definitions: [hyperliquidBars, hyperliquidSymbology],
          watch: () => stream,
          checkAccess,
          refresh: () => Effect.void,
        };
      }),
    );
  }
}
