// Purpose: Exercise the golden-file scan (E6-01), signal definitions (E6-02),
// scanner dedupe (E6-03), scoring (E6-05) and forward tracker (E6-06).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createScanner } from "./scanner";
import { createSignalRegistry } from "./registry";
import { FUNDING_CARRY_THRESHOLD_BPS, levelAlertSignal } from "./definitions";
import { NO_TRADEABLE_CANDIDATES, rankTopN } from "./score";
import { createForwardTracker } from "./forward";
import { reportBySignal, outcomeFor } from "./backtest";
import type { SignalInput } from "./signal";

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "./fixtures/funding-scan-2026-12-22.golden.json",
        import.meta.url,
      ),
    ),
    "utf8",
  ),
) as {
  window: string;
  inputs: SignalInput[];
  expectedEvents: {
    id: string;
    signal: string;
    subject: string;
    value: number;
    threshold: number;
  }[];
  expectedFeed: {
    status: string;
    top: { subject: string; executableNotional: number }[];
  };
};

describe("signal definitions (E6-02)", () => {
  it("documents the funding/carry threshold in bps", () => {
    expect(FUNDING_CARRY_THRESHOLD_BPS).toBe(300);
  });

  it("excludes a null funding input rather than zero-filling", () => {
    const base = fixture.inputs[0]!;
    const registry = createSignalRegistry();
    const scanner = createScanner(registry);
    const result = scanner.run([{ ...base, annualizedFundingBps: null }]);
    expect(result.events.map((e) => e.signal)).not.toContain("funding_carry");
  });

  it("level alert fires at or below the level, never above", () => {
    const base = fixture.inputs[0]!;
    const spot = base.spotPriceUsd ?? 0;
    const below = levelAlertSignal.evaluate({ ...base, levelPriceUsd: spot });
    const above = levelAlertSignal.evaluate({
      ...base,
      levelPriceUsd: spot - 1,
    });
    expect(below?.signal).toBe("level_alert");
    expect(above).toBeNull();
  });
});

describe("golden-file scan (E6-01)", () => {
  it("reproduces the historical fixture within tolerance", () => {
    const registry = createSignalRegistry();
    const scanner = createScanner(registry);
    const result = scanner.run(fixture.inputs);
    const got = result.events
      .filter((e) => e.signal === "funding_carry")
      .map((e) => ({
        id: e.id,
        signal: e.signal,
        subject: e.subject,
        value: e.value,
        threshold: e.threshold,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const want = [...fixture.expectedEvents].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    expect(got.length).toBe(want.length);
    for (let i = 0; i < want.length; i++) {
      expect(got[i]!.id).toBe(want[i]!.id);
      expect(Math.abs(got[i]!.value - want[i]!.value)).toBeLessThanOrEqual(
        1e-9,
      );
      expect(got[i]!.threshold).toBe(want[i]!.threshold);
    }
  });
});

describe("scanner dedupe (E6-03)", () => {
  it("emits no duplicate signal per (signal, subject, window)", () => {
    const scanner = createScanner(createSignalRegistry());
    const first = scanner.run(fixture.inputs);
    const second = scanner.run(fixture.inputs);
    expect(second.events).toHaveLength(0);
    expect(second.deduped.length).toBe(first.events.length);
    expect(scanner.queryWindow(fixture.window).length).toBe(
      first.events.length,
    );
  });
});

describe("executable notional ranking (E6-05)", () => {
  it("ranks by min(OI, 24h vol) * spread + spot-leg depth, deterministically", () => {
    const scanner = createScanner(createSignalRegistry());
    const events = scanner.run(fixture.inputs).events;
    const feed = rankTopN(events, 3);
    expect(feed.status).toBe("ok");
    expect(feed.candidates[0]!.event.subject).toBe(
      fixture.expectedFeed.top[0]!.subject,
    );
    const again = rankTopN(events, 3);
    expect(again.candidates.map((c) => c.event.id)).toEqual(
      feed.candidates.map((c) => c.event.id),
    );
  });

  it("returns no_tradeable_candidates, never a padded list, when nothing clears", () => {
    const scanner = createScanner(createSignalRegistry());
    const events = scanner.run(fixture.inputs).events;
    const feed = rankTopN(events, 3, 1e15);
    expect(feed.status).toBe(NO_TRADEABLE_CANDIDATES);
    expect(feed.candidates).toHaveLength(0);
  });

  it("excludes a row missing any input instead of zero-filling it", () => {
    const scanner = createScanner(createSignalRegistry());
    const events = scanner.run(fixture.inputs).events;
    const missing = events.map((e, i) =>
      i === 0 ? { ...e, inputs: { ...e.inputs, volume24hUsd: null } } : e,
    );
    const feed = rankTopN(missing, 10);
    expect(feed.candidates.some((c) => c.event.id === events[0]!.id)).toBe(
      false,
    );
  });
});

describe("forward tracker (E6-06)", () => {
  it("auto-tracks every emitted signal and exposes a PnL series by signal", () => {
    const scanner = createScanner(createSignalRegistry());
    const tracker = createForwardTracker();
    const events = scanner.run(fixture.inputs).events;
    for (const event of events) tracker.track(event, 100);
    tracker.mark("hyperliquid:BTC", 110, 1797811300000);
    const series = tracker.pnlSeries("funding_carry");
    expect(series.length).toBeGreaterThan(0);
    expect(series.some((p) => p.pnlUsd === 10)).toBe(true);
    expect(tracker.positions("funding_carry").length).toBe(events.length);
  });
});

describe("backtest report (E6-04)", () => {
  it("stores hit-rate and return metrics per signal", () => {
    const scanner = createScanner(createSignalRegistry());
    const events = scanner.run(fixture.inputs).events;
    const prices = [
      { subject: "hyperliquid:BTC", time: 1797811300000, priceUsd: 96000 },
      { subject: "binance:SOLUSDT", time: 1797811300000, priceUsd: 185 },
    ];
    const outcomes = events.map((event) =>
      outcomeFor(event, prices, 100, 86_400_000),
    );
    const reports = reportBySignal(outcomes);
    expect(reports.length).toBeGreaterThan(0);
    expect(reports[0]!.hitRate).toBeGreaterThanOrEqual(0);
    expect(reports[0]!.hitRate).toBeLessThanOrEqual(1);
    expect(
      reports[0]!.meanReturnBps === null ||
        Number.isFinite(reports[0]!.meanReturnBps),
    ).toBe(true);
  });
});
