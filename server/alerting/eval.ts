// Purpose: Own the alert evaluation pipeline (E7-02): match signal events to
// rules, then hand off to the delivery queue with dedupe, throttle and quiet
// hours (E7-04) and per-tier quotas (E7-05).
//
// A match is: same signal name, threshold cleared (value >= threshold), and
// chain/asset filter (null matches any). A matched item is enqueued once:
// the dispatch key (ruleId, eventId) is deduped. Throttle limits items per
// rule per hour; quiet hours suppress delivery (recorded as suppressed).
// Over-quota (rules enabled > tier's alertRules) disables the excess rules
// with a notice and records them as quotaExceeded (E7-05).

import type { SignalEvent } from "../signal/signal";
import type { AlertRule } from "./rule";
import type { AlertRuleStore } from "./store";
import type { DeliveryQueue, DeliveryRecord, DispatchItem } from "./delivery";

/** The pipeline result for one batch of signal events. */
export interface EvaluationResult {
  readonly matched: ReadonlyArray<DispatchItem>;
  readonly suppressed: ReadonlyArray<string>;
  readonly throttled: ReadonlyArray<string>;
  readonly quotaExceeded: ReadonlyArray<string>;
  readonly records: ReadonlyArray<DeliveryRecord>;
}

/** Per-account tier quota lookup (E7-05): returns the limit or null. */
export type AlertQuotaLookup = (accountId: string) => number | null;

/** A signal event plus the account it belongs to (scanner sets it). */
export interface AccountSignalEvent extends SignalEvent {
  readonly accountId: string;
}

/** The evaluation pipeline contract. */
export interface AlertPipeline {
  readonly evaluate: (
    events: ReadonlyArray<AccountSignalEvent>,
    now: number,
  ) => EvaluationResult;
  /** Test alert: enqueues one synthetic delivery for a rule (E8-05 <1 min). */
  readonly testAlert: (
    accountId: string,
    ruleId: string,
    now: number,
  ) => DeliveryRecord | undefined;
}

/** Whether `event` matches the rule's filter and threshold. */
function matches(rule: AlertRule, event: SignalEvent): boolean {
  if (rule.signal !== event.signal) return false;
  if (event.value < rule.threshold) return false;
  if (rule.chain !== null && rule.chain !== event.chain) return false;
  if (rule.asset !== null && rule.asset !== event.subject) return false;
  return true;
}

/** Whether the time falls inside quiet hours [start, end) in UTC. */
function inQuietHours(rule: AlertRule, now: number): boolean {
  if (!rule.quietHours) return false;
  const hour = new Date(now).getUTCHours();
  const [start, end] = rule.quietHours;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/** Builds the pipeline over a rule store, delivery queue and quota lookup. */
export function createAlertPipeline(
  store: AlertRuleStore,
  queue: DeliveryQueue,
  quotaFor: AlertQuotaLookup = () => null,
): AlertPipeline {
  const throttleWindows = new Map<string, number[]>();
  const dispatched = new Set<string>();

  const evaluate = (
    events: ReadonlyArray<AccountSignalEvent>,
    now: number,
  ): EvaluationResult => {
    const matched: DispatchItem[] = [];
    const suppressed: string[] = [];
    const throttled: string[] = [];
    const quotaExceeded: string[] = [];

    for (const event of events) {
      const rules = store.listEnabled(event.accountId);
      // E7-05 per-tier quota: enabled rules over the tier's alertRules limit
      // are disabled with a notice (the notice shape is the 429 upgrade).
      const limit = quotaFor(event.accountId);
      let enabled = rules;
      if (limit !== null && rules.length > limit) {
        enabled = rules.slice(0, Math.max(0, limit));
        for (const rule of rules.slice(Math.max(0, limit))) {
          store.disable(event.accountId, rule.id, now);
          quotaExceeded.push(rule.id);
        }
      }
      for (const rule of enabled) {
        if (!matches(rule, event)) continue;
        const key = `${rule.id}\u0000${event.id}`;
        if (dispatched.has(key)) {
          suppressed.push(event.id);
          continue;
        }
        if (inQuietHours(rule, now)) {
          suppressed.push(event.id);
          continue;
        }
        if (rule.throttlePerHour > 0) {
          const window = throttleWindows.get(rule.id) ?? [];
          const recent = window.filter((time) => now - time < 3_600_000);
          if (recent.length >= rule.throttlePerHour) {
            throttled.push(event.id);
            continue;
          }
          recent.push(now);
          throttleWindows.set(rule.id, recent);
        }
        dispatched.add(key);
        const item: DispatchItem = {
          ruleId: rule.id,
          accountId: event.accountId,
          eventId: event.id,
          signal: event.signal,
          subject: event.subject,
          channel: rule.channel,
          value: event.value,
        };
        queue.enqueue(item);
        matched.push(item);
      }
    }

    const records = queue.drain(now);
    return { matched, suppressed, throttled, quotaExceeded, records };
  };

  const testAlert = (
    accountId: string,
    ruleId: string,
    now: number,
  ): DeliveryRecord | undefined => {
    const rule = store.get(accountId, ruleId);
    if (!rule) return undefined;
    const item: DispatchItem = {
      ruleId: rule.id,
      accountId,
      eventId: `test_alert:${rule.id}:${now}`,
      signal: rule.signal,
      subject: rule.asset ?? "test",
      channel: rule.channel,
      value: rule.threshold,
    };
    queue.enqueue(item);
    const records = queue.drain(now);
    return records[0];
  };

  return { evaluate, testAlert };
}
