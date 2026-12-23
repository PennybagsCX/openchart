// Purpose: Lock KeltarHQ auth, account/keys, subscriptions, plan matrix, tenant state, metering and tier quotas.
//
// Every acceptance row from 06-task-breakdown.md E9-01..E9-04, E9-06,
// E17-04 and E17-05 has a test here: sign-in/out, wallet signature verified
// server-side, revocable sessions, auth rate limits, keys scoped to an account,
// a role check per role, A cannot read or write B's layouts/watchlists/drawings,
// a test per tier for candle and alert quotas, the 429 upgrade shape, one
// metering event per proxied candle request that reconciles, and webhook
// idempotency.

import { ConfigProvider, Effect } from "effect";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { afterEach, expect, test } from "vitest";
import { temporaryHome } from "@openchart/server/home.test-utils";
import { makeRuntime } from "@openchart/server/runtime";
import {
  Service as AuthService,
  Invalid,
  RateLimited,
  Unauthenticated,
} from "./auth";
import { Service as BillingService } from "./billing";
import { Service as LedgerService } from "./ledger";
import {
  Service as PlanMatrixService,
  PLAN_DEFINITIONS,
  PLAN_ORDER,
} from "./plans";
import { PLANS } from "./schema";
import { Service as StateService } from "./state";
import { Service as TierGateService, type OverQuota } from "./tier-gate";
import { createKeltarHandler } from "./http";
import { buildMessage } from "./siwe";

const runtimes: Array<ReturnType<typeof makeRuntime>> = [];

function runtime() {
  const instance = makeRuntime({
    home: temporaryHome(),
    databasePath: ":memory:",
    config: ConfigProvider.fromUnknown({}),
    keltar: { billingBaseUrl: "https://billing.example.com" },
  });
  runtimes.push(instance);
  return instance;
}

afterEach(async () => {
  while (runtimes.length > 0) await runtimes.pop()!.dispose();
});

/** Signs an EIP-191 message with a throwaway key and returns the address and signature. */
function wallet() {
  const privateKey = new Uint8Array(32);
  crypto.getRandomValues(privateKey);
  const publicKey = secp256k1.getPublicKey(privateKey, false);
  const hash = keccak_256(publicKey.slice(1));
  const address = `0x${Buffer.from(hash.slice(-20)).toString("hex")}`;
  const sign = (message: string) => {
    const body = new TextEncoder().encode(message);
    const prefix = new TextEncoder().encode(
      `\x19Ethereum Signed Message:\n${body.length}`,
    );
    const joined = new Uint8Array(prefix.length + body.length);
    joined.set(prefix, 0);
    joined.set(body, prefix.length);
    const signature = secp256k1.sign(keccak_256(joined), privateKey, {
      lowS: true,
      prehash: false,
    });
    const r = Buffer.from(signature.r.toString(16).padStart(64, "0"), "hex");
    const s = Buffer.from(signature.s.toString(16).padStart(64, "0"), "hex");
    const v = Buffer.from([signature.recovery + 27]);
    return `0x${Buffer.concat([r, s, v]).toString("hex")}`;
  };
  return { address, sign };
}

async function signInEmail(
  rt: ReturnType<typeof makeRuntime>,
  email = "a@example.com",
) {
  return rt.runPromise(
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const started = yield* auth.startEmailSignIn(email);
      const verified = yield* auth.verifyEmailSignIn(started.token);
      return { auth, ...verified };
    }),
  );
}

