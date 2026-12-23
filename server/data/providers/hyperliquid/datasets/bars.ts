// Purpose: Fetch Hyperliquid candle snapshots by window and adapt its public candle socket.

import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Queue,
  Schedule,
  Schema,
  Stream,
  type Scope,
} from "effect";
import WebSocket from "ws";
import { cacheHistory } from "@openchart/server/feed/bar/history-cache";
import { Monitoring } from "@openchart/server/monitoring";
import {
  DatasetFailure,
  DatasetReasons,
  type RowOf,
  type SelectQuery,
  type SelectResult,
  type StreamQuery,
} from "@openchart/server/data/dataset";
import {
  hyperliquidBars,
  type HyperliquidInterval,
} from "@openchart/server/data/providers/hyperliquid/datasets/definitions";
import { hyperliquidError } from "@openchart/server/data/providers/hyperliquid/errors";
import {
  request,
  type HyperliquidOptions,
} from "@openchart/server/data/providers/hyperliquid/client";

const Decimal = Schema.NonEmptyString.pipe(
  Schema.decodeTo(Schema.FiniteFromString),
);
const Candle = Schema.Struct({
  t: Schema.Finite.check(Schema.isInt()),
  T: Schema.Finite.check(Schema.isInt()),
  s: Schema.String,
  i: Schema.String,
  o: Decimal,
  c: Decimal,
  h: Decimal,
  l: Decimal,
  v: Decimal.check(Schema.isGreaterThanOrEqualTo(0)),
  n: Schema.Finite.check(Schema.isInt()).check(
    Schema.isGreaterThanOrEqualTo(0),
  ),
});
const Snapshot = Schema.Array(Candle);
const WsCandle = Schema.Struct({
  channel: Schema.Literal("candle"),
  data: Candle,
});
const WsError = Schema.Struct({
  channel: Schema.Literal("error"),
  data: Schema.String,
});
const WsPong = Schema.Struct({
  channel: Schema.Literal("pong"),
});
const WsSubscribed = Schema.Struct({
  channel: Schema.Literal("subscriptionResponse"),
  data: Schema.Struct({
    method: Schema.Literal("subscribe"),
    subscription: Schema.Struct({
      type: Schema.Literal("candle"),
      coin: Schema.String,
      interval: Schema.String,
    }),
  }),
});
const WsMessage = Schema.fromJsonString(
  Schema.Union([WsCandle, WsError, WsSubscribed, WsPong]),
);
type Bar = RowOf<typeof hyperliquidBars>;

const intervalMs: Record<HyperliquidInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
  "1w": 7 * 86_400_000,
  "1M": 31 * 86_400_000,
};

/** Bucket length of one native interval; every literal key is listed above. */
function bucketMs(interval: HyperliquidInterval): number {
  return intervalMs[interval]!;
}

function frame(rows: readonly Bar[]): SelectResult<typeof hyperliquidBars> {
  return hyperliquidBars.frame.create({ labels: {}, rows });
}

const decodeSnapshot = (body: unknown) =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(Snapshot)(body),
    catch: hyperliquidError,
  });

const bar = (row: typeof Candle.Type, asOf: number): Bar => ({
  time: row.t,
  open: row.o,
  high: row.h,
  low: row.l,
  close: row.c,
  volume: row.v,
  trades: row.n,
  final: row.T < asOf,
  asOf,
});

/** Share historical spans within one ready Dataset; recent buckets stay fresh.
 * `read` is the native select, such as {@link selectBars} through the activation's host.
 * Create inside the Provider activation and install behind makeDataset admission.
 * @example const { select } = yield* cachedSelectBars((query) => selectBars(options, query));
 */
export const cachedSelectBars = Effect.fn("Hyperliquid.cachedSelectBars")(
  function* (
    read: (
      query: SelectQuery<typeof hyperliquidBars>,
    ) => Effect.Effect<SelectResult<typeof hyperliquidBars>, DatasetFailure>,
  ) {
    return yield* cacheHistory(read, {
      isFinal: (row) => row.final === true,
      window: (query, now) => {
        // Keep the current and preceding bucket fresh; the venue can revise
        // the open bucket and the last closed one after the candle closes.
        const duration = bucketMs(query.interval);
        return { from: 0, to: now - 2 * duration };
      },
    });
  },
);

