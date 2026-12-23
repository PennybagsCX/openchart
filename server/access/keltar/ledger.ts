// Purpose: Record append-only usage events idempotent by event id, and reconcile them to the proxy log.
//
// One proxied candle request emits exactly one metering event (E17-05). The
// ledger is queried in the same store as the proxy log: totals reconcile to
// raw event counts within 0.1% (E9-06).

import { Context, Effect, Layer } from "effect";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { Database } from "@openchart/server/db";
import { usageCounterTable, usageEventTable } from "./schema";

/** A metered event; `id` is the idempotency key (never reused across events). */
export interface UsageEvent {
  readonly id: string;
  readonly accountId: string;
  readonly kind: UsageKind;
  readonly occurredAt: number;
  readonly quantity?: number;
}

/** What is measured: proxied candles, alert deliveries, API calls, WS minutes. */
export const USAGE_KINDS = [
  "candle_request",
  "alert_delivery",
  "api_call",
  "ws_minute",
] as const;
/** Usage kind. */
export type UsageKind = (typeof USAGE_KINDS)[number];

/** Reconciliation between the ledger and a counted source (proxy logs). */
export interface Reconciled {
  readonly ledgerCount: number;
  readonly sourceCount: number;
  readonly delta: number;
  readonly deltaRatio: number;
  /** True when |delta| / sourceCount <= 0.001 (or both are zero). */
  readonly reconciled: boolean;
}

/** One invoice line: the period total for one account and kind. */
export interface InvoiceLine {
  readonly accountId: string;
  readonly kind: UsageKind;
  readonly count: number;
}

/** The metering ledger service. */
export interface Interface {
  /** Appends once per event id; a replay is a no-op and returns false. */
  readonly record: (event: UsageEvent) => Effect.Effect<boolean>;
  /** Total events for an account and kind since `sinceMs`. */
  readonly total: (
    accountId: string,
    kind: UsageKind,
    sinceMs: number,
  ) => Effect.Effect<number>;
  /** Totals per kind for an account since `sinceMs`. */
  readonly totals: (
    accountId: string,
    sinceMs: number,
  ) => Effect.Effect<Readonly<Record<UsageKind, number>>>;
  /** Totals in the period for every account (the invoice line). */
  readonly invoiceLines: (
    sinceMs: number,
    untilMs: number,
  ) => Effect.Effect<ReadonlyArray<InvoiceLine>>;
  /** Compares the ledger to a source count within the 0.1% reconciliation band. */
  readonly reconcile: (
    accountId: string,
    kind: UsageKind,
    sinceMs: number,
    sourceCount: number,
  ) => Effect.Effect<Reconciled>;
  /** Reads the current counter for one account, kind and window. */
  readonly counter: (
    accountId: string,
    kind: UsageKind,
    windowStart: number,
  ) => Effect.Effect<number>;
  /** Adds `amount` to the per-window counter (minute or day) for one account and kind. */
  readonly bumpCounter: (
    accountId: string,
    kind: UsageKind,
    windowStart: number,
    amount: number,
  ) => Effect.Effect<number>;
}

/** Reconciliation band: within 0.1% (E9-06 ASSUMPTION). */
export const RECONCILIATION_BAND = 0.001;