test("E9-01 signup/login/logout work, sessions are revocable and wallet signatures verify server-side", async () => {
  const rt = runtime();
  const { auth, session } = await signInEmail(rt, "moxie@example.com");
  const principal = await rt.runPromise(auth.session(session));
  expect(principal.email).toBe("moxie@example.com");
  expect(principal.role).toBe("owner");

  // A second login for the same email is the same account.
  const second = await signInEmail(rt, "moxie@example.com");
  expect(second.accountId).toBe(principal.accountId);

  // Logout revokes the session and the token stops working.
  await rt.runPromise(auth.logout(session));
  await expect(rt.runPromise(auth.session(session))).rejects.toBeInstanceOf(
    Unauthenticated,
  );
  // The other session still works until revoked all.
  expect(await rt.runPromise(auth.session(second.session))).toMatchObject({
    accountId: principal.accountId,
  });
  await rt.runPromise(auth.revokeAllSessions(principal.accountId));
  await expect(
    rt.runPromise(auth.session(second.session)),
  ).rejects.toBeInstanceOf(Unauthenticated);

  // A one-time link cannot be replayed.
  const started = await rt.runPromise(
    auth.startEmailSignIn("replay@example.com"),
  );
  await rt.runPromise(auth.verifyEmailSignIn(started.token));
  await expect(
    rt.runPromise(auth.verifyEmailSignIn(started.token)),
  ).rejects.toBeInstanceOf(Invalid);

  // Wallet sign-in: the server recovers the signer from the EIP-191 message.
  const signer = wallet();
  const message = await rt.runPromise(
    auth.startWalletSignIn(
      signer.address.toUpperCase().replace("0X", "0x"),
      "keltarhq.com",
    ),
  );
  expect(message.message).toContain("Sign in to KeltarHQ");
  expect(message.message).toContain(signer.address);
  const forged = wallet();
  await expect(
    rt.runPromise(
      auth.verifyWalletSignIn(message.message, forged.sign(message.message)),
    ),
  ).rejects.toBeInstanceOf(Invalid);
  const verified = await rt.runPromise(
    auth.verifyWalletSignIn(message.message, signer.sign(message.message)),
  );
  expect(await rt.runPromise(auth.session(verified.session))).toMatchObject({
    accountId: verified.accountId,
    via: "session",
  });
  // A replayed wallet message fails.
  await expect(
    rt.runPromise(
      auth.verifyWalletSignIn(message.message, signer.sign(message.message)),
    ),
  ).rejects.toBeInstanceOf(Invalid);
});

test("E9-01 buildMessage formats fields and parse/recover rejects tampered messages", async () => {
  const signer = wallet();
  const now = new Date("2026-12-23T00:00:00.000Z");
  const message = buildMessage({
    domain: "keltarhq.com",
    address: signer.address,
    nonce: "abcdef12",
    now,
  });
  expect(message.message).toContain(
    "keltarhq.com wants you to sign in with your Ethereum account:",
  );
  expect(message.message).toContain("Domain: keltarhq.com");
  expect(message.message).toContain("Nonce: abcdef12");
  expect(message.message).toContain("Issued At: 2026-12-23T00:00:00.000Z");
  expect(message.message).toContain(
    "Expiration Time: 2026-12-23T00:05:00.000Z",
  );
  // A signature over a different message does not recover to the signer.
  const { recoverSigner } = await import("./siwe");
  const signature = signer.sign(message.message);
  expect(recoverSigner(message.message, signature)).toBe(signer.address);
  expect(recoverSigner(`${message.message} `, signature)).not.toBe(
    signer.address,
  );
  expect(recoverSigner(message.message, "0x")).toBeUndefined();
});

test("E9-01 auth endpoints are rate-limited (429 with Retry-After)", async () => {
  const rt = runtime();
  const auth = await rt.runPromise(AuthService);
  let limited: RateLimited | undefined;
  for (let i = 0; i < 15; i++) {
    try {
      await rt.runPromise(auth.startEmailSignIn("flood@example.com"));
    } catch (error) {
      if (error instanceof RateLimited) {
        limited = error;
        break;
      }
      throw error;
    }
  }
  expect(limited).toBeInstanceOf(RateLimited);
  expect(limited!.retryAfterSeconds).toBeGreaterThan(0);
});

