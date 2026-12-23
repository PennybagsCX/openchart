// Purpose: Expose the scanner and alerting procedures over tRPC.
//
// Read routes: scanner feed (top-N ranking) and the alert delivery log.
// The in-memory stores are module singletons so the REST surface works without
// the auth/billing schema landing first; persistence lands with E6-03/E7-01 DDL.

import { Schema } from "effect";
import { trpc } from "@openchart/server/lib/trpc";
import { createScanner } from "./scanner";
import { createSignalRegistry } from "./registry";
import { rankTopN } from "./score";
import { createAlertRuleStore } from "../alerting/store";
import { createDeliveryQueue } from "../alerting/delivery";
import { createAlertPipeline } from "../alerting/eval";

/** The module singletons the tRPC router reads. */
export const signalRegistry = createSignalRegistry();
export const scanner = createScanner(signalRegistry);
export const alertRuleStore = createAlertRuleStore();
export const deliveryQueue = createDeliveryQueue();
export const alertPipeline = createAlertPipeline(alertRuleStore, deliveryQueue);

const SignalInputSchema = Schema.Struct({
  subject: Schema.NonEmptyString,
  chain: Schema.NullOr(Schema.String),
  window: Schema.NonEmptyString,
  windowStart: Schema.Number,
  windowEnd: Schema.Number,
  time: Schema.Number,
  annualizedFundingBps: Schema.NullOr(Schema.Number),
  spotPriceUsd: Schema.NullOr(Schema.Number),
  perpPriceUsd: Schema.NullOr(Schema.Number),
  openInterestUsd: Schema.NullOr(Schema.Number),
  volume24hUsd: Schema.NullOr(Schema.Number),
  spreadBps: Schema.NullOr(Schema.Number),
  spotLegDepthUsd: Schema.NullOr(Schema.Number),
  levelPriceUsd: Schema.NullOr(Schema.Number),
});

/** Scanner + alerting routes. */
export const signalRouter = trpc.router({
  scan: trpc.procedure
    .input(
      Schema.toStandardSchemaV1(
        Schema.Struct({ inputs: Schema.Array(SignalInputSchema) }),
      ),
    )
    .query(({ input }) => {
      const result = scanner.run(input.inputs);
      return {
        window: result.window,
        events: result.events,
        deduped: result.deduped,
        evaluated: result.evaluated,
      };
    }),
  feed: trpc.procedure
    .input(
      Schema.toStandardSchemaV1(
        Schema.Struct({
          limit: Schema.Number,
          minNotional: Schema.optional(Schema.Number),
        }),
      ),
    )
    .query(({ input }) => {
      const feed = rankTopN(scanner.all(), input.limit, input.minNotional ?? 0);
      return {
        status: feed.status,
        count: feed.count,
        candidates: feed.candidates.map(
          (c: { event: unknown; executableNotional: number }) => ({
            event: c.event,
            executableNotional: c.executableNotional,
          }),
        ),
      };
    }),
  rules: trpc.procedure
    .input(
      Schema.toStandardSchemaV1(
        Schema.Struct({ accountId: Schema.NonEmptyString }),
      ),
    )
    .query(({ input }) => ({ rules: alertRuleStore.list(input.accountId) })),
  deliveries: trpc.procedure
    .input(
      Schema.toStandardSchemaV1(
        Schema.Struct({ accountId: Schema.NonEmptyString }),
      ),
    )
    .query(({ input }) => ({ records: deliveryQueue.log(input.accountId) })),
});
