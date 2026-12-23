// Purpose: Serve the KeltarHQ auth, account, billing, key and tenant-state HTTP routes over the runtime.
//
// The terminal pages (KeltarHQ/terminal/*.html) post form-encoded bodies to
// /api/keltar/*; this handler is mounted by the web host on the public origin.
// Sessions are sent as `Authorization: Bearer <token>` or the `keltar_session`
// cookie. Unauthenticated requests to tenant data answer 401; over-quota answers
// 429 with the upgrade shape.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect, type ManagedRuntime } from "effect";
import type { Runtime } from "@openchart/server/runtime";
import type { Principal } from "./auth";
import {
  AUTH_RATE_LIMITS,
  Invalid,
  RateLimited,
  Unauthenticated,
} from "./auth";
import { Service as AuthService } from "./auth";
import { Service as BillingService, type WebhookEvent } from "./billing";
import { Service as LedgerService } from "./ledger";
import { Service as PlanMatrixService, type QuotaKind } from "./plans";
import { STATE_TYPES, Service as StateService, type StateType } from "./state";
import { Service as TierGateService } from "./tier-gate";
import type { Plan } from "./schema";

/** The cookie name that carries the session token. */
export const SESSION_COOKIE = "keltar_session";

const MAX_BODY = 64 * 1024;

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(text);
}

function redirect(response: ServerResponse, location: string, cookie?: string) {
  const headers: Record<string, string> = {
    location,
    "cache-control": "no-store",
  };
  if (cookie) headers["set-cookie"] = cookie;
  response.writeHead(303, headers);
  response.end();
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.byteLength;
    if (size > MAX_BODY) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Parses JSON or application/x-www-form-urlencoded bodies into a flat record. */
function parseBody(
  text: string,
  contentType: string | undefined,
): Record<string, string> {
  if (text.trim() === "") return {};
  if (contentType?.includes("application/json")) {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("JSON body must be an object");
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [
        key,
        String(value),
      ]),
    );
  }
  const params = new URLSearchParams(text);
  return Object.fromEntries(params.entries());
}

