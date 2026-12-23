// Purpose: Own the alert rule store: per-account CRUD with validation (E7-01).
//
// Rules are scoped per account: every read and write takes the accountId and
// only returns or mutates that account's rules. A missing rule in another
// account is a not-found, never a leak. In memory for this module.

import type {
  AlertRule,
  AlertRuleInput,
  FieldError,
  ValidationResult,
} from "./rule";
import { validateRule } from "./rule";

/** Result of a validated CRUD write. */
export interface RuleWriteResult {
  readonly ok: boolean;
  readonly rule?: AlertRule;
  readonly errors: ReadonlyArray<FieldError>;
}

/** The rule store contract. */
export interface AlertRuleStore {
  readonly create: (
    accountId: string,
    input: Partial<AlertRuleInput>,
    now: number,
  ) => RuleWriteResult;
  readonly update: (
    accountId: string,
    ruleId: string,
    input: Partial<AlertRuleInput>,
    now: number,
  ) => RuleWriteResult;
  readonly remove: (accountId: string, ruleId: string) => boolean;
  readonly get: (accountId: string, ruleId: string) => AlertRule | undefined;
  readonly list: (accountId: string) => ReadonlyArray<AlertRule>;
  /** Enabled rules for an account, the evaluation pipeline's input. */
  readonly listEnabled: (accountId: string) => ReadonlyArray<AlertRule>;
  /** Disables one rule (used by the per-tier quota over-quota path). */
  readonly disable: (
    accountId: string,
    ruleId: string,
    now: number,
  ) => AlertRule | undefined;
}

let sequence = 0;

/** Builds an in-memory rule store keyed by account + rule id. */
export function createAlertRuleStore(): AlertRuleStore {
  const rules = new Map<string, AlertRule>();
  const key = (accountId: string, ruleId: string) =>
    `${accountId}\u0000${ruleId}`;

  return {
    create: (accountId, input, now) => {
      const validation: ValidationResult = validateRule(input);
      if (!validation.ok) return { ok: false, errors: validation.errors };
      const id = `alr_${(++sequence).toString(36)}_${now.toString(36)}`;
      const rule: AlertRule = {
        id,
        accountId,
        signal: input.signal!,
        threshold: input.threshold!,
        chain: input.chain ?? null,
        asset: input.asset ?? null,
        channel: input.channel!,
        webhookUrl: input.webhookUrl ?? null,
        throttlePerHour: input.throttlePerHour ?? 0,
        quietHours: input.quietHours ?? null,
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      };
      rules.set(key(accountId, id), rule);
      return { ok: true, rule, errors: [] };
    },
    update: (accountId, ruleId, input, now) => {
      const existing = rules.get(key(accountId, ruleId));
      if (!existing)
        return {
          ok: false,
          errors: [{ field: "id", message: "rule not found" }],
        };
      const merged = { ...existing, ...input, id: existing.id, accountId };
      const validation = validateRule(merged);
      if (!validation.ok) return { ok: false, errors: validation.errors };
      const updated: AlertRule = { ...merged, updatedAt: now };
      rules.set(key(accountId, ruleId), updated);
      return { ok: true, rule: updated, errors: [] };
    },
    remove: (accountId, ruleId) => rules.delete(key(accountId, ruleId)),
    get: (accountId, ruleId) => rules.get(key(accountId, ruleId)),
    list: (accountId) => {
      const out: AlertRule[] = [];
      for (const rule of rules.values())
        if (rule.accountId === accountId) out.push(rule);
      return out;
    },
    listEnabled: (accountId) => {
      const out: AlertRule[] = [];
      for (const rule of rules.values()) {
        if (rule.accountId === accountId && rule.enabled) out.push(rule);
      }
      return out;
    },
    disable: (accountId, ruleId, now) => {
      const existing = rules.get(key(accountId, ruleId));
      if (!existing) return undefined;
      const disabled: AlertRule = {
        ...existing,
        enabled: false,
        updatedAt: now,
      };
      rules.set(key(accountId, ruleId), disabled);
      return disabled;
    },
  };
}
