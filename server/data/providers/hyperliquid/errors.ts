// Purpose: Map Hyperliquid I/O failures into typed Dataset reasons.

import { Schema } from "effect";
import {
  DatasetFailure,
  DatasetReasons,
  type DatasetReason,
} from "@openchart/server/data/dataset";

/** Preserve deliberate failures; unreadable source data is InvalidResult, any
 * other failure (network, socket) means Hyperliquid is unavailable. The original
 * error stays as the server-only cause.
 * @example const failure = hyperliquidError(new Error('network'));
 */
export function hyperliquidError(cause: unknown): DatasetFailure {
  if (cause instanceof DatasetFailure) return cause;
  return new DatasetFailure(
    // SyntaxError: the body was not JSON.
    Schema.isSchemaError(cause) || cause instanceof SyntaxError
      ? new DatasetReasons.InvalidResult()
      : new DatasetReasons.Unavailable(),
    { cause },
  );
}

/** The Dataset reason for a failed Hyperliquid HTTP status. Hyperliquid answers
 * an unknown coin with 500 and a JSON null body, so callers keep the HTTP
 * message as cause; undocumented statuses mean unavailable.
 * @example httpReason(429); // Dataset.RateLimited
 */
export function httpReason(status: number): DatasetReason {
  switch (status) {
    case 422:
      return new DatasetReasons.InvalidQuery({
        detail: "Hyperliquid rejected the request.",
      });
    // 403/451: Hyperliquid refuses restricted locations or origins.
    case 401:
    case 403:
    case 451:
      return new DatasetReasons.AccessDenied();
    case 429:
      return new DatasetReasons.RateLimited();
    default:
      return new DatasetReasons.Unavailable();
  }
}
