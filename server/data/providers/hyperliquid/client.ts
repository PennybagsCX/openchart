// Purpose: Own Hyperliquid's public info host, per-activation transport and endpoints.
import type WebSocket from "ws";
import { Effect } from "effect";
import { DatasetFailure, DatasetReasons } from "@openchart/server/data/dataset";
import {
  fetchResponse,
  makeHttpFetch,
} from "@openchart/server/data/providers/http";
import { httpReason, hyperliquidError } from "./errors";

/** Injectable I/O and public endpoints. Pinning either url is optional. */
export interface HyperliquidOptions {
  readonly fetch?: typeof fetch;
  /** Signed POST endpoint; omitted uses the public `api.hyperliquid.xyz/info`. */
  readonly infoUrl?: string;
  /** Signed WebSocket url; omitted uses `wss://api.hyperliquid.xyz/ws`. */
  readonly websocketUrl?: string;
  readonly websocket?: (url: string) => WebSocket;
  readonly bufferCapacity?: number;
}

/** Public info endpoint; no key or account is needed for candles or meta. */
export const infoUrl = "https://api.hyperliquid.xyz/info";
/** Public WebSocket endpoint; subscriptions need no authentication. */
export const websocketUrl = "wss://api.hyperliquid.xyz/ws";

/** Build the transport once per Provider Layer so concurrency and the 429
 * cooldown survive activation changes. `makeHttpFetch` adds four in-flight
 * requests, retries 429/418 with Retry-After or exponential backoff (1s, 2s,
 * 4s), and aborts on caller cancellation. Hyperliquid sends no Retry-After, so
 * a burst that trips its budget waits the backoff before the next attempt.
 * @example const client = yield* makeClient(options.fetch);
 */
export const makeClient = Effect.fn("Hyperliquid.makeClient")(function* (
  fetcher: typeof fetch | undefined,
) {
  return {
    fetch: yield* makeHttpFetch(
      (input, init) => fetchResponse(fetcher ?? fetch, input, init),
      [429, 418],
    ),
  };
});

/** Send one Hyperliquid info request and decode its JSON body with Effect
 * cancellation. Errors map: 422 is InvalidQuery, 401/403/451 AccessDenied,
 * 429 RateLimited; other statuses (including 500 for an unknown coin) are
 * Unavailable. A body that is not JSON is InvalidResult. A request that does
 * not answer within 30 seconds fails so a consumer can report it and retry.
 * @example const {json} = yield* request(options, {type: 'meta'});
 */
export const request = Effect.fn("Hyperliquid.request")(function* (
  options: HyperliquidOptions,
  body: Record<string, unknown>,
) {
  return yield* Effect.tryPromise({
    try: async (signal): Promise<unknown> => {
      const input = options.infoUrl ?? infoUrl;
      const response = await (options.fetch ?? fetch)(input, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new DatasetFailure(httpReason(response.status), {
          cause: `Hyperliquid info request failed (${response.status}): ${text.slice(0, 200)}`,
        });
      }
      return await response.json();
    },
    catch: hyperliquidError,
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new DatasetFailure(new DatasetReasons.Unavailable(), {
            cause: "Hyperliquid did not respond within 30 seconds.",
          }),
        ),
    }),
  );
});