/** Read actual candle buckets up to count or the exhausted window, preserving
 * ascending time. Hyperliquid accepts `startTime` and `endTime` inclusive and
 * returns at most 5,000 candles for one request, so a wider window paginates by
 * moving the cursor past the last returned bucket. A candle is final once its
 * close time `T` is earlier than the observation time.
 * @example const data = yield* selectBars({}, {coin: 'BTC', interval: '1m', time: {}, count: 500});
 */
export const selectBars = Effect.fn("Hyperliquid.selectBars")(function* (
  options: HyperliquidOptions,
  query: SelectQuery<typeof hyperliquidBars>,
) {
  if (query.time.from === undefined && query.count === undefined) {
    return yield* Effect.fail(
      new DatasetFailure(
        new DatasetReasons.InvalidQuery({
          detail: "Hyperliquid bars require a start or count.",
        }),
      ),
    );
  }
  const forward = query.time.from !== undefined;
  const end = query.time.to ?? (yield* Clock.currentTimeMillis);
  const step = bucketMs(query.interval);
  const rows: Bar[] = [];
  // Hyperliquid returns at most this many candles per call, from the start of
  // the requested window, so forward windows advance past the last returned
  // bucket and backward windows move the window's start earlier.
  const cap = 5000;
  if (forward) {
    let cursor = query.time.from!;
    while (
      cursor < end &&
      (query.count === undefined || rows.length < query.count)
    ) {
      const body = yield* request(options, {
        type: "candleSnapshot",
        req: {
          coin: query.coin,
          interval: query.interval,
          startTime: cursor,
          endTime: end - 1,
        },
      });
      const page = yield* decodeSnapshot(body);
      if (page.length === 0) break;
      const asOf = yield* Clock.currentTimeMillis;
      for (let i = 0; i < page.length; i++) {
        const row = page[i]!;
        if (row.t >= end || (i > 0 && row.t <= page[i - 1]!.t)) {
          return yield* Effect.fail(
            new DatasetFailure(new DatasetReasons.InvalidResult(), {
              cause: "Hyperliquid returned unordered or out-of-range candles.",
            }),
          );
        }
        // The venue includes the bucket containing startTime; its open is
        // before the requested window, so it is not part of this select.
        if (row.t < cursor) continue;
        rows.push(bar(row, asOf));
        if (query.count !== undefined && rows.length >= query.count) break;
      }
      const last = page[page.length - 1]!.t;
      const next = last + step;
      if (next <= cursor) break;
      cursor = next;
      if (cursor >= end) break;
      // A page shorter than the venue cap proves the window is exhausted, but
      // only when the page's last bucket ends before the window's end.
      if (page.length < cap && last + step < end && query.count === undefined)
        break;
    }
    return frame(rows);
  }
  let cursor = end;
  const wanted = query.count!;
  const seen: Bar[] = [];
  while (seen.length < wanted) {
    const from = Math.max(0, cursor - cap * step);
    const body = yield* request(options, {
      type: "candleSnapshot",
      req: {
        coin: query.coin,
        interval: query.interval,
        startTime: from,
        endTime: cursor - 1,
      },
    });
    const page = yield* decodeSnapshot(body);
    if (page.length === 0) break;
    const asOf = yield* Clock.currentTimeMillis;
    for (let i = 0; i < page.length; i++) {
      const row = page[i]!;
      if (row.t >= cursor || (i > 0 && row.t <= page[i - 1]!.t)) {
        return yield* Effect.fail(
          new DatasetFailure(new DatasetReasons.InvalidResult(), {
            cause: "Hyperliquid returned unordered or out-of-range candles.",
          }),
        );
      }
    }
    const inside = page.filter((row) => row.t >= from);
    for (let i = inside.length - 1; i >= 0 && seen.length < wanted; i--)
      seen.push(bar(inside[i]!, asOf));
    const first = page[0]!.t;
    if (first <= 0 || page.length < cap) break;
    cursor = first;
  }
  rows.push(...seen.reverse());
  return frame(rows);
});

