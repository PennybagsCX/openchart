// Purpose: Declare all Hyperliquid Feed bindings beside their Dataset implementations.
import { ProviderId } from "@openchart/market";
import {
  datasetAdapter,
  type ProviderFeeds,
} from "@openchart/server/feed/adapter";
import {
  hyperliquidBars,
  hyperliquidSymbology,
} from "@openchart/server/data/providers/hyperliquid/datasets/definitions";
import { hyperliquidBarsFeed } from "./bars";
import { hyperliquidSymbologyFeed } from "./symbology";
const providerId = ProviderId.make("hyperliquid");
/** Exact declarations and static capabilities, available before activation. */
export const feeds: ProviderFeeds = {
  bars: datasetAdapter(hyperliquidBars, (dataset) => ({
    provider: providerId,
    feed: hyperliquidBarsFeed(dataset, providerId),
  })),
  symbology: {
    ...datasetAdapter(hyperliquidSymbology, (dataset) =>
      hyperliquidSymbologyFeed(dataset, providerId),
    ),
    providerId,
    indexable: false,
  },
};
