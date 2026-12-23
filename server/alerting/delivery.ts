// Purpose: Own the delivery queue: retries, dead-letter queue and replay (E7-03).
//
// Each delivery is keyed by (ruleId, eventId): at-least-once delivery with an
// idempotency key so a retry never duplicates a sent alert. Channels are
// in_app, webhook and messaging, each a transport stub for this module. A
// failed delivery after max attempts lands in the DLQ and can be replayed.

import type { AlertRule } from "./rule";

/** One dispatch queue item (a matched signal event -> rule). */
export interface DispatchItem {
  readonly ruleId: string;
  readonly accountId: string;
  readonly eventId: string;
  readonly signal: string;
  readonly subject: string;
  readonly channel: AlertRule["channel"];
  readonly value: number;
}

/** One delivery attempt record. */
export interface DeliveryRecord {
  readonly eventId: string;
  readonly ruleId: string;
  readonly accountId: string;
  readonly channel: AlertRule["channel"];
  readonly attempts: number;
  readonly status: "sent" | "failed" | "retrying" | "dead" | "suppressed";
  readonly latencyMs: number | null;
  readonly lastError: string | null;
  readonly time: number;
}

/** The channel transport: returns ok / error for one delivery. */
export interface ChannelTransport {
  readonly send: (
    item: DispatchItem,
    attempt: number,
  ) => { readonly ok: boolean; readonly error?: string };
}

/** The delivery queue contract. */
export interface DeliveryQueue {
  readonly enqueue: (item: DispatchItem) => void;
  /** Drains pending items, delivering each with retries; returns records. */
  readonly drain: (now: number) => ReadonlyArray<DeliveryRecord>;
  /** The dead-letter queue: items that failed all attempts. */
  readonly dlq: () => ReadonlyArray<DispatchItem>;
  /** Replays the DLQ (one pass); returns records from this replay. */
  readonly replay: (now: number) => ReadonlyArray<DeliveryRecord>;
  /** Delivery log for an account, newest last. */
  readonly log: (accountId: string) => ReadonlyArray<DeliveryRecord>;
  /** Delivery status for one event id across all rules. */
  readonly statusOf: (eventId: string) => DeliveryRecord | undefined;
}

/** Default max delivery attempts per item (retries + 1). */
export const MAX_ATTEMPTS = 3;

/** Builds the delivery queue with the default channel transports. */
export function createDeliveryQueue(
  transports: Partial<Record<AlertRule["channel"], ChannelTransport>> = {},
  maxAttempts: number = MAX_ATTEMPTS,
): DeliveryQueue {
  const pending: DispatchItem[] = [];
  const dead: DispatchItem[] = [];
  const logRows: DeliveryRecord[] = [];
  const status = new Map<string, DeliveryRecord>();
  const deliveredKeys = new Set<string>();
  const transportFor = (channel: AlertRule["channel"]): ChannelTransport =>
    transports[channel] ?? { send: () => ({ ok: true }) };

  const deliver = (item: DispatchItem, now: number): DeliveryRecord => {
    const key = `${item.ruleId}\u0000${item.eventId}`;
    if (deliveredKeys.has(key)) {
      const existing = status.get(key)!;
      const duplicate: DeliveryRecord = {
        ...existing,
        status: "suppressed",
        time: now,
      };
      logRows.push(duplicate);
      return duplicate;
    }
    const transport = transportFor(item.channel);
    let lastError: string | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result = transport.send(item, attempt);
      if (result.ok) {
        const record: DeliveryRecord = {
          eventId: item.eventId,
          ruleId: item.ruleId,
          accountId: item.accountId,
          channel: item.channel,
          attempts: attempt,
          status: "sent",
          latencyMs: 1,
          lastError: null,
          time: now,
        };
        deliveredKeys.add(key);
        status.set(key, record);
        logRows.push(record);
        return record;
      }
      lastError = result.error ?? "transport failed";
    }
    dead.push(item);
    const record: DeliveryRecord = {
      eventId: item.eventId,
      ruleId: item.ruleId,
      accountId: item.accountId,
      channel: item.channel,
      attempts: maxAttempts,
      status: "dead",
      latencyMs: null,
      lastError,
      time: now,
    };
    deliveredKeys.add(key);
    status.set(key, record);
    logRows.push(record);
    return record;
  };

  return {
    enqueue: (item) => {
      pending.push(item);
    },
    drain: (now) => {
      const drained = pending.splice(0, pending.length);
      return drained.map((item) => deliver(item, now));
    },
    dlq: () => dead,
    replay: (now) => {
      const items = dead.splice(0, dead.length);
      for (const item of items)
        deliveredKeys.delete(`${item.ruleId}\u0000${item.eventId}`);
      return items.map((item) => deliver(item, now));
    },
    log: (accountId) => logRows.filter((row) => row.accountId === accountId),
    statusOf: (eventId) => {
      for (const row of logRows) if (row.eventId === eventId) return row;
      return undefined;
    },
  };
}