const disconnected = (cause: string) =>
  new DatasetFailure(
    new DatasetReasons.StreamInterrupted({ kind: "disconnected" }),
    { cause },
  );

/** The venue closes sockets that receive an unknown coin; silence proves dead only
 * when a ping goes unanswered, so a 30 second watchdog sends its own ping. */
const silenceLimit = 30_000;
/** The venue echoes `{"method":"ping"}` as a pong channel; frames are counted
 * against this window to judge liveness. */
const pingEvery = 15_000;

/** Acquire an already connected candle subscription; messages buffer before consumption.
 * Closing the scope terminates the socket. Overflow, upstream close and unanswered
 * pings are errors, so the consumer reconnects. Retirement stops the producer and
 * drains accepted messages before normal completion. Reports a Monitoring check:
 * starting until the venue accepts the subscription, healthy while candle frames
 * arrive, degraded while recent candles arrive late. A `channel: "error"` reply
 * (for example an unsupported interval) is InvalidResult. Unknown coins close
 * the socket without a reply, so that close is a disconnection.
 * @example const updates = yield* streamBars({}, {coin: 'BTC', interval: '1m'}, retired);
 */
export const streamBars = Effect.fn("Hyperliquid.streamBars")(function* (
  options: HyperliquidOptions,
  query: StreamQuery<typeof hyperliquidBars>,
  retired: Deferred.Deferred<void>,
): Effect.fn.Return<
  Stream.Stream<SelectResult<typeof hyperliquidBars>, DatasetFailure>,
  DatasetFailure,
  Scope.Scope
> {
  const checker = yield* Monitoring.check(
    `Hyperliquid ${query.coin} ${query.interval}`,
  );
  const clock = yield* Clock.Clock;
  const queue = yield* Queue.make<
    SelectResult<typeof hyperliquidBars>,
    DatasetFailure | Cause.Done
  >({ capacity: options.bufferCapacity ?? 256 });
  const url = options.websocketUrl ?? "wss://api.hyperliquid.xyz/ws";
  const socket = yield* Effect.acquireRelease(
    Effect.try({
      try: () => options.websocket?.(url) ?? new WebSocket(url),
      catch: hyperliquidError,
    }),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  yield* Effect.addFinalizer(() => Queue.shutdown(queue));
  let failure: DatasetFailure | undefined;
  let ending = false;
  let lastFrameAt = clock.currentTimeMillisUnsafe();
  // Opening proves nothing; health starts unknown until the subscription is accepted.
  let accepted = false;
  let lastCandleAt = 0;
  let lateBy = 0;
  // The first failure is the cause; the socket closing after it adds nothing.
  const fail = (error: DatasetFailure) => {
    if (ending || failure) return;
    failure = error;
    Queue.failCauseUnsafe(queue, Cause.fail(error));
    socket.terminate();
  };
  const touch = () => {
    lastFrameAt = clock.currentTimeMillisUnsafe();
  };
  const step = bucketMs(query.interval);
  const open = (candle: typeof Candle.Type, asOf: number) => {
    // The venue sends an update every second or two while the bucket is open;
    // `final` is true once the bucket close time has passed the observation.
    const value = frame([
      {
        time: candle.t,
        open: candle.o,
        high: candle.h,
        low: candle.l,
        close: candle.c,
        volume: candle.v,
        trades: candle.n,
        final: candle.T < asOf,
        asOf,
      },
    ]);
    if (!Queue.offerUnsafe(queue, value)) {
      fail(
        new DatasetFailure(
          new DatasetReasons.StreamInterrupted({ kind: "overflow" }),
        ),
      );
    }
  };
  socket.on("message", (raw) => {
    if (ending) return;
    touch();
    try {
      const message = Schema.decodeUnknownSync(WsMessage)(raw.toString());
      if (message.channel === "error") {
        fail(
          new DatasetFailure(new DatasetReasons.InvalidResult(), {
            cause: `Hyperliquid refused the subscription: ${message.data.slice(0, 200)}`,
          }),
        );
        return;
      }
      if (message.channel === "subscriptionResponse") {
        const sub = message.data.subscription;
        if (sub.coin !== query.coin || sub.interval !== query.interval) {
          fail(
            new DatasetFailure(new DatasetReasons.InvalidResult(), {
              cause: "Hyperliquid accepted a different candle subscription.",
            }),
          );
          return;
        }
        accepted = true;
        return;
      }
      if (message.channel === "pong") return;
      const candle = message.data;
      if (
        candle.s !== query.coin ||
        candle.i !== query.interval ||
        candle.T - candle.t !== step - 1
      ) {
        fail(
          new DatasetFailure(new DatasetReasons.InvalidResult(), {
            cause: "Hyperliquid sent a different candle subscription.",
          }),
        );
        return;
      }
      const asOf = clock.currentTimeMillisUnsafe();
      lastCandleAt = asOf;
      lateBy = asOf - candle.T;
      open(candle, asOf);
    } catch (cause) {
      fail(new DatasetFailure(new DatasetReasons.InvalidResult(), { cause }));
    }
  });
  socket.on("error", (cause) => fail(hyperliquidError(cause)));
  socket.on("close", () =>
    fail(disconnected("Hyperliquid closed the stream.")),
  );
  yield* Effect.callback<void, DatasetFailure>((resume) => {
    const opened = () => {
      socket.send(
        JSON.stringify({
          method: "subscribe",
          subscription: {
            type: "candle",
            coin: query.coin,
            interval: query.interval,
          },
        }),
      );
      resume(Effect.void);
    };
    const error = (cause: unknown) =>
      resume(Effect.fail(failure ?? hyperliquidError(cause)));
    const close = () =>
      resume(
        Effect.fail(
          failure ?? disconnected("Hyperliquid closed before subscribing."),
        ),
      );
    socket.once("open", opened);
    socket.once("error", error);
    socket.once("close", close);
    if (failure) resume(Effect.fail(failure));
    else if (socket.readyState === WebSocket.OPEN) opened();
    return Effect.sync(() => {
      socket.off("open", opened);
      socket.off("error", error);
      socket.off("close", close);
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        Effect.fail(
          new DatasetFailure(new DatasetReasons.Unavailable(), {
            cause: "Hyperliquid subscription timed out.",
          }),
        ),
    }),
  );
  lastFrameAt = clock.currentTimeMillisUnsafe();
  // Renewed every 5 seconds; a stalled watchdog lets the report lapse to unknown.
  yield* Effect.gen(function* () {
    if (ending || failure) return;
    const now = yield* Clock.currentTimeMillis;
    if (now - lastFrameAt > silenceLimit) {
      fail(
        new DatasetFailure(new DatasetReasons.Unavailable(), {
          cause: "Hyperliquid stopped sending frames.",
        }),
      );
      return;
    }
    if (!accepted) return;
    yield* checker.report(
      lateBy > step && now - lastCandleAt < 60_000
        ? {
            state: "degraded",
            // Stable text: a changing number would republish on every renewal.
            reason: {
              code: "late",
              message: "Hyperliquid candles are arriving late.",
            },
          }
        : { state: "healthy" },
      { validFor: "15 seconds" },
    );
  }).pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.forkScoped);
  // The venue has no idle pings; a client ping keeps the socket alive and
  // makes silence measurable.
  yield* Effect.gen(function* () {
    if (ending || failure) return;
    socket.send(JSON.stringify({ method: "ping" }));
    const now = yield* Clock.currentTimeMillis;
    if (now - lastFrameAt > silenceLimit) {
      fail(
        new DatasetFailure(new DatasetReasons.Unavailable(), {
          cause: "Hyperliquid stopped answering pings.",
        }),
      );
    }
  }).pipe(Effect.repeat(Schedule.spaced(pingEvery)), Effect.forkScoped);
  yield* Deferred.await(retired).pipe(
    Effect.andThen(
      Effect.sync(() => {
        // Stop callback admission before ending the queue; accepted updates remain readable.
        ending = true;
        Queue.endUnsafe(queue);
        socket.terminate();
      }),
    ),
    Effect.forkScoped,
  );
  return Stream.fromQueue(queue);
});
