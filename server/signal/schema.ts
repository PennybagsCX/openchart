// Purpose: Own the KeltarHQ signal and alerting tables (E6-03, E7-01, E7-03).
//
// Additive only and in this module's own namespace: signal_event, alert_rule,
// alert_delivery. `accountId` is a plain text column (the account table is
// owned by the auth/billing module; the FK is added by that module's card).
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** One persisted signal event, unique per (signal, subject, window) (E6-03). */
export const signalEventTable = sqliteTable(
  "keltar_signal_event",
  {
    id: text("id").primaryKey(),
    signal: text("signal").notNull(),
    subject: text("subject").notNull(),
    chain: text("chain"),
    window: text("window").notNull(),
    windowStart: integer("window_start").notNull(),
    windowEnd: integer("window_end").notNull(),
    value: real("value").notNull(),
    threshold: real("threshold").notNull(),
    executableNotional: real("executable_notional"),
    time: integer("time").notNull(),
  },
  (table) => [
    uniqueIndex("keltar_signal_event_unique").on(
      table.signal,
      table.subject,
      table.window,
    ),
    index("keltar_signal_event_time_index").on(table.time),
    check(
      "keltar_signal_event_value_check",
      sql`sqlite_typeof(${table.value}) IN ('integer','real')`,
    ),
  ],
);

/** One alert rule, scoped per account (E7-01). */
export const alertRuleTable = sqliteTable(
  "keltar_alert_rule",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    signal: text("signal").notNull(),
    threshold: real("threshold").notNull(),
    chain: text("chain"),
    asset: text("asset"),
    channel: text("channel").notNull(),
    webhookUrl: text("webhook_url"),
    throttlePerHour: integer("throttle_per_hour").notNull().default(0),
    enabled: integer("enabled").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("keltar_alert_rule_account_index").on(table.accountId),
    check(
      "keltar_alert_rule_channel_check",
      sql`${table.channel} IN ('in_app','webhook','messaging')`,
    ),
    check(
      "keltar_alert_rule_signal_check",
      sql`${table.signal} IN ('funding_carry','level_alert')`,
    ),
  ],
);

/** One delivery attempt record per (rule, event) (E7-03). */
export const alertDeliveryTable = sqliteTable(
  "keltar_alert_delivery",
  {
    id: text("id").primaryKey(),
    ruleId: text("rule_id").notNull(),
    accountId: text("account_id").notNull(),
    eventId: text("event_id").notNull(),
    channel: text("channel").notNull(),
    attempts: integer("attempts").notNull(),
    status: text("status").notNull(),
    latencyMs: integer("latency_ms"),
    lastError: text("last_error"),
    time: integer("time").notNull(),
  },
  (table) => [
    index("keltar_alert_delivery_account_index").on(table.accountId),
    index("keltar_alert_delivery_event_index").on(table.eventId),
    check(
      "keltar_alert_delivery_status_check",
      sql`${table.status} IN ('sent','failed','retrying','dead','suppressed')`,
    ),
  ],
);
