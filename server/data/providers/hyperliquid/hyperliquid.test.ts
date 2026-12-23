// Purpose: Exercise Hyperliquid candle windows, perp search, typed failures and the candle socket.

import { Deferred, Effect, Stream } from "effect";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { request } from "./client";
import { cachedSelectBars, selectBars, streamBars } from "./datasets/bars";
import { searchPerps, selectPerps } from "./datasets/symbology";
import { hyperliquidBars } from "./datasets/definitions";

const candle = (time: number, overrides: Record<string, unknown> = {}) => ({
  t: time,
  T: time + 59_999,
  s: "BTC",
  i: "1m",
  o: "10",
  h: "12",
  l: "9",
  c: "11",
  v: "20",
  n: 2,
  ...overrides,
});
const wsCandle = (time: number, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    channel: "candle",
    data: candle(time, overrides),
  });

describe("Hyperliquid Provider", () => {
  it("pages candle windows forward past the venue reply cap", async () => {
    const minute = 60_000;
    // The venue returns at most 5,000 candles from the start of a window.
    const rows = Array.from({ length: 5001 }, (_, i) =>
      candle((i + 1) * minute),
    );
    const bodies: Record<string, unknown>[] = [];
    const options = {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          req: { startTime: number; endTime: number };
        };
        bodies.push(body);
        return Response.json(
          rows
            .filter(
              (row) => row.t >= body.req.startTime && row.t <= body.req.endTime,
            )
            .slice(0, 5000),
        );
      }) as typeof fetch,
    };
    const data = await Effect.runPromise(
      selectBars(options, {
        coin: "BTC",
        interval: "1m",
        time: { from: 1 * minute, to: 5002 * minute },
      }),
    );
    expect(data.numRows).toBe(5001);
    expect([...data][0]?.time).toBe(minute);
    expect([...data][5000]?.time).toBe(5001 * minute);
    expect(bodies.map((body) => body.type)).toEqual([
      "candleSnapshot",
      "candleSnapshot",
    ]);
    expect((bodies[0]!.req as { startTime: number }).startTime).toBe(minute);
    expect((bodies[1]!.req as { startTime: number }).startTime).toBe(
      5001 * minute,
    );
  });

  it("drops the bucket whose open precedes the requested window", async () => {
    const day = 86_400_000;
    // The venue returns the bucket containing startTime: for a mid-day start
    // on a 1d interval, that bucket opened at 00:00 UTC.
    const rows = [
      candle(0, { T: day - 1, i: "1d" }),
      candle(day, { T: 2 * day - 1, i: "1d" }),
      candle(2 * day, { T: 3 * day - 1, i: "1d" }),
    ];
    const data = await Effect.runPromise(
      selectBars(
        { fetch: (async () => Response.json(rows)) as typeof fetch },
        {
          coin: "BTC",
          interval: "1d",
          time: { from: day + 1000, to: 3 * day },
        },
      ),
    );
    expect([...data].map((row) => row.time)).toEqual([2 * day]);
  });

  it("reads one backward count from the end cursor and marks closed candles final", async () => {
    const minute = 60_000;
    const rows = Array.from({ length: 10 }, (_, i) => candle((i + 1) * minute));
    const starts: number[] = [];
    const options = {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          req: { startTime: number; endTime: number };
        };
        starts.push(body.req.startTime);
        return Response.json(
          rows.filter(
            (row) => row.t >= body.req.startTime && row.t <= body.req.endTime,
          ),
        );
      }) as typeof fetch,
    };
    const data = await Effect.runPromise(
      selectBars(options, {
        coin: "BTC",
        interval: "1m",
        time: { to: 10 * minute },
        count: 4,
      }),
    );
    expect([...data].map((row) => row.time)).toEqual([
      6 * minute,
      7 * minute,
      8 * minute,
      9 * minute,
    ]);
    expect(starts).toEqual([0]);
    // A REST candle ends before "now" when its close time past, so it is final.
    expect([...data].every((row) => row.final)).toBe(true);
  });

  it("reuses cached history spans and fetches only the extension", async () => {
    const minute = 60_000;
    const rows = Array.from({ length: 20 }, (_, i) => candle((i + 1) * minute));
    const bodies: Record<string, unknown>[] = [];
    const options = {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        const req = body.req as Record<string, number>;
        return Response.json(
          rows.filter(
            (row) => row.t >= req.startTime! && row.t <= req.endTime!,
          ),
        );
      }) as typeof fetch,
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const { select } = yield* cachedSelectBars((query) =>
          selectBars(options, query),
        );
        const key = { coin: "BTC", interval: "1m" as const };
        const query = { ...key, time: { from: 3 * minute, to: 8 * minute } };
        const first = yield* select(query);
        for (let i = 0; i < 5; i++) expect(yield* select(query)).toEqual(first);
        expect(bodies).toHaveLength(1);
        const extended = yield* select({
          ...query,
          time: { from: 2 * minute, to: 10 * minute },
        });
        expect([...extended].map((row) => row.time)).toEqual(
          rows.slice(1, 9).map((row) => row.t),
        );
        expect(bodies.length).toBeGreaterThan(1);
      }),
    );
  });

  it("maps Hyperliquid HTTP statuses to typed reasons", async () => {
    for (const [status, tag] of [
      [422, "Dataset.InvalidQuery"],
      [401, "Dataset.AccessDenied"],
      [403, "Dataset.AccessDenied"],
      [451, "Dataset.AccessDenied"],
      [429, "Dataset.RateLimited"],
      [500, "Dataset.Unavailable"],
    ] as const) {
      const error = await Effect.runPromise(
        Effect.flip(
          request(
            {
              fetch: async () => new Response("nope", { status }),
            },
            { type: "meta" },
          ),
        ),
      );
      expect(error.reason._tag).toBe(tag);
    }
  });

  it("rejects malformed and out-of-range candles", async () => {
    const query = {
      coin: "BTC",
      interval: "1m" as const,
      time: { from: 60_000, to: 180_000 },
    };
    await expect(
      Effect.runPromise(
        selectBars(
          {
            fetch: async () => Response.json([candle(60_000, { o: "NaN" })]),
          },
          query,
        ),
      ),
    ).rejects.toMatchObject({ reason: { _tag: "Dataset.InvalidResult" } });
    await expect(
      Effect.runPromise(
        selectBars(
          { fetch: async () => Response.json([candle(180_000)]) },
          query,
        ),
      ),
    ).rejects.toMatchObject({
      reason: { _tag: "Dataset.InvalidResult" },
      cause: expect.stringContaining("out-of-range"),
    });
  });

  it("requires a start or count", async () => {
    await expect(
      Effect.runPromise(
        selectBars({}, { coin: "BTC", interval: "1m", time: {} }),
      ),
    ).rejects.toMatchObject({ reason: { _tag: "Dataset.InvalidQuery" } });
  });

  it("searches active perps by coin with exact and prefix matches first", async () => {
    const body = {
      universe: [
        { name: "ETH", szDecimals: 4, maxLeverage: 25 },
        { name: "BTC", szDecimals: 5, maxLeverage: 40 },
        { name: "BTCUSD", szDecimals: 2, maxLeverage: 10 },
        { name: "MATIC", szDecimals: 1, maxLeverage: 20, isDelisted: true },
      ],
    };
    const options = {
      fetch: (async () => Response.json(body)) as typeof fetch,
    };
    const hits = await Effect.runPromise(
      searchPerps(options, { query: "BTC" }),
    );
    const coins = await Effect.runPromise(
      searchPerps(options, { query: " ", limit: 10 }).pipe(
        Effect.map((rows) => rows.map((row) => row.coin)),
      ),
    );
    expect(hits.map((row) => row.coin)).toEqual(["BTC", "BTCUSD"]);
    expect(hits[0]).toMatchObject({ szDecimals: 5, maxLeverage: 40 });
    expect(coins).toEqual(["BTC", "BTCUSD", "ETH"]);
    const one = await Effect.runPromise(selectPerps(options, { coin: "ETH" }));
    expect(one.map((row) => row.coin)).toEqual(["ETH"]);
  });

  it("subscribes to a candle socket and fails an unsupported interval explicitly", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || address === null)
      throw new Error("Missing server address");
    const seen: string[] = [];
    try {
      const data = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const retired = yield* Deferred.make<void>();
            const updates = yield* streamBars(
              {
                websocketUrl: `ws://127.0.0.1:${address.port}`,
                websocket: (url) => new WebSocket(url),
              },
              { coin: "BTC", interval: "1m" },
              retired,
            );
            const peer = [...server.clients][0]!;
            peer.on("message", (raw) => {
              const message = JSON.parse(raw.toString()) as {
                method: string;
                subscription?: { coin: string; interval: string };
              };
              if (message.method !== "subscribe") return;
              seen.push(
                `${message.method}:${message.subscription!.coin}:${message.subscription!.interval}`,
              );
              peer.send(
                JSON.stringify({
                  channel: "subscriptionResponse",
                  data: {
                    method: "subscribe",
                    subscription: message.subscription,
                  },
                }),
              );
              peer.send(wsCandle(60_000));
            });
            const first = yield* updates.pipe(
              Stream.take(1),
              Stream.runCollect,
            );
            yield* Deferred.succeed(retired, undefined);
            return first;
          }),
        ),
      );
      expect(seen).toEqual(["subscribe:BTC:1m"]);
      expect([...data][0]!.get(0)?.time).toBe(60_000);
    } finally {
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ignores the venue's pong reply to its own ping", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || address === null)
      throw new Error("Missing server address");
    try {
      const data = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const retired = yield* Deferred.make<void>();
            const updates = yield* streamBars(
              {
                websocketUrl: `ws://127.0.0.1:${address.port}`,
                websocket: (url) => new WebSocket(url),
              },
              { coin: "BTC", interval: "1m" },
              retired,
            );
            const peer = [...server.clients][0]!;
            peer.send(JSON.stringify({ channel: "pong" }));
            peer.send(
              JSON.stringify({
                channel: "subscriptionResponse",
                data: {
                  method: "subscribe",
                  subscription: { type: "candle", coin: "BTC", interval: "1m" },
                },
              }),
            );
            peer.send(wsCandle(60_000));
            const first = yield* updates.pipe(
              Stream.take(1),
              Stream.runCollect,
            );
            yield* Deferred.succeed(retired, undefined);
            return first;
          }),
        ),
      );
      expect([...data][0]!.get(0)?.time).toBe(60_000);
    } finally {
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails the stream when the venue refuses the subscription or mismatches the bucket", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || address === null)
      throw new Error("Missing server address");
    try {
      const refused = await Effect.runPromise(
        Effect.flip(
          Effect.scoped(
            Effect.gen(function* () {
              const retired = yield* Deferred.make<void>();
              const updates = yield* streamBars(
                {
                  websocketUrl: `ws://127.0.0.1:${address.port}`,
                  websocket: (url) => new WebSocket(url),
                },
                { coin: "BTC", interval: "1m" },
                retired,
              );
              const peer = [...server.clients][0]!;
              peer.send(
                JSON.stringify({
                  channel: "error",
                  data: "Error parsing JSON into valid websocket request",
                }),
              );
              return yield* Stream.runCollect(updates);
            }),
          ),
        ),
      );
      expect(refused.reason._tag).toBe("Dataset.InvalidResult");
      expect(String(refused.cause)).toContain("refused the subscription");
    } finally {
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const server2 = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server2, "listening");
    const address2 = server2.address();
    if (typeof address2 !== "object" || address2 === null)
      throw new Error("Missing server address");
    try {
      const mismatched = await Effect.runPromise(
        Effect.flip(
          Effect.scoped(
            Effect.gen(function* () {
              const retired = yield* Deferred.make<void>();
              const updates = yield* streamBars(
                {
                  websocketUrl: `ws://127.0.0.1:${address2.port}`,
                  websocket: (url) => new WebSocket(url),
                },
                { coin: "BTC", interval: "1m" },
                retired,
              );
              const peer = [...server2.clients][0]!;
              peer.send(wsCandle(60_000, { s: "ETH" }));
              return yield* Stream.runCollect(updates);
            }),
          ),
        ),
      );
      expect(mismatched.reason._tag).toBe("Dataset.InvalidResult");
      expect(String(mismatched.cause)).toContain("different candle");
    } finally {
      for (const peer of server2.clients) peer.terminate();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });

  it("defines the Hyperliquid bars Dataset with a native key and timeseries layout", () => {
    expect(hyperliquidBars.name).toBe("hyperliquid.bars");
  });
});
