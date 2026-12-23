// Purpose: Read Hyperliquid's public data setting; no credential is required.
import { providerEnabled } from "@openchart/server/data/providers/configured";

/** Hyperliquid public data is enabled by default. */
export const config = providerEnabled("hyperliquid");