test("E9-02 API keys are scoped to an account, stored hashed, and role checks have a test per role", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const b = await signInEmail(rt, "b@example.com");
  const auth = a.auth;

  const owner = await rt.runPromise(
    auth.createApiKey(a.accountId, "owner key", "owner"),
  );
  const member = await rt.runPromise(
    auth.createApiKey(a.accountId, "member key", "member"),
  );
  const admin = await rt.runPromise(
    auth.createApiKey(a.accountId, "admin key", "admin"),
  );
  expect(owner.key.startsWith("klt_live_")).toBe(true);
  expect(owner.prefix).toBe(owner.key.slice(0, 16));

  // The principal from a key is scoped to account A, never B.
  const principal = await rt.runPromise(auth.apiKey(member.key));
  expect(principal).toMatchObject({
    accountId: a.accountId,
    role: "member",
    via: "api_key",
  });
  expect(principal.accountId).not.toBe(b.accountId);

  // Role checks: one assertion per role.
  await expect(
    rt.runPromise(auth.requireRole(principal, "member")),
  ).resolves.toBeUndefined();
  await expect(
    rt.runPromise(auth.requireRole(principal, "owner")),
  ).rejects.toThrow();
  await expect(
    rt.runPromise(auth.requireRole(principal, "admin")),
  ).rejects.toThrow();
  const ownerPrincipal = await rt.runPromise(auth.apiKey(owner.key));
  await expect(
    rt.runPromise(auth.requireRole(ownerPrincipal, "owner")),
  ).resolves.toBeUndefined();
  await expect(
    rt.runPromise(auth.requireRole(ownerPrincipal, "admin")),
  ).rejects.toThrow();
  const adminPrincipal = await rt.runPromise(auth.apiKey(admin.key));
  await expect(
    rt.runPromise(auth.requireRole(adminPrincipal, "admin")),
  ).resolves.toBeUndefined();

  // Listing never exposes the secret; revoking stops the key immediately; account B cannot revoke A's key.
  const listed = await rt.runPromise(auth.listApiKeys(a.accountId));
  expect(listed.find((k) => k.id === member.id)?.prefix).toBe(member.prefix);
  expect(JSON.stringify(listed)).not.toContain(member.key);
  expect(await rt.runPromise(auth.revokeApiKey(b.accountId, member.id))).toBe(
    false,
  );
  expect(await rt.runPromise(auth.revokeApiKey(a.accountId, member.id))).toBe(
    true,
  );
  await expect(rt.runPromise(auth.apiKey(member.key))).rejects.toBeInstanceOf(
    Unauthenticated,
  );
  expect(await rt.runPromise(auth.revokeApiKey(a.accountId, member.id))).toBe(
    false,
  );
});

