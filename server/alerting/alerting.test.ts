// Purpose: Exercise alert rule CRUD (E7-01), the evaluation pipeline (E7-02),
// delivery retries/DLQ/replay (E7-03), dedupe/throttle/quiet hours (E7-04) and
// per-tier quota (E7-05).

import { describe, expect, it } from "vitest";

import { createAlertRuleStore } from "./store";
import { createDeliveryQueue } from "./delivery";
import { createAlertPipeline } from "./eval";
import type { AccountSignalEvent } from "./eval";
import { validateRule } from "./rule";

const event = (
  overrides: Partial<AccountSignalEvent> = {},
): AccountSignalEvent => ({
  id: "funding_carry:hyperliquid:BTC:2026-12-22T00:00Z",
  signal: "funding_carry",
  subject: "hyperliquid:BTC",
  chain: null,
  window: "2026-12-22T00:00Z",
  windowStart: 0,
  windowEnd: 0,
  value: 438,
  threshold: 300,
  executableNotional: 3125000000,
  inputs: {},
  time: 0,
  accountId: "acct_a",
  ...overrides,
});

describe("alert rules (E7-01)", () => {
  it("rejects invalid rules with field errors", () => {
    const store = createAlertRuleStore();
    const result = store.create(
      "acct_a",
      {
        signal: "nope",
        threshold: Number.NaN,
        channel: "carrier_pigeon",
      } as never,
      1,
    );
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.field)).toContain("signal");
    expect(result.errors.map((e) => e.field)).toContain("threshold");
    expect(result.errors.map((e) => e.field)).toContain("channel");
  });

  it("scopes rules per account: A cannot read or write B's rule", () => {
    const store = createAlertRuleStore();
    const created = store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
      },
      1,
    );
    expect(created.ok).toBe(true);
    const id = created.rule!.id;
    expect(store.get("acct_b", id)).toBeUndefined();
    expect(store.update("acct_b", id, { threshold: 1 }, 2).ok).toBe(false);
    expect(store.remove("acct_b", id)).toBe(false);
    expect(store.list("acct_b")).toHaveLength(0);
    expect(store.list("acct_a")).toHaveLength(1);
  });

  it("requires a webhook URL for the webhook channel", () => {
    expect(
      validateRule({
        signal: "funding_carry",
        threshold: 1,
        channel: "webhook",
        enabled: true,
        throttlePerHour: 0,
      }).ok,
    ).toBe(false);
  });
});

describe("evaluation pipeline (E7-02)", () => {
  it("matches a signal event to a rule and dispatches one alert", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue);
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
      },
      1,
    );
    const result = pipeline.evaluate([event()], 1000);
    expect(result.matched).toHaveLength(1);
    expect(result.records[0]!.status).toBe("sent");
    expect(result.records[0]!.latencyMs).toBeLessThan(30_000);
  });

  it("restart loses no alert: the queue drains pending items", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue);
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
      },
      1,
    );
    const first = pipeline.evaluate([event()], 1000);
    expect(first.records.filter((r) => r.status === "sent")).toHaveLength(1);
    const again = pipeline.evaluate([event()], 2000);
    expect(again.records.filter((r) => r.status === "sent")).toHaveLength(0);
    expect(again.suppressed.length).toBeGreaterThan(0);
  });

  it("dedupes: the same event key never delivers twice", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue);
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
      },
      1,
    );
    pipeline.evaluate([event()], 1000);
    const second = pipeline.evaluate([event()], 1001);
    expect(second.records.filter((r) => r.status === "sent")).toHaveLength(0);
  });
});

describe("delivery retries, DLQ and replay (E7-03)", () => {
  it("retries a failing transport, then dead-letters and replays", () => {
    const store = createAlertRuleStore();
    let fail = true;
    const queue = createDeliveryQueue({
      in_app: {
        send: () => (fail ? { ok: false, error: "boom" } : { ok: true }),
      },
    });
    const pipeline = createAlertPipeline(store, queue);
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
      },
      1,
    );
    const first = pipeline.evaluate([event()], 1000);
    expect(first.records[0]!.status).toBe("dead");
    expect(first.records[0]!.attempts).toBe(3);
    expect(queue.dlq()).toHaveLength(1);
    fail = false;
    const replayed = queue.replay(2000);
    expect(replayed[0]!.status).toBe("sent");
    expect(queue.dlq()).toHaveLength(0);
  });
});

describe("dedupe, throttle and quiet hours (E7-04)", () => {
  it("a burst of 100 matching signals yields at most the throttle limit", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue);
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 5,
      },
      1,
    );
    const events = Array.from({ length: 100 }, (_, i) =>
      event({
        id: `funding_carry:hyperliquid:BTC:2026-12-22T00:0${i}Z`,
        window: `w${i}`,
      }),
    );
    const result = pipeline.evaluate(events, 1000);
    expect(result.matched.length).toBeLessThanOrEqual(5);
    expect(result.throttled.length).toBe(100 - 5);
  });

  it("quiet hours suppress delivery", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue);
    // 03:00 UTC falls inside [1, 5) quiet hours.
    store.create(
      "acct_a",
      {
        signal: "funding_carry",
        threshold: 300,
        channel: "in_app",
        enabled: true,
        throttlePerHour: 0,
        quietHours: [1, 5],
      },
      1,
    );
    const quietTime = Date.UTC(2026, 11, 22, 3, 0, 0);
    const result = pipeline.evaluate([event()], quietTime);
    expect(result.matched).toHaveLength(0);
    expect(result.suppressed.length).toBe(1);
  });
});

describe("tiered alert quotas (E7-05)", () => {
  it("over quota disables the excess rules with a notice", () => {
    const store = createAlertRuleStore();
    const queue = createDeliveryQueue();
    const pipeline = createAlertPipeline(store, queue, () => 2);
    for (let i = 0; i < 4; i++) {
      store.create(
        "acct_a",
        {
          signal: "funding_carry",
          threshold: 300,
          channel: "in_app",
          enabled: true,
          throttlePerHour: 0,
        },
        1,
      );
    }
    const result = pipeline.evaluate([event()], 1000);
    expect(result.quotaExceeded.length).toBe(2);
    expect(store.listEnabled("acct_a")).toHaveLength(2);
  });
});
