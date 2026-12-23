// Purpose: Own the KeltarHQ account, session, API-key, billing and usage tables.
//
// KeltarHQ is the platform layer around the vendored OpenChart terminal: accounts,
// sessions and API keys are ours, never OpenChart's Clerk handoff. Every table
// here is additive and lives only in this module's migration.
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** The three paid tiers (prices live in plans.ts; stored as plan ids). */
export const PLANS = ["terminal", "trader", "agent"] as const;
/** Plan identifier persisted on accounts and subscriptions. */
export type Plan = (typeof PLANS)[number];

/** Account roles for RBAC (one test per role, E9-02). */
export const ROLES = ["owner", "member", "admin"] as const;
/** Account role. */
export type Role = (typeof ROLES)[number];

/** Subscription state, a string mirror of the processor's status field. */
export const SUBSCRIPTION_STATES = [
  "none",
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
] as const;
/** Subscription state. */
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

/** One KeltarHQ account: the tenant boundary for all user state. */
export const accountTable = sqliteTable(
  "keltar_account",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    role: text("role").$type<Role>().notNull().default("owner"),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (table) => [
    uniqueIndex("keltar_account_email_unique").on(table.email),
    check("keltar_account_email_check", sql`length(${table.email}) > 0`),
  ],
);

/** Revocable sessions; the raw token is never stored, only its SHA-256 hash. */
export const sessionTable = sqliteTable(
  "keltar_session",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (table) => [
    uniqueIndex("keltar_session_token_hash_unique").on(table.tokenHash),
    index("keltar_session_account_index").on(table.accountId),
  ],
);

/** Scoped API keys. Only the prefix is shown after creation; the secret is hashed. */
export const apiKeyTable = sqliteTable(
  "keltar_api_key",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    role: text("role").$type<Role>().notNull().default("member"),
    createdAt: integer("created_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (table) => [
    uniqueIndex("keltar_api_key_hash_unique").on(table.keyHash),
    index("keltar_api_key_account_index").on(table.accountId),
  ],
);

/** Processor subscription mirror; status changes arrive as deduped webhooks. */
export const subscriptionTable = sqliteTable(
  "keltar_subscription",
  {
    accountId: text("account_id")
      .primaryKey()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    plan: text("plan").$type<Plan>().notNull(),
    status: text("status").$type<SubscriptionState>().notNull(),
    processorSubscriptionId: text("processor_subscription_id"),
    processorCustomerId: text("processor_customer_id"),
    currentPeriodEnd: integer("current_period_end"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check(
      "keltar_subscription_plan_check",
      sql`${table.plan} IN ('terminal','trader','agent')`,
    ),
  ],
);

/** Webhook receipts keyed by processor event id: replay of one id is a no-op. */
export const webhookEventTable = sqliteTable(
  "keltar_webhook_event",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    receivedAt: integer("received_at").notNull(),
  },
  (table) => [
    check("keltar_webhook_event_id_check", sql`length(${table.id}) > 0`),
  ],
);

/** Append-only metering ledger: one row per measured event, idempotent by event id. */
export const usageEventTable = sqliteTable(
  "keltar_usage_event",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    quantity: integer("quantity").notNull().default(1),
    occurredAt: integer("occurred_at").notNull(),
  },
  (table) => [
    index("keltar_usage_account_kind_index").on(table.accountId, table.kind),
    index("keltar_usage_occurred_index").on(table.occurredAt),
    check("keltar_usage_quantity_check", sql`${table.quantity} > 0`),
  ],
);

/** One-time sign-in tokens (email magic link or wallet nonce); hashed at rest. */
export const signInTokenTable = sqliteTable(
  "keltar_sign_in_token",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    purpose: text("purpose").notNull(),
    /** Lower-case EIP-55 address for wallet sign-in; null for email links. */
    address: text("address"),
    email: text("email"),
    message: text("message"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    consumedAt: integer("consumed_at"),
  },
  (table) => [
    uniqueIndex("keltar_sign_in_token_hash_unique").on(table.tokenHash),
  ],
);

/** Tenant-scoped user state; `type` is layout | watchlist | drawing (E17-04 tests each). */
export const userStateTable = sqliteTable(
  "keltar_user_state",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    key: text("key").notNull(),
    /** JSON payload; the shape is validated by the caller before storing. */
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("keltar_user_state_unique").on(
      table.accountId,
      table.type,
      table.key,
    ),
    check(
      "keltar_user_state_type_check",
      sql`${table.type} IN ('layout','watchlist','drawing')`,
    ),
  ],
);

/** Per-account period counters for tier quotas. */
export const usageCounterTable = sqliteTable(
  "keltar_usage_counter",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accountTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    windowStart: integer("window_start").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("keltar_usage_counter_unique").on(
      table.accountId,
      table.kind,
      table.windowStart,
    ),
    check("keltar_usage_counter_count_check", sql`${table.count} >= 0`),
  ],
);
