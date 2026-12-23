// Purpose: Enforce tier quotas on the candle proxy and alerts, with the 429 upgrade shape and metering.
//
// Every gated request asks this gate first: it resolves the account's plan (or
// custom tier), takes the minute/day counter and refuses over-quota with the
// upgrade shape (E17-05). Every allowed candle request records exactly one
// metering event.
import { Context, Effect, Layer } from "effect";
import { Service as PlanMatrix } from "./plans";
import { Service as UsageLedger } from "./ledger";
import type { Plan } from "./schema";
import type { UpgradeShape, QuotaKind } from "./plans";

/** The refusal shape for a 429, matching the API's error body. */
export interface OverQuota {
  readonly _tag: "KeltarTierGate.OverQuota";
  readonly status: 429;
  readonly limit: number;
  readonly used: number;
  readonly window: "minute" | "day" | "account";
  readonly retryAfterSeconds: number;
  readonly upgrade: UpgradeShape;
  readonly message: string;
}

/** What a candle request carries once admitted. */
export interface Admitted {
  readonly accountId: string;
  readonly plan: Plan;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
}

/** The tier gate service. */
export interface Interface {
  /** Admits one candle request or fails with {@link OverQuota} (no metering event on refusal). */
  readonly admitCandle: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly now: number;
  }) => Effect.Effect<Admitted, OverQuota>;
  /** Admits one alert delivery or fails with {@link OverQuota}. */
  readonly admitAlert: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly now: number;
  }) => Effect.Effect<Admitted, OverQuota>;
  /** Checks whether an account may hold another alert rule under its plan. */
  readonly admitAlertRule: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly rules: number;
  }) => Effect.Effect<void, OverQuota>;
  /** Decides a quota kind against a usage level for the account without taking a token. */
  readonly peek: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly kind: QuotaKind;
    readonly used: number;
  }) => Effect.Effect<boolean>;
  /** Records one proxied candle request's metering event, exactly one per request. */
  readonly meterCandle: (input: {
    readonly accountId: string;
    readonly requestId: string;
    readonly now: number;
  }) => Effect.Effect<boolean>;
}

/** The tier gate capability. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/TierGate",
) {}

/** The 429 window for one quota kind. */
function windowFor(kind: QuotaKind): "minute" | "day" | "account" {
  if (kind === "candleRequestsPerMinute") return "minute";
  if (kind === "alertsPerDay") return "day";
  return "account";
}

/** The minute start for a timestamp. */
export const minuteStart = (now: number) => Math.floor(now / 60_000) * 60_000;
/** The UTC day start for a timestamp. */
export const dayStart = (now: number) =>
  Math.floor(now / 86_400_000) * 86_400_000;

/** Builds the tier gate over the plan matrix and the metering ledger. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const plans = yield* PlanMatrix;
    const ledger = yield* UsageLedger;
    const refuse = (
      accountId: string,
      plan: Plan,
      kind: QuotaKind,
      used: number,
      limit: number,
      now: number,
    ): Effect.Effect<never, OverQuota> =>
      Effect.gen(function* () {
        const retryAfterSeconds =
          windowFor(kind) === "minute"
            ? 60 - Math.floor((now % 60_000) / 1000)
            : 3600;
        return yield* Effect.fail<OverQuota>({
          _tag: "KeltarTierGate.OverQuota",
          status: 429,
          limit,
          used,
          window: windowFor(kind),
          retryAfterSeconds,
          upgrade: plans.upgradeFrom(plan),
          message: `Quota reached for the ${plan} plan (${kind}). Upgrade to raise the limit.`,
        });
      });
    const admit = (
      accountId: string,
      plan: Plan,
      kind: QuotaKind,
      used: number,
      now: number,
    ) =>
      Effect.gen(function* () {
        const quota = yield* plans.quotaFor(accountId, plan);
        const limit = quota[kind];
        if (used >= limit)
          return yield* refuse(accountId, plan, kind, used, limit, now);
        return {
          accountId,
          plan,
          limit,
          used,
          remaining: limit - used,
        };
      });
    const admitCandle = (input: {
      readonly accountId: string;
      readonly plan: Plan;
      readonly now: number;
    }) =>
      Effect.gen(function* () {
        const windowStart = minuteStart(input.now);
        const used = yield* ledger.counter(
          input.accountId,
          "candle_request",
          windowStart,
        );
        const admitted = yield* admit(
          input.accountId,
          input.plan,
          "candleRequestsPerMinute",
          used,
          input.now,
        );
        yield* ledger.bumpCounter(
          input.accountId,
          "candle_request",
          windowStart,
          1,
        );
        return admitted;
      });
    const admitAlert = (input: {
      readonly accountId: string;
      readonly plan: Plan;
      readonly now: number;
    }) =>
      Effect.gen(function* () {
        const windowStart = dayStart(input.now);
        const used = yield* ledger.counter(
          input.accountId,
          "alert_delivery",
          windowStart,
        );
        const admitted = yield* admit(
          input.accountId,
          input.plan,
          "alertsPerDay",
          used,
          input.now,
        );
        yield* ledger.bumpCounter(
          input.accountId,
          "alert_delivery",
          windowStart,
          1,
        );
        return admitted;
      });
    const admitAlertRule = (input: {
      readonly accountId: string;
      readonly plan: Plan;
      readonly rules: number;
    }) =>
      Effect.gen(function* () {
        yield* admit(
          input.accountId,
          input.plan,
          "alertRules",
          input.rules,
          Date.now(),
        );
      });
    const peek = (input: {
      readonly accountId: string;
      readonly plan: Plan;
      readonly kind: QuotaKind;
      readonly used: number;
    }) =>
      Effect.map(
        plans.quotaFor(input.accountId, input.plan),
        (quota) => input.used < quota[input.kind],
      );
    const meterCandle = (input: {
      readonly accountId: string;
      readonly requestId: string;
      readonly now: number;
    }) =>
      ledger.record({
        id: `candle:${input.requestId}`,
        accountId: input.accountId,
        kind: "candle_request",
        occurredAt: input.now,
      });
    return Service.of({
      admitCandle,
      admitAlert,
      admitAlertRule,
      peek,
      meterCandle,
    });
  }),
);
