// Purpose: Applies the 20261223032242_keltar-account forward-only SQLite migration.

import { Effect } from "effect";
import type { DatabaseMigration } from "../migration";

const migration: DatabaseMigration.Migration = {
  id: "20261223032242_keltar-account",
  /**
   * Applies this migration inside the runner-owned transaction.
   *
   * @example
   * ```ts
   * yield* migration.up(transaction);
   * ```
   */
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`keltar_account\` (
          \`id\` text PRIMARY KEY,
          \`email\` text NOT NULL,
          \`role\` text DEFAULT 'owner' NOT NULL,
          \`created_at\` integer NOT NULL,
          \`deleted_at\` integer,
          CONSTRAINT "keltar_account_email_check" CHECK(length("email") > 0)
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_api_key\` (
          \`id\` text PRIMARY KEY,
          \`account_id\` text NOT NULL,
          \`name\` text NOT NULL,
          \`prefix\` text NOT NULL,
          \`key_hash\` text NOT NULL,
          \`role\` text DEFAULT 'member' NOT NULL,
          \`created_at\` integer NOT NULL,
          \`revoked_at\` integer,
          CONSTRAINT \`fk_keltar_api_key_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_session\` (
          \`id\` text PRIMARY KEY,
          \`account_id\` text NOT NULL,
          \`token_hash\` text NOT NULL,
          \`created_at\` integer NOT NULL,
          \`expires_at\` integer NOT NULL,
          \`revoked_at\` integer,
          CONSTRAINT \`fk_keltar_session_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_sign_in_token\` (
          \`id\` text PRIMARY KEY,
          \`token_hash\` text NOT NULL,
          \`purpose\` text NOT NULL,
          \`address\` text,
          \`email\` text,
          \`message\` text,
          \`created_at\` integer NOT NULL,
          \`expires_at\` integer NOT NULL,
          \`consumed_at\` integer
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_subscription\` (
          \`account_id\` text PRIMARY KEY,
          \`plan\` text NOT NULL,
          \`status\` text NOT NULL,
          \`processor_subscription_id\` text,
          \`processor_customer_id\` text,
          \`current_period_end\` integer,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_keltar_subscription_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT "keltar_subscription_plan_check" CHECK("plan" IN ('terminal','trader','agent'))
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_usage_counter\` (
          \`account_id\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`window_start\` integer NOT NULL,
          \`count\` integer DEFAULT 0 NOT NULL,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_keltar_usage_counter_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT "keltar_usage_counter_count_check" CHECK("count" >= 0)
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_usage_event\` (
          \`id\` text PRIMARY KEY,
          \`account_id\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`quantity\` integer DEFAULT 1 NOT NULL,
          \`occurred_at\` integer NOT NULL,
          CONSTRAINT \`fk_keltar_usage_event_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT "keltar_usage_quantity_check" CHECK("quantity" > 0)
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_user_state\` (
          \`account_id\` text NOT NULL,
          \`type\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text NOT NULL,
          \`updated_at\` integer NOT NULL,
          CONSTRAINT \`fk_keltar_user_state_account_id_keltar_account_id_fk\` FOREIGN KEY (\`account_id\`) REFERENCES \`keltar_account\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT "keltar_user_state_type_check" CHECK("type" IN ('layout','watchlist','drawing'))
        );
      `);
      yield* tx.run(`
        CREATE TABLE \`keltar_webhook_event\` (
          \`id\` text PRIMARY KEY,
          \`type\` text NOT NULL,
          \`received_at\` integer NOT NULL,
          CONSTRAINT "keltar_webhook_event_id_check" CHECK(length("id") > 0)
        );
      `);
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_account_email_unique` ON `keltar_account` (`email`);",
      );
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_api_key_hash_unique` ON `keltar_api_key` (`key_hash`);",
      );
      yield* tx.run(
        "CREATE INDEX `keltar_api_key_account_index` ON `keltar_api_key` (`account_id`);",
      );
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_session_token_hash_unique` ON `keltar_session` (`token_hash`);",
      );
      yield* tx.run(
        "CREATE INDEX `keltar_session_account_index` ON `keltar_session` (`account_id`);",
      );
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_sign_in_token_hash_unique` ON `keltar_sign_in_token` (`token_hash`);",
      );
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_usage_counter_unique` ON `keltar_usage_counter` (`account_id`,`kind`,`window_start`);",
      );
      yield* tx.run(
        "CREATE INDEX `keltar_usage_account_kind_index` ON `keltar_usage_event` (`account_id`,`kind`);",
      );
      yield* tx.run(
        "CREATE INDEX `keltar_usage_occurred_index` ON `keltar_usage_event` (`occurred_at`);",
      );
      yield* tx.run(
        "CREATE UNIQUE INDEX `keltar_user_state_unique` ON `keltar_user_state` (`account_id`,`type`,`key`);",
      );
    });
  },
};

export default migration;
