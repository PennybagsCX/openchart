// Purpose: Apply processor subscription webhooks idempotently and build checkout/portal handoff shapes.
//
// Billing is hosted: the terminal never renders card details; it posts a plan
// selection and the server answers with the processor's hosted checkout URL, and
// the account page links to the hosted portal (E9-03, E8-06). Webhooks are
// idempotent by processor event id and update our subscription mirror.

import { Context, Effect, Layer } from "effect";
import { eq } from "drizzle-orm";
import { Database } from "@openchart/server/db";
import {
  PLANS,
  subscriptionTable,
  webhookEventTable,
  type Plan,
  type SubscriptionState,
} from "./schema";
import { Service as AuthService } from "./auth";
import { PLAN_DEFINITIONS } from "./plans";

/** One processor price we map (Terminal $29 / Trader $79 / Agent $199 per month). */
export interface Price {
  readonly plan: Plan;
  readonly interval: "month" | "year";
  readonly priceCents: number;
}

/** The prices the hosted processor is configured with; the webhook's price id maps here. */
export const PRICE_TABLE: ReadonlyArray<Price> = PLANS.map((plan) => ({
  plan,
  interval: "month" as const,
  priceCents: PLAN_DEFINITIONS[plan].priceCents,
}));

/** The checkout handoff the terminal uses: a full-page redirect to the hosted processor. */
export interface CheckoutHandoff {
  /** Hosted checkout URL; the browser navigates here. */
  readonly url: string;
  readonly plan: Plan;
  readonly interval: "month" | "year";
}

/** The portal handoff: a full-page redirect to the processor's hosted portal. */
export interface PortalHandoff {
  readonly url: string;
}

/** The subscription state a processor webhook carries (the fields we mirror). */
export interface WebhookEvent {
  /** Processor event id: the idempotency key for the webhook. */
  readonly id: string;
  readonly type: string;
  readonly data: {
    readonly accountId?: string;
    readonly customerId?: string;
    readonly subscriptionId?: string;
    readonly plan?: Plan;
    readonly status?: SubscriptionState;
    readonly currentPeriodEnd?: number | null;
  };
}

/** The billing service. */
export interface Interface {
  /** Builds the hosted checkout handoff for a plan choice (two steps: choose, redirect). */
  readonly createCheckout: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly interval: "month" | "year";
  }) => Effect.Effect<CheckoutHandoff | { readonly error: "invalid-plan" }>;
  /** Builds the hosted portal handoff for the account. */
  readonly createPortal: (input: {
    readonly accountId: string;
    readonly plan?: Plan;
  }) => Effect.Effect<PortalHandoff | { readonly error: "no-customer" }>;
  /** Applies one webhook exactly once by event id; a replay returns false. */
  readonly applyWebhook: (event: WebhookEvent) => Effect.Effect<boolean>;
  /** Reads the account's subscription mirror, or null. */
  readonly subscription: (accountId: string) => Effect.Effect<{
    readonly plan: Plan;
    readonly status: SubscriptionState;
    readonly currentPeriodEnd: number | null;
    readonly processorSubscriptionId: string | null;
  } | null>;
}

/** The hosted billing URL configuration. */
export interface Configuration {
  /** Base URL of the hosted billing page (e.g. the provider portal). */
  readonly hostedBaseUrl: string;
}

/** The billing capability. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/Billing",
) {}

/** Maps a processor status string to our mirror states. */
export function mapStatus(status: string | undefined): SubscriptionState {
  if (status === undefined) return "none";
  switch (status) {
    case "trialing":
      return "trialing";
    case "active":
      return "active";
    case "past_due":
      return "past_due";
    case "unpaid":
      return "unpaid";
    case "canceled":
      return "canceled";
    case "incomplete":
      return "incomplete";
    default:
      return "none";
  }
}

/** Builds the billing layer over the application database. */
export const layer = (configuration: Configuration) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const { db } = yield* Database.Service;
      const auth = yield* AuthService;
      const base = configuration.hostedBaseUrl.replace(/\/+$/, "");
      const createCheckout: Interface["createCheckout"] = (input) => {
        if (!PLANS.includes(input.plan))
          return Effect.succeed({ error: "invalid-plan" as const });
        return Effect.succeed<CheckoutHandoff>({
          url: `${base}/checkout?plan=${encodeURIComponent(input.plan)}&interval=${encodeURIComponent(input.interval)}&account=${encodeURIComponent(input.accountId)}`,
          plan: input.plan,
          interval: input.interval,
        });
      };
      const createPortal: Interface["createPortal"] = (input) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select({ customer: subscriptionTable.processorCustomerId })
              .from(subscriptionTable)
              .where(eq(subscriptionTable.accountId, input.accountId))
              .limit(1),
          );
          const customer = rows[0]?.customer;
          if (!customer) return { error: "no-customer" as const };
          return {
            url: `${base}/portal?customer=${encodeURIComponent(customer)}`,
          };
        });
      const applyWebhook: Interface["applyWebhook"] = (event) =>
        Effect.gen(function* () {
          if (event.id.length === 0) return false;
          const seen = yield* Effect.orDie(
            db
              .select({ id: webhookEventTable.id })
              .from(webhookEventTable)
              .where(eq(webhookEventTable.id, event.id))
              .limit(1),
          );
          if (seen.length > 0) return false;
          yield* Effect.orDie(
            db.insert(webhookEventTable).values({
              id: event.id,
              type: event.type,
              receivedAt: Date.now(),
            }),
          );
          const plan = event.data.plan;
          const status =
            event.type === "customer.subscription.deleted"
              ? "canceled"
              : mapStatus(event.data.status);
          const customerId = event.data.customerId;
          if (!plan || !customerId) return true;
          const rows = yield* Effect.orDie(
            db
              .select({ accountId: subscriptionTable.accountId })
              .from(subscriptionTable)
              .where(eq(subscriptionTable.processorCustomerId, customerId))
              .limit(1),
          );
          const accountId = event.data.accountId ?? rows[0]?.accountId;
          if (!accountId) return true;
          const exists = yield* Effect.orDie(
            db
              .select({ accountId: subscriptionTable.accountId })
              .from(subscriptionTable)
              .where(eq(subscriptionTable.accountId, accountId))
              .limit(1),
          );
          if (exists[0]) {
            yield* Effect.orDie(
              db
                .update(subscriptionTable)
                .set({
                  plan,
                  status,
                  processorSubscriptionId: event.data.subscriptionId ?? null,
                  processorCustomerId: customerId,
                  currentPeriodEnd: event.data.currentPeriodEnd ?? null,
                  updatedAt: Date.now(),
                })
                .where(eq(subscriptionTable.accountId, accountId)),
            );
          } else {
            yield* Effect.orDie(
              db.insert(subscriptionTable).values({
                accountId,
                plan,
                status,
                processorSubscriptionId: event.data.subscriptionId ?? null,
                processorCustomerId: customerId,
                currentPeriodEnd: event.data.currentPeriodEnd ?? null,
                updatedAt: Date.now(),
              }),
            );
          }
          return true;
        });
      const subscription: Interface["subscription"] = (accountId) =>
        auth.subscription(accountId);
      return Service.of({
        createCheckout,
        createPortal,
        applyWebhook,
        subscription,
      });
    }),
  );
