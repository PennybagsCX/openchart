// Purpose: Compose the KeltarHQ access layer: auth, tenant state, billing, plan matrix, ledger and tier gate.
//
// The platform layer around the vendored OpenChart library: it lives in
// server/access/keltar and is provided into the runtime so the web host and
// tests can call it. Billing base URL is the hosted provider portal.

import { Layer } from "effect";
import {
  Service as AuthService,
  layer as authLayer,
  type RateLimits,
} from "./auth";
import { Service as BillingService, layer as billingLayer } from "./billing";
import { Service as LedgerService, layer as ledgerLayer } from "./ledger";
import { Service as PlanMatrixService, layer as planLayer } from "./plans";
import { Service as StateService, layer as stateLayer } from "./state";
import {
  Service as TierGateService,
  layer as tierGateLayer,
} from "./tier-gate";

/** Host-supplied KeltarHQ settings: the hosted billing portal base URL and auth rate limits. */
export interface Configuration {
  /** Base URL of the hosted billing/portal; defaults to the KeltarHQ site origin. */
  readonly billingBaseUrl?: string;
  readonly authRateLimits?: RateLimits;
}

/** Default hosted billing portal base URL. */
export const DEFAULT_BILLING_BASE_URL = "https://keltarhq.com/billing";

/**
 * Builds the KeltarHQ layer over the already-provided application database.
 * Every service requires Database.Service from the enclosing layer, exactly as
 * the auth and billing layers do.
 * @example const keltar = layer({billingBaseUrl: 'https://billing.example.com'});
 */
export function layer(configuration: Configuration = {}) {
  const auth = authLayer(configuration.authRateLimits);
  const state = stateLayer;
  const plans = planLayer;
  const ledger = ledgerLayer;
  const billing = billingLayer({
    hostedBaseUrl: configuration.billingBaseUrl ?? DEFAULT_BILLING_BASE_URL,
  }).pipe(Layer.provideMerge(auth));
  const tierGate = tierGateLayer.pipe(
    Layer.provideMerge(plans),
    Layer.provideMerge(ledger),
  );
  return Layer.mergeAll(auth, state, plans, ledger, billing, tierGate);
}

export type {
  AuthService,
  BillingService,
  LedgerService,
  PlanMatrixService,
  StateService,
  TierGateService,
};