/** Reads the session token from the Authorization header or the cookie. */
function sessionToken(request: IncomingMessage): string | undefined {
  const bearer = request.headers.authorization;
  if (bearer?.startsWith("Bearer "))
    return bearer.slice("Bearer ".length).trim();
  const cookie = request.headers.cookie;
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/** Reads an API key from the Authorization header when it carries the `klt_` prefix. */
function apiKeyOf(request: IncomingMessage): string | undefined {
  const bearer = request.headers.authorization;
  if (!bearer?.startsWith("Bearer ")) return undefined;
  const value = bearer.slice("Bearer ".length).trim();
  return value.startsWith("klt_") ? value : undefined;
}

const PLAN_IDS: Record<string, Plan> = {
  terminal: "terminal",
  trader: "trader",
  agent: "agent",
};

function planOf(value: string | undefined): Plan | undefined {
  if (!value) return undefined;
  return PLAN_IDS[value.trim().toLowerCase()];
}

function stateTypeOf(value: string | null): StateType | "all" | undefined {
  if (value === "all") return "all";
  if (value && (STATE_TYPES as ReadonlyArray<string>).includes(value))
    return value as StateType;
  if (value === null) return "all";
  return undefined;
}

/**
 * Builds the KeltarHQ HTTP handler bound to one server runtime.
 * @example server.on("request", createKeltarHandler(runtime));
 */
export function createKeltarHandler(runtime: Runtime) {
  type Services =
    Runtime extends ManagedRuntime.ManagedRuntime<infer R, unknown> ? R : never;
  const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
    runtime.runPromise(effect);
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const path = url.pathname;
      const method = request.method ?? "GET";
      const contentType = request.headers["content-type"];
      const body =
        method === "GET" || method === "HEAD"
          ? {}
          : parseBody(await readBody(request), contentType);

      const principal = async (): Promise<Principal | undefined> => {
        const key = apiKeyOf(request);
        if (key) {
          return await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              return yield* auth.apiKey(key);
            }),
          ).catch(() => undefined);
        }
        const token = sessionToken(request);
        if (!token) return undefined;
        return await run(
          Effect.gen(function* () {
            const auth = yield* AuthService;
            return yield* auth.session(token);
          }),
        ).catch(() => undefined);
      };

      const unauthorized = () =>
        send(response, 401, {
          error: "unauthenticated",
          message: "Sign in to continue",
        });

      // --- Public auth routes -------------------------------------------------
      if (method === "POST" && path === "/api/keltar/auth/email/start") {
        const email = body.email ?? "";
        try {
          const started = await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              return yield* auth.startEmailSignIn(email);
            }),
          );
          return send(response, 200, {
            ok: true,
            expiresAt: started.expiresAt,
            token: started.token,
          });
        } catch (error) {
          if (error instanceof RateLimited)
            return send(
              response,
              429,
              { error: "rate_limited", message: error.message },
              { "retry-after": String(error.retryAfterSeconds) },
            );
          if (error instanceof Invalid)
            return send(response, 400, {
              error: "invalid",
              message: error.message,
            });
          throw error;
        }
      }
      if (method === "POST" && path === "/api/keltar/auth/email/verify") {
        try {
          const verified = await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              return yield* auth.verifyEmailSignIn(body.token ?? "");
            }),
          );
          return redirect(
            response,
            "/terminal/account.html",
            `${SESSION_COOKIE}=${encodeURIComponent(verified.session)}; Path=/; HttpOnly; SameSite=Lax`,
          );
        } catch (error) {
          if (error instanceof Invalid)
            return send(response, 400, {
              error: "invalid",
              message: error.message,
            });
          if (error instanceof RateLimited)
            return send(
              response,
              429,
              { error: "rate_limited", message: error.message },
              { "retry-after": String(error.retryAfterSeconds) },
            );
          throw error;
        }
      }
      if (method === "POST" && path === "/api/keltar/auth/wallet/start") {
        try {
          const message = await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              const origin = `https://${request.headers.host ?? "keltarhq.com"}`;
              return yield* auth.startWalletSignIn(
                body.address ?? "",
                new URL(origin).host,
              );
            }),
          );
          return send(response, 200, message);
        } catch (error) {
          if (error instanceof Invalid)
            return send(response, 400, {
              error: "invalid",
              message: error.message,
            });
          if (error instanceof RateLimited)
            return send(
              response,
              429,
              { error: "rate_limited", message: error.message },
              { "retry-after": String(error.retryAfterSeconds) },
            );
          throw error;
        }
      }
      if (method === "POST" && path === "/api/keltar/auth/wallet/verify") {
        try {
          const verified = await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              return yield* auth.verifyWalletSignIn(
                body.message ?? "",
                body.signature ?? "",
              );
            }),
          );
          return redirect(
            response,
            "/terminal/account.html",
            `${SESSION_COOKIE}=${encodeURIComponent(verified.session)}; Path=/; HttpOnly; SameSite=Lax`,
          );
        } catch (error) {
          if (error instanceof Invalid)
            return send(response, 400, {
              error: "invalid",
              message: error.message,
            });
          if (error instanceof RateLimited)
            return send(
              response,
              429,
              { error: "rate_limited", message: error.message },
              { "retry-after": String(error.retryAfterSeconds) },
            );
          throw error;
        }
      }
      if (path.startsWith("/api/keltar/auth/oauth/")) {
        return send(response, 501, {
          error: "not_configured",
          message:
            "Google and GitHub SSO are not configured on this host; use the email link or a wallet.",
        });
      }
      if (method === "POST" && path === "/api/keltar/auth/logout") {
        const token = sessionToken(request);
        if (token) {
          await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              yield* auth.logout(token);
            }),
          );
        }
        return send(
          response,
          200,
          { ok: true },
          { "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0` },
        );
      }

      // --- Webhook: the processor posts JSON ---------------------------------
      if (method === "POST" && path === "/api/keltar/billing/webhook") {
        try {
          const event: WebhookEvent = {
            id: String(body.id ?? ""),
            type: String(body.type ?? ""),
            data: {
              accountId: body.accountId,
              customerId: body.customerId,
              subscriptionId: body.subscriptionId,
              plan: planOf(body.plan),
              status: body.status as WebhookEvent["data"]["status"],
              currentPeriodEnd: body.currentPeriodEnd
                ? Number(body.currentPeriodEnd)
                : null,
            },
          };
          const applied = await run(
            Effect.gen(function* () {
              const billing = yield* BillingService;
              return yield* billing.applyWebhook(event);
            }),
          );
          return send(response, 200, { received: true, applied });
        } catch (error) {
          return send(response, 400, {
            error: "invalid",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // --- Everything below needs a signed-in principal ----------------------
      if (path === "/api/keltar/plans" && method === "GET") {
        const plans = await run(
          Effect.gen(function* () {
            const matrix = yield* PlanMatrixService;
            return matrix.list();
          }),
        );
        return send(response, 200, { plans });
      }

      const me = await principal();
      if (!me) return unauthorized();

      if (path === "/api/keltar/me" && method === "GET") {
        const out = await run(
          Effect.gen(function* () {
            const auth = yield* AuthService;
            const matrix = yield* PlanMatrixService;
            const ledger = yield* LedgerService;
            const billing = yield* BillingService;
            const subscription = yield* billing.subscription(me.accountId);
            const plan = subscription?.plan ?? "terminal";
            const quota = yield* matrix.quotaFor(me.accountId, plan);
            const totals = yield* ledger.totals(me.accountId, 0);
            const keys = yield* auth.listApiKeys(me.accountId);
            return {
              accountId: me.accountId,
              email: me.email,
              role: me.role,
              plan,
              subscription,
              quota,
              usage: totals,
              keys,
            };
          }),
        );
        return send(response, 200, out);
      }

      if (path === "/api/keltar/billing/portal" && method === "GET") {
        const portal = await run(
          Effect.gen(function* () {
            const billing = yield* BillingService;
            const subscription = yield* billing.subscription(me.accountId);
            const plan = subscription?.plan ?? "terminal";
            return yield* billing.createPortal({
              accountId: me.accountId,
              plan,
            });
          }),
        );
        if ("error" in portal)
          return send(response, 409, {
            error: portal.error,
            message: "No billing customer yet; choose a plan first.",
          });
        return redirect(response, portal.url);
      }
      if (path === "/api/keltar/billing/checkout" && method === "POST") {
        const plan = planOf(body.plan);
        if (!plan)
          return send(response, 400, {
            error: "invalid",
            message: "Unknown plan",
          });
        const interval =
          body.interval === "year" ? ("year" as const) : ("month" as const);
        const handoff = await run(
          Effect.gen(function* () {
            const billing = yield* BillingService;
            return yield* billing.createCheckout({
              accountId: me.accountId,
              plan,
              interval,
            });
          }),
        );
        if ("error" in handoff)
          return send(response, 400, {
            error: handoff.error,
            message: "Unknown plan",
          });
        return redirect(response, handoff.url);
      }

      if (path === "/api/keltar/keys" && method === "GET") {
        const keys = await run(
          Effect.gen(function* () {
            const auth = yield* AuthService;
            return yield* auth.listApiKeys(me.accountId);
          }),
        );
        return send(response, 200, { keys });
      }
      if (path === "/api/keltar/keys" && method === "POST") {
        try {
          const created = await run(
            Effect.gen(function* () {
              const auth = yield* AuthService;
              const role = (body.role ?? "member") as Principal["role"];
              return yield* auth.createApiKey(
                me.accountId,
                body.name ?? "",
                role,
              );
            }),
          );
          return send(response, 201, created);
        } catch (error) {
          if (error instanceof Invalid)
            return send(response, 400, {
              error: "invalid",
              message: error.message,
            });
          throw error;
        }
      }
      const revokeMatch = /^\/api\/keltar\/keys\/([^/]+)\/revoke$/.exec(path);
      if (revokeMatch && method === "POST") {
        const revoked = await run(
          Effect.gen(function* () {
            const auth = yield* AuthService;
            return yield* auth.revokeApiKey(
              me.accountId,
              decodeURIComponent(revokeMatch[1]!),
            );
          }),
        );
        return send(response, revoked ? 200 : 404, { revoked });
      }

      if (path === "/api/keltar/state" && method === "GET") {
        const type = stateTypeOf(url.searchParams.get("type"));
        if (!type)
          return send(response, 400, {
            error: "invalid",
            message: "Unknown state type",
          });
        const entries = await run(
          Effect.gen(function* () {
            const state = yield* StateService;
            if (type === "all") {
              const all: unknown[] = [];
              for (const t of STATE_TYPES)
                all.push(...(yield* state.list(me.accountId, t)));
              return all;
            }
            return yield* state.list(me.accountId, type);
          }),
        );
        return send(response, 200, { entries });
      }
      if (path === "/api/keltar/state/export" && method === "GET") {
        const type = stateTypeOf(url.searchParams.get("type"));
        if (!type)
          return send(response, 400, {
            error: "invalid",
            message: "Unknown state type",
          });
        const entries = await run(
          Effect.gen(function* () {
            const state = yield* StateService;
            if (type === "all") {
              const all: unknown[] = [];
              for (const t of STATE_TYPES)
                all.push(...(yield* state.export(me.accountId, t)));
              return all;
            }
            return yield* state.export(me.accountId, type);
          }),
        );
        return send(response, 200, {
          accountId: me.accountId,
          exportedAt: Date.now(),
          entries,
        });
      }
      if (path === "/api/keltar/state" && method === "POST") {
        const type = stateTypeOf(body.type ?? null);
        if (!type || type === "all")
          return send(response, 400, {
            error: "invalid",
            message: "Unknown state type",
          });
        try {
          const entry = await run(
            Effect.gen(function* () {
              const state = yield* StateService;
              return yield* state.put(
                me.accountId,
                type,
                body.key ?? "",
                body.value ?? "",
              );
            }),
          );
          return send(response, 200, entry);
        } catch (error) {
          return send(response, 400, {
            error: "invalid",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (path === "/api/keltar/quota/peek" && method === "GET") {
        const kind = url.searchParams.get("kind") as QuotaKind | null;
        const used = Number(url.searchParams.get("used") ?? "0");
        if (!kind)
          return send(response, 400, {
            error: "invalid",
            message: "kind is required",
          });
        const subscription = await run(
          Effect.gen(function* () {
            const billing = yield* BillingService;
            return yield* billing.subscription(me.accountId);
          }),
        );
        const plan = subscription?.plan ?? "terminal";
        const allowed = await run(
          Effect.gen(function* () {
            const gate = yield* TierGateService;
            return yield* gate.peek({
              accountId: me.accountId,
              plan,
              kind,
              used,
            });
          }),
        );
        if (!allowed) {
          const matrix = await run(
            Effect.gen(function* () {
              return yield* PlanMatrixService;
            }),
          );
          const limit = await run(
            Effect.gen(function* () {
              const quota = yield* matrix.quotaFor(me.accountId, plan);
              return quota[kind];
            }),
          );
          const upgrade = matrix.upgradeFrom(plan);
          return send(
            response,
            429,
            {
              error: "over_quota",
              kind,
              plan,
              limit,
              used,
              upgrade,
              message: `Quota reached for the ${plan} plan (${kind}). Upgrade to raise the limit.`,
            },
            { "retry-after": "60" },
          );
        }
        return send(response, 200, { allowed, plan });
      }

      return send(response, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof Unauthenticated)
        return send(response, 401, {
          error: "unauthenticated",
          message: error.message,
        });
      if (error instanceof Invalid)
        return send(response, 400, {
          error: "invalid",
          message: error.message,
        });
      if (error instanceof RateLimited)
        return send(
          response,
          429,
          { error: "rate_limited", message: error.message },
          { "retry-after": String(error.retryAfterSeconds) },
        );
      if (!response.headersSent)
        send(response, 500, {
          error: "internal",
          message: error instanceof Error ? error.message : String(error),
        });
      else response.end();
    }
  };
}

/** The rate-limit defaults re-exported so the web host can document them. */
export const KELTAR_RATE_LIMITS = AUTH_RATE_LIMITS;