/** The metering ledger capability. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/UsageLedger",
) {}

/** Builds the ledger layer over the application database. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service;
    const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.orDie(effect);
    const record = (event: UsageEvent) =>
      Effect.gen(function* () {
        const existing = yield* orDie(
          db
            .select({ id: usageEventTable.id })
            .from(usageEventTable)
            .where(eq(usageEventTable.id, event.id))
            .limit(1),
        );
        if (existing.length > 0) return false;
        yield* orDie(
          db.insert(usageEventTable).values({
            id: event.id,
            accountId: event.accountId,
            kind: event.kind,
            quantity: event.quantity ?? 1,
            occurredAt: event.occurredAt,
          }),
        );
        return true;
      });
    const total = (accountId: string, kind: UsageKind, sinceMs: number) =>
      Effect.gen(function* () {
        const rows = yield* orDie(
          db
            .select({
              total: sql<number>`coalesce(sum(${usageEventTable.quantity}), 0)`,
            })
            .from(usageEventTable)
            .where(
              and(
                eq(usageEventTable.accountId, accountId),
                eq(usageEventTable.kind, kind),
                gte(usageEventTable.occurredAt, sinceMs),
              ),
            ),
        );
        return Number(rows[0]?.total ?? 0);
      });
    const totals = (accountId: string, sinceMs: number) =>
      Effect.gen(function* () {
        const rows = yield* orDie(
          db
            .select({
              kind: usageEventTable.kind,
              total: sql<number>`coalesce(sum(${usageEventTable.quantity}), 0)`,
            })
            .from(usageEventTable)
            .where(
              and(
                eq(usageEventTable.accountId, accountId),
                gte(usageEventTable.occurredAt, sinceMs),
              ),
            )
            .groupBy(usageEventTable.kind),
        );
        const out: Record<UsageKind, number> = {
          candle_request: 0,
          alert_delivery: 0,
          api_call: 0,
          ws_minute: 0,
        };
        for (const row of rows) out[row.kind as UsageKind] = Number(row.total);
        return out;
      });
    const invoiceLines = (sinceMs: number, untilMs: number) =>
      Effect.gen(function* () {
        const rows = yield* orDie(
          db
            .select({
              accountId: usageEventTable.accountId,
              kind: usageEventTable.kind,
              count: sql<number>`coalesce(sum(${usageEventTable.quantity}), 0)`,
            })
            .from(usageEventTable)
            .where(
              and(
                gte(usageEventTable.occurredAt, sinceMs),
                lt(usageEventTable.occurredAt, untilMs),
              ),
            )
            .groupBy(usageEventTable.accountId, usageEventTable.kind),
        );
        return rows.map((row) => ({
          accountId: row.accountId,
          kind: row.kind as UsageKind,
          count: Number(row.count),
        }));
      });
    const reconcile = (
      accountId: string,
      kind: UsageKind,
      sinceMs: number,
      sourceCount: number,
    ) =>
      Effect.map(total(accountId, kind, sinceMs), (ledgerCount) => {
        const delta = ledgerCount - sourceCount;
        const deltaRatio =
          sourceCount === 0
            ? ledgerCount === 0
              ? 0
              : 1
            : Math.abs(delta) / sourceCount;
        return {
          ledgerCount,
          sourceCount,
          delta,
          deltaRatio,
          reconciled: deltaRatio <= RECONCILIATION_BAND,
        };
      });
    const counter = (accountId: string, kind: UsageKind, windowStart: number) =>
      Effect.gen(function* () {
        const rows = yield* orDie(
          db
            .select({ count: usageCounterTable.count })
            .from(usageCounterTable)
            .where(
              and(
                eq(usageCounterTable.accountId, accountId),
                eq(usageCounterTable.kind, kind),
                eq(usageCounterTable.windowStart, windowStart),
              ),
            )
            .limit(1),
        );
        return Number(rows[0]?.count ?? 0);
      });
    const bumpCounter = (
      accountId: string,
      kind: UsageKind,
      windowStart: number,
      amount: number,
    ) =>
      Effect.gen(function* () {
        const updatedAt = Date.now();
        yield* orDie(
          db
            .insert(usageCounterTable)
            .values({ accountId, kind, windowStart, count: amount, updatedAt })
            .onConflictDoUpdate({
              target: [
                usageCounterTable.accountId,
                usageCounterTable.kind,
                usageCounterTable.windowStart,
              ],
              set: {
                count: sql`${usageCounterTable.count} + ${amount}`,
                updatedAt,
              },
            }),
        );
        return yield* counter(accountId, kind, windowStart);
      });
    return Service.of({
      record,
      total,
      totals,
      invoiceLines,
      reconcile,
      counter,
      bumpCounter,
    });
  }),
);
