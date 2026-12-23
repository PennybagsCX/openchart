// Purpose: Own tenant-scoped terminal user state (layouts, watchlists, drawings) keyed by account.
//
// The vendored OpenChart library keeps no user state; every read and write here
// is keyed by (account, type, key), so account A can never read or write account
// B's layouts, watchlists or drawings (E17-04).

import { Context, Effect, Layer } from "effect";
import { and, eq } from "drizzle-orm";
import { Database } from "@openchart/server/db";
import { userStateTable } from "./schema";

/** The three tenant-scoped state types. */
export const STATE_TYPES = ["layout", "watchlist", "drawing"] as const;
/** State type. */
export type StateType = (typeof STATE_TYPES)[number];

/** One stored state entry, always owned by exactly one account. */
export interface StateEntry {
  readonly accountId: string;
  readonly type: StateType;
  readonly key: string;
  /** JSON text; callers validate their own shape before storing. */
  readonly value: string;
  readonly updatedAt: number;
}

/** The tenant-scoped state service. */
export interface Interface {
  /** Lists an account's entries of one type. */
  readonly list: (
    accountId: string,
    type: StateType,
  ) => Effect.Effect<ReadonlyArray<StateEntry>>;
  /** Reads one entry owned by the account, or null. */
  readonly get: (
    accountId: string,
    type: StateType,
    key: string,
  ) => Effect.Effect<StateEntry | null>;
  /** Creates or replaces one entry owned by the account. */
  readonly put: (
    accountId: string,
    type: StateType,
    key: string,
    value: string,
  ) => Effect.Effect<StateEntry>;
  /** Deletes one entry owned by the account; returns whether it existed. */
  readonly remove: (
    accountId: string,
    type: StateType,
    key: string,
  ) => Effect.Effect<boolean>;
  /** Exports every entry of one type for the account (cancelled-account read-only export). */
  readonly export: (
    accountId: string,
    type: StateType,
  ) => Effect.Effect<ReadonlyArray<StateEntry>>;
}

/** The tenant state capability. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/TenantState",
) {}

const keyPattern = /^[A-Za-z0-9._:-]{1,120}$/;
const maxValueLength = 512 * 1024;

/** Builds the tenant state layer over the application database. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service;
    const list = (accountId: string, type: StateType) =>
      Effect.gen(function* () {
        const rows = yield* Effect.orDie(
          db
            .select()
            .from(userStateTable)
            .where(
              and(
                eq(userStateTable.accountId, accountId),
                eq(userStateTable.type, type),
              ),
            ),
        );
        return rows.map((row) => ({
          accountId: row.accountId,
          type: row.type as StateType,
          key: row.key,
          value: row.value,
          updatedAt: row.updatedAt,
        }));
      });
    const get = (accountId: string, type: StateType, key: string) =>
      Effect.gen(function* () {
        const rows = yield* Effect.orDie(
          db
            .select()
            .from(userStateTable)
            .where(
              and(
                eq(userStateTable.accountId, accountId),
                eq(userStateTable.type, type),
                eq(userStateTable.key, key),
              ),
            )
            .limit(1),
        );
        const row = rows[0];
        if (!row) return null;
        return {
          accountId: row.accountId,
          type: row.type as StateType,
          key: row.key,
          value: row.value,
          updatedAt: row.updatedAt,
        };
      });
    const put = (
      accountId: string,
      type: StateType,
      key: string,
      value: string,
    ) =>
      Effect.gen(function* () {
        if (!keyPattern.test(key)) throw new Error("Invalid state key");
        if (value.length > maxValueLength)
          throw new Error("State value is too large");
        const updatedAt = Date.now();
        yield* Effect.orDie(
          db
            .insert(userStateTable)
            .values({ accountId, type, key, value, updatedAt })
            .onConflictDoUpdate({
              target: [
                userStateTable.accountId,
                userStateTable.type,
                userStateTable.key,
              ],
              set: { value, updatedAt },
            }),
        );
        return { accountId, type, key, value, updatedAt };
      });
    const remove = (accountId: string, type: StateType, key: string) =>
      Effect.gen(function* () {
        const existing = yield* get(accountId, type, key);
        if (!existing) return false;
        yield* Effect.orDie(
          db
            .delete(userStateTable)
            .where(
              and(
                eq(userStateTable.accountId, accountId),
                eq(userStateTable.type, type),
                eq(userStateTable.key, key),
              ),
            ),
        );
        return true;
      });
    return Service.of({ list, get, put, remove, export: list });
  }),
);