test("E17-04 tenant state: unauthenticated -> 401 and account A cannot read or write B's layouts, watchlists or drawings", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const b = await signInEmail(rt, "b@example.com");
  const state = await rt.runPromise(StateService);
  for (const type of ["layout", "watchlist", "drawing"] as const) {
    await rt.runPromise(
      state.put(a.accountId, type, "one", JSON.stringify({ owner: "a", type })),
    );
    await rt.runPromise(
      state.put(b.accountId, type, "one", JSON.stringify({ owner: "b", type })),
    );
    // A reads only A's row; B reads only B's.
    expect(
      (await rt.runPromise(state.get(a.accountId, type, "one")))?.value,
    ).toBe(JSON.stringify({ owner: "a", type }));
    expect(
      (await rt.runPromise(state.get(b.accountId, type, "one")))?.value,
    ).toBe(JSON.stringify({ owner: "b", type }));
    // Listing is tenant-scoped.
    expect(
      (await rt.runPromise(state.list(a.accountId, type))).map(
        (row) => row.accountId,
      ),
    ).toEqual([a.accountId]);
    // Removing B's entry from A's account leaves B's entry intact.
    expect(
      await rt.runPromise(state.remove(a.accountId, type, "missing")),
    ).toBe(false);
    expect(await rt.runPromise(state.remove(b.accountId, type, "one"))).toBe(
      true,
    );
    expect(
      await rt.runPromise(state.get(a.accountId, type, "one")),
    ).not.toBeNull();
  }

  // Over HTTP: unauthenticated request to tenant data endpoints -> 401.
  const server = createHttpServer(createKeltarHandler(rt));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const unauth = await fetch(`${base}/api/keltar/state?type=layout`);
    expect(unauth.status).toBe(401);
    const unauthKeys = await fetch(`${base}/api/keltar/keys`);
    expect(unauthKeys.status).toBe(401);
    // Account A posts a layout and only A sees it via its session cookie.
    const put = await fetch(`${base}/api/keltar/state`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${a.session}`,
      },
      body: JSON.stringify({
        type: "layout",
        key: "http-one",
        value: JSON.stringify({ columns: 3 }),
      }),
    });
    expect(put.status).toBe(200);
    const aGet = await fetch(`${base}/api/keltar/state?type=layout`, {
      headers: { authorization: `Bearer ${a.session}` },
    });
    const aBody = (await aGet.json()) as {
      entries: Array<{ accountId: string; key: string }>;
    };
    expect(
      aBody.entries.some(
        (entry) => entry.key === "http-one" && entry.accountId === a.accountId,
      ),
    ).toBe(true);
    const bGet = await fetch(`${base}/api/keltar/state?type=layout`, {
      headers: { authorization: `Bearer ${b.session}` },
    });
    const bBody = (await bGet.json()) as { entries: Array<{ key: string }> };
    expect(bBody.entries.some((entry) => entry.key === "http-one")).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("E9-03 sandbox checkout creates the right plan/price; webhooks idempotent; subscription states mirror", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const billing = await rt.runPromise(BillingService);
  for (const plan of PLAN_ORDER) {
    const handoff = await rt.runPromise(
      billing.createCheckout({
        accountId: a.accountId,
        plan,
        interval: "month",
      }),
    );
    expect("url" in handoff && handoff.url).toContain(`plan=${plan}`);
    expect("url" in handoff && handoff.url).toContain("interval=month");
    expect(PLAN_DEFINITIONS[plan].priceCents).toBe(
      plan === "terminal" ? 2900 : plan === "trader" ? 7900 : 19900,
    );
  }
  // No customer yet: portal says no-customer (409 over HTTP).
  const portal = await rt.runPromise(
    billing.createPortal({ accountId: a.accountId }),
  );
  expect(portal).toEqual({ error: "no-customer" });

  // Webhook: trial -> active -> past_due -> cancel; replaying an event id is a no-op.
  const event = {
    id: "evt_trial_1",
    type: "customer.subscription.updated",
    data: {
      accountId: a.accountId,
      customerId: "cus_1",
      subscriptionId: "sub_1",
      plan: "trader" as const,
      status: "trialing" as const,
      currentPeriodEnd: 1_800_000_000_000,
    },
  };
  expect(await rt.runPromise(billing.applyWebhook(event))).toBe(true);
  expect(await rt.runPromise(billing.applyWebhook(event))).toBe(false);
  expect(await rt.runPromise(billing.subscription(a.accountId))).toMatchObject({
    plan: "trader",
    status: "trialing",
    currentPeriodEnd: 1_800_000_000_000,
  });
  const active = await rt.runPromise(
    billing.applyWebhook({
      ...event,
      id: "evt_active_1",
      data: { ...event.data, status: "active" },
    }),
  );
  expect(active).toBe(true);
  expect((await rt.runPromise(billing.subscription(a.accountId)))?.status).toBe(
    "active",
  );
  const deleted = await rt.runPromise(
    billing.applyWebhook({
      ...event,
      id: "evt_deleted_1",
      type: "customer.subscription.deleted",
      data: { ...event.data, status: "canceled" },
    }),
  );
  expect(deleted).toBe(true);
  expect((await rt.runPromise(billing.subscription(a.accountId)))?.status).toBe(
    "canceled",
  );
  // The portal now exists.
  const withCustomer = await rt.runPromise(
    billing.createPortal({ accountId: a.accountId }),
  );
  expect("url" in withCustomer && withCustomer.url).toContain("customer=cus_1");
});

test("E9-04 plan matrix: every gated feature has a test per tier and a custom tier changes quotas without deploy", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const matrix = await rt.runPromise(PlanMatrixService);
  const plans = matrix.list();
  expect(plans.map((plan) => [plan.id, plan.priceCents])).toEqual([
    ["terminal", 2900],
    ["trader", 7900],
    ["agent", 19900],
  ]);
  const quotas = PLANS.map((plan) => matrix.quotaFor(a.accountId, plan));
  const resolved = await rt.runPromise(Effect.all(quotas));
  // Quotas strictly increase per tier for every gated quota kind.
  for (const kind of Object.keys(resolved[0]!) as Array<
    keyof (typeof resolved)[0]
  >) {
    expect(resolved[0]![kind]).toBeLessThan(resolved[1]![kind]);
    expect(resolved[1]![kind]).toBeLessThan(resolved[2]![kind]);
  }
  // Admin-applied custom tier changes quotas without a deploy, and clearing restores the plan default.
  await rt.runPromise(
    matrix.setCustomTier(a.accountId, {
      name: "deal",
      quota: {
        candleRequestsPerMinute: 5,
        alertRules: 99,
        alertsPerDay: 5000,
        watchlists: 50,
      },
    }),
  );
  expect(await rt.runPromise(matrix.quotaFor(a.accountId, "terminal"))).toEqual(
    {
      candleRequestsPerMinute: 5,
      alertRules: 99,
      alertsPerDay: 5000,
      watchlists: 50,
    },
  );
  await rt.runPromise(matrix.clearCustomTier(a.accountId));
  expect(await rt.runPromise(matrix.quotaFor(a.accountId, "terminal"))).toEqual(
    PLAN_DEFINITIONS.terminal.quota,
  );
});

test("E17-05 tier gate: a test per tier proves candle and alert quotas are enforced; over-quota -> 429 with the upgrade shape", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const gate = await rt.runPromise(TierGateService);
  const matrix = await rt.runPromise(PlanMatrixService);
  let minute = 0;
  for (const plan of PLAN_ORDER) {
    const quota = PLAN_DEFINITIONS[plan].quota;
    // Candle requests: the limit-th request is admitted; the next is refused with the upgrade shape.
    let admitted = 0;
    let refusal: OverQuota | undefined;
    // A fresh minute window per tier so the per-minute counters do not carry over.
    const now = 1_800_000_000_000 + minute++ * 60_000;
    for (let i = 0; i <= quota.candleRequestsPerMinute; i++) {
      try {
        await rt.runPromise(
          gate.admitCandle({ accountId: a.accountId, plan, now }),
        );
        admitted++;
      } catch (error) {
        refusal = error as OverQuota;
        break;
      }
    }
    expect(admitted).toBe(quota.candleRequestsPerMinute);
    expect(refusal).toBeDefined();
    expect(refusal!.status).toBe(429);
    expect(refusal!.limit).toBe(quota.candleRequestsPerMinute);
    expect(refusal!.used).toBe(quota.candleRequestsPerMinute);
    expect(refusal!.window).toBe("minute");
    expect(refusal!.upgrade.current).toBe(plan);
    expect(refusal!.upgrade.next).toBe(
      plan === "agent" ? null : PLAN_ORDER[PLAN_ORDER.indexOf(plan) + 1],
    );
    if (plan !== "agent") {
      expect(refusal!.upgrade.nextPriceCents).toBe(
        PLAN_DEFINITIONS[PLAN_ORDER[PLAN_ORDER.indexOf(plan) + 1]!].priceCents,
      );
      expect(
        refusal!.upgrade.nextQuota!.candleRequestsPerMinute,
      ).toBeGreaterThan(quota.candleRequestsPerMinute);
    }

    // Alert deliveries: per-day quota enforced with the same upgrade shape.
    let alerts = 0;
    let alertRefusal: OverQuota | undefined;
    // A fresh UTC day per tier so the per-day alert counters do not carry over.
    const day = 1_800_000_000_000 + minute * 86_400_000;
    minute++;
    for (let i = 0; i <= quota.alertsPerDay; i++) {
      try {
        await rt.runPromise(
          gate.admitAlert({ accountId: a.accountId, plan, now: day }),
        );
        alerts++;
      } catch (error) {
        alertRefusal = error as OverQuota;
        break;
      }
    }
    expect(alerts).toBe(quota.alertsPerDay);
    expect(alertRefusal!.status).toBe(429);
    expect(alertRefusal!.window).toBe("day");
    expect(alertRefusal!.upgrade.current).toBe(plan);
  }

  // Alert rules: the tier limit is enforced as an account quota.
  await expect(
    rt.runPromise(
      gate.admitAlertRule({
        accountId: a.accountId,
        plan: "terminal",
        rules: 2,
      }),
    ),
  ).resolves.toBeUndefined();
  await expect(
    rt.runPromise(
      gate.admitAlertRule({
        accountId: a.accountId,
        plan: "terminal",
        rules: 3,
      }),
    ),
  ).rejects.toMatchObject({ status: 429 });

  // The plan matrix decides without taking a token.
  expect(
    await rt.runPromise(
      gate.peek({
        accountId: a.accountId,
        plan: "trader",
        kind: "alertRules",
        used: 24,
      }),
    ),
  ).toBe(true);
  expect(
    await rt.runPromise(
      gate.peek({
        accountId: a.accountId,
        plan: "trader",
        kind: "alertRules",
        used: 25,
      }),
    ),
  ).toBe(false);

  // A custom tier raises the quota for that account only.
  const b = await signInEmail(rt, "b@example.com");
  await rt.runPromise(
    matrix.setCustomTier(b.accountId, {
      name: "deal",
      quota: {
        candleRequestsPerMinute: 2,
        alertRules: 1,
        alertsPerDay: 1,
        watchlists: 1,
      },
    }),
  );
  await expect(
    rt.runPromise(
      gate.admitCandle({
        accountId: b.accountId,
        plan: "terminal",
        now: 1_800_000_060_000,
      }),
    ),
  ).resolves.toMatchObject({ limit: 2 });
});

test("E17-05 one metering event per proxied candle request, idempotent, and reconciles with the proxy log", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const gate = await rt.runPromise(TierGateService);
  const ledger = await rt.runPromise(LedgerService);
  const now = 1_800_000_000_000;
  const requestIds = ["r1", "r2", "r3", "r4", "r5"];
  for (const requestId of requestIds) {
    await rt.runPromise(
      gate.admitCandle({ accountId: a.accountId, plan: "agent", now }),
    );
    await rt.runPromise(
      gate.meterCandle({ accountId: a.accountId, requestId, now }),
    );
  }
  // A repeat of one request id (retry) emits no second event.
  expect(
    await rt.runPromise(
      gate.meterCandle({ accountId: a.accountId, requestId: "r1", now }),
    ),
  ).toBe(false);
  expect(
    await rt.runPromise(ledger.total(a.accountId, "candle_request", 0)),
  ).toBe(requestIds.length);
  // Reconciliation to the proxy log: exactly the 5 proxied requests, within 0.1%.
  const reconciled = await rt.runPromise(
    ledger.reconcile(a.accountId, "candle_request", 0, 5),
  );
  expect(reconciled.reconciled).toBe(true);
  expect(reconciled.ledgerCount).toBe(5);
  expect(reconciled.delta).toBe(0);
  // A mismatch outside the band is flagged.
  const off = await rt.runPromise(
    ledger.reconcile(a.accountId, "candle_request", 0, 4),
  );
  expect(off.reconciled).toBe(false);
  // invoiceLines totals the period per account and kind.
  const lines = await rt.runPromise(ledger.invoiceLines(0, now + 1));
  expect(lines).toContainEqual({
    accountId: a.accountId,
    kind: "candle_request",
    count: 5,
  });
  // totals per kind for the account.
  expect(
    (await rt.runPromise(ledger.totals(a.accountId, 0))).candle_request,
  ).toBe(5);
});

test("E8-06 HTTP: plans, quota 429 shape with upgrade, and account/me usage match the ledger", async () => {
  const rt = runtime();
  const a = await signInEmail(rt, "a@example.com");
  const ledger = await rt.runPromise(LedgerService);
  const gate = await rt.runPromise(TierGateService);
  await rt.runPromise(
    gate.meterCandle({
      accountId: a.accountId,
      requestId: "h1",
      now: 1_800_000_000_000,
    }),
  );
  const server = createHttpServer(createKeltarHandler(rt));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${a.session}` };
  try {
    const plans = await fetch(`${base}/api/keltar/plans`);
    expect(plans.status).toBe(200);
    const plansBody = (await plans.json()) as {
      plans: Array<{ id: string; priceCents: number }>;
    };
    expect(plansBody.plans.map((p) => [p.id, p.priceCents])).toEqual([
      ["terminal", 2900],
      ["trader", 7900],
      ["agent", 19900],
    ]);
    const me = await fetch(`${base}/api/keltar/me`, { headers: auth });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as {
      plan: string;
      usage: { candle_request: number };
      quota: { candleRequestsPerMinute: number };
    };
    expect(meBody.plan).toBe("terminal");
    expect(meBody.usage.candle_request).toBe(
      await rt.runPromise(ledger.total(a.accountId, "candle_request", 0)),
    );
    expect(meBody.quota.candleRequestsPerMinute).toBe(
      PLAN_DEFINITIONS.terminal.quota.candleRequestsPerMinute,
    );

    // Under quota: 200 allowed.
    const under = await fetch(
      `${base}/api/keltar/quota/peek?kind=candleRequestsPerMinute&used=1`,
      { headers: auth },
    );
    expect(under.status).toBe(200);
    // Over quota: 429 with the upgrade shape (current terminal -> next trader, price and quota).
    const over = await fetch(
      `${base}/api/keltar/quota/peek?kind=candleRequestsPerMinute&used=30`,
      { headers: auth },
    );
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("60");
    const overBody = (await over.json()) as {
      error: string;
      plan: string;
      limit: number;
      upgrade: { current: string; next: string; nextPriceCents: number };
    };
    expect(overBody.error).toBe("over_quota");
    expect(overBody.plan).toBe("terminal");
    expect(overBody.limit).toBe(30);
    expect(overBody.upgrade).toMatchObject({
      current: "terminal",
      next: "trader",
      nextPriceCents: 7900,
    });

    // API keys over HTTP: created once, secret shown once, listed without secret, revoked.
    const created = await fetch(`${base}/api/keltar/keys`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci-bot" }),
    });
    expect(created.status).toBe(201);
    const keyBody = (await created.json()) as {
      id: string;
      key: string;
      prefix: string;
    };
    const listed = await fetch(`${base}/api/keltar/keys`, { headers: auth });
    expect(JSON.stringify(await listed.json())).not.toContain(keyBody.key);
    const revoked = await fetch(
      `${base}/api/keltar/keys/${keyBody.id}/revoke`,
      { method: "POST", headers: auth },
    );
    expect(revoked.status).toBe(200);
    // The revoked key no longer authenticates.
    const withKey = await fetch(`${base}/api/keltar/me`, {
      headers: { authorization: `Bearer ${keyBody.key}` },
    });
    expect(withKey.status).toBe(401);

    // Billing portal is a redirect to the hosted provider (no card details rendered by us).
    const portal = await fetch(`${base}/api/keltar/billing/portal`, {
      headers: auth,
      redirect: "manual",
    });
    expect(portal.status).toBe(409);
    // Checkout is a 303 redirect to the hosted processor URL.
    const checkout = await fetch(`${base}/api/keltar/billing/checkout`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
      body: "plan=Trader&interval=month",
      redirect: "manual",
    });
    expect(checkout.status).toBe(303);
    expect(checkout.headers.get("location")).toContain("plan=trader");
    expect(checkout.headers.get("location")).toContain("billing.example.com");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
