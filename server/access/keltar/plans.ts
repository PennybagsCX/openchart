// Purpose: Own the KeltarHQ plan matrix: tiers, prices, quotas and overrides.
//
// Plans are the single source of truth for what a tier may do; the proxy, the
// alerts and the API-key screens all read from here. An admin-applied custom
// tier changes quotas without a deploy (E9-04).
import { Context, Effect, Layer, Ref } from "effect";

import { PLANS, type Plan } from "./schema";

/** One priced tier; the price is in US cents per month. */
export interface PlanDefinition {
  readonly id: Plan;
  readonly name: string;
  readonly priceCents: number;
  readonly quota: TierQuota;
}

/** Per-tier server-enforced quotas (the numbers behind "what you get now"). */
export interface TierQuota {
  /** Proxied candle requests per minute. */
  readonly candleRequestsPerMinute: number;
  /** Alert rules an account may keep enabled. */
  readonly alertRules: number;
  /** Alerts per day. */
  readonly alertsPerDay: number;
  /** Live watchlists an account may hold. */
  readonly watchlists: number;
}

/** Terminal $29 / Trader $79 / Agent $199 per month (brief §3; the roadmap row E9-03). */
export const PLAN_DEFINITIONS: Readonly<Record<Plan, PlanDefinition>> = {
  terminal: {
    id: "terminal",
    name: "Terminal",
    priceCents: 2900,
    quota: {
      candleRequestsPerMinute: 30,
      alertRules: 3,
      alertsPerDay: 10,
      watchlists: 1,
    },
  },
  trader: {
    id: "trader",
    name: "Trader",
    priceCents: 7900,
    quota: {
      candleRequestsPerMinute: 120,
      alertRules: 25,
      alertsPerDay: 100,
      watchlists: 10,
    },
  },
  agent: {
    id: "agent",
    name: "Agent",
    priceCents: 19900,
    quota: {
      candleRequestsPerMinute: 600,
      alertRules: 200,
      alertsPerDay: 1000,
      watchlists: 100,
    },
  },
};

/** The plan a signed-out or trial account gets: the lowest paid tier's quota. */
export const DEFAULT_PLAN: Plan = "terminal";

/** Ordered list for the plan selector (Terminal / Trader / Agent). */
export const PLAN_ORDER: ReadonlyArray<Plan> = PLANS;

/** The upgrade path shown when a quota is hit (the 429 body's upgrade shape). */
export interface UpgradeShape {
  readonly current: Plan;
  readonly next: Plan | null;
  readonly nextName: string | null;
  readonly nextPriceCents: number | null;
  readonly nextQuota: TierQuota | null;
}

/** A quota kind that can be exceeded. */
export type QuotaKind = keyof TierQuota;

/** What is left of one quota, or why a request was refused. */
export interface QuotaDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
}

/** Custom admin overrides keyed by account id; absent means the plan default. */
export interface CustomTier {
  readonly name: string;
  readonly quota: TierQuota;
}

/** The plan matrix service. */
export interface Interface {
  readonly list: () => ReadonlyArray<PlanDefinition>;
  readonly get: (plan: Plan) => PlanDefinition;
  /** Sets a custom quota for one account (admin-applied custom API-deal tier). */
  readonly setCustomTier: (
    accountId: string,
    tier: CustomTier,
  ) => Effect.Effect<void>;
  readonly clearCustomTier: (accountId: string) => Effect.Effect<void>;
  /** Effective quota: the account's custom tier wins over its plan. */
  readonly quotaFor: (
    accountId: string,
    plan: Plan,
  ) => Effect.Effect<TierQuota>;
  /** The next tier up from the given plan, for the 429 upgrade shape. */
  readonly upgradeFrom: (plan: Plan) => UpgradeShape;
  /** Whether a quota kind is allowed at the given usage level. */
  readonly decide: (
    accountId: string,
    plan: Plan,
    kind: QuotaKind,
    used: number,
  ) => Effect.Effect<QuotaDecision>;
}

/** Plan matrix capability; reads need no I/O. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/PlanMatrix",
) {}

/** Builds the plan matrix layer with no custom overrides. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const custom = yield* Ref.make(new Map<string, CustomTier>());
    const quotaFor = (accountId: string, plan: Plan) =>
      Effect.map(
        Ref.get(custom),
        (map) => map.get(accountId)?.quota ?? PLAN_DEFINITIONS[plan].quota,
      );
    const upgradeFrom = (plan: Plan): UpgradeShape => {
      const index = PLAN_ORDER.indexOf(plan);
      const next =
        index >= 0 && index < PLAN_ORDER.length - 1
          ? PLAN_ORDER[index + 1]!
          : null;
      const definition = next ? PLAN_DEFINITIONS[next] : null;
      return {
        current: plan,
        next,
        nextName: definition?.name ?? null,
        nextPriceCents: definition?.priceCents ?? null,
        nextQuota: definition?.quota ?? null,
      };
    };
    return Service.of({
      list: () => PLAN_ORDER.map((plan) => PLAN_DEFINITIONS[plan]),
      get: (plan) => PLAN_DEFINITIONS[plan],
      setCustomTier: (accountId, tier) =>
        Ref.update(custom, (map) => new Map(map).set(accountId, tier)),
      clearCustomTier: (accountId) =>
        Ref.update(custom, (map) => {
          const next = new Map(map);
          next.delete(accountId);
          return next;
        }),
      quotaFor,
      upgradeFrom,
      decide: (accountId, plan, kind, used) =>
        Effect.map(quotaFor(accountId, plan), (quota) => {
          const limit = quota[kind];
          const remaining = Math.max(0, limit - used);
          return { allowed: used < limit, limit, used, remaining };
        }),
    });
  }),
);
