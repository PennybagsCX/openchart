// Purpose: Own KeltarHQ accounts, email magic-link and wallet sign-in, sessions, API keys and role checks.
//
// Auth is ours: it lives in server/ and is mounted under the `access.keltar` tRPC
// namespace; the vendored OpenChart library never sees it. Billing and tenancy
// hooks read the session and account from here.

import { createHash, randomBytes } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "@openchart/server/db";
import {
  accountTable,
  apiKeyTable,
  ROLES,
  sessionTable,
  signInTokenTable,
  subscriptionTable,
  type Plan,
  type Role,
  type SubscriptionState,
} from "./schema";
import {
  buildMessage,
  normalizeAddress,
  recoverSigner,
  type SignInMessage,
} from "./siwe";

/** Sessions live 30 days; API keys until revoked. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** One sign-in link or wallet nonce lives 10 minutes. */
export const SIGN_IN_TOKEN_TTL_MS = 10 * 60 * 1000;

/** Rate-limit buckets (per key, fixed window). Auth endpoints are rate-limited (E9-01). */
export interface RateLimits {
  /** Requests per minute per key for sign-in start endpoints. */
  readonly signInStartPerMinute: number;
  readonly signInVerifyPerMinute: number;
  readonly sessionRequestsPerMinute: number;
}

/** Default auth endpoint rate limits. */
export const AUTH_RATE_LIMITS: RateLimits = {
  signInStartPerMinute: 10,
  signInVerifyPerMinute: 20,
  sessionRequestsPerMinute: 120,
};

/** The authenticated principal resolved from a session or API key. */
export interface Principal {
  readonly accountId: string;
  readonly email: string;
  readonly role: Role;
  /** How the caller proved identity: a browser session or a scoped API key. */
  readonly via: "session" | "api_key";
  readonly sessionId?: string;
  readonly apiKeyId?: string;
}

/** One freshly created API key; the secret is returned once and never stored. */
export interface CreatedApiKey {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly role: Role;
  /** The full key. Returned exactly once, never logged. */
  readonly key: string;
}

/** Auth failures mapped to HTTP responses by the router. */
export class Unauthenticated extends Error {
  readonly _tag = "KeltarAuth.Unauthenticated";
  constructor(message = "Sign in to continue") {
    super(message);
  }
}
/** Bad input (unknown email token, malformed wallet signature, invalid role). */
export class Invalid extends Error {
  readonly _tag = "KeltarAuth.Invalid";
  constructor(message: string) {
    super(message);
  }
}
/** Per-key fixed-window rate limit exceeded. */
export class RateLimited extends Error {
  readonly _tag = "KeltarAuth.RateLimited";
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}
/** A role check refused the caller. */
export class Forbidden extends Error {
  readonly _tag = "KeltarAuth.Forbidden";
  constructor(message = "This action needs a higher role") {
    super(message);
  }
}

/** The role order used by {@link Interface.requireRole}: admin > owner > member. */
const ROLE_ORDER: Record<Role, number> = { member: 0, owner: 1, admin: 2 };

/** The KeltarHQ auth service. */
export interface Interface {
  /** Starts email sign-in: issues a single-use token. A new account is created on verify. */
  readonly startEmailSignIn: (
    email: string,
  ) => Effect.Effect<
    { readonly token: string; readonly expiresAt: number },
    Invalid | RateLimited
  >;
  /** Verifies an email token, creates or finds the account, and issues a session. */
  readonly verifyEmailSignIn: (
    token: string,
  ) => Effect.Effect<
    { readonly session: string; readonly accountId: string },
    Invalid | RateLimited
  >;
  /** Starts wallet sign-in: builds the EIP-191 message for a nonce. */
  readonly startWalletSignIn: (
    address: string,
    domain: string,
  ) => Effect.Effect<SignInMessage, Invalid | RateLimited>;
  /** Verifies the signed message, creates or finds the account, and issues a session. */
  readonly verifyWalletSignIn: (
    message: string,
    signature: string,
  ) => Effect.Effect<
    { readonly session: string; readonly accountId: string },
    Invalid | RateLimited
  >;
  /** Resolves a session token to a principal; revoked or expired sessions fail. */
  readonly session: (
    token: string,
  ) => Effect.Effect<Principal, Unauthenticated>;
  /** Revokes one session (logout). Revoking an already-revoked session is a no-op. */
  readonly logout: (token: string) => Effect.Effect<void>;
  /** Revokes every session of an account. */
  readonly revokeAllSessions: (accountId: string) => Effect.Effect<void>;
  /** Creates a scoped API key; the secret is shown once, only its hash is stored. */
  readonly createApiKey: (
    accountId: string,
    name: string,
    role: Role,
  ) => Effect.Effect<CreatedApiKey, Invalid>;
  /** Resolves an API key to its principal; revoked keys fail. */
  readonly apiKey: (key: string) => Effect.Effect<Principal, Unauthenticated>;
  /** Revokes one API key owned by the account. */
  readonly revokeApiKey: (
    accountId: string,
    id: string,
  ) => Effect.Effect<boolean>;
  /** Lists an account's API keys without secrets. */
  readonly listApiKeys: (accountId: string) => Effect.Effect<
    ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly prefix: string;
      readonly role: Role;
      readonly createdAt: number;
      readonly revokedAt: number | null;
    }>
  >;
  /** Checks a role against the account's role. */
  readonly requireRole: (
    principal: Principal,
    role: Role,
  ) => Effect.Effect<void, Forbidden>;
  /** Takes a fixed-window rate-limit token for one bucket and key. */
  readonly limit: (
    bucket: keyof RateLimits,
    key: string,
    now: number,
  ) => Effect.Effect<void, RateLimited>;
  /** Reads an account's subscription row, or null when it has none. */
  readonly subscription: (accountId: string) => Effect.Effect<{
    readonly plan: Plan;
    readonly status: SubscriptionState;
    readonly currentPeriodEnd: number | null;
    readonly processorSubscriptionId: string | null;
  } | null>;
  /** Applies a processor subscription state change (webhooks call this through the ledger). */
  readonly applySubscription: (input: {
    readonly accountId: string;
    readonly plan: Plan;
    readonly status: SubscriptionState;
    readonly processorSubscriptionId?: string;
    readonly processorCustomerId?: string;
    readonly currentPeriodEnd?: number | null;
  }) => Effect.Effect<void>;
  /** The account id for an email, creating it when absent (webhook fallback). */
  readonly accountByEmail: (
    email: string,
  ) => Effect.Effect<
    { readonly id: string; readonly email: string } | undefined
  >;
}

/** Auth capability. */
export class Service extends Context.Service<Service, Interface>()(
  "@openchart/server/access/keltar/Auth",
) {}

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const normalizeEmail = (email: string) => email.trim().toLowerCase();
const validEmail = (email: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const validName = (name: string) =>
  name.trim().length > 0 && name.trim().length <= 80;

/** Fixed-window rate limiter held in memory (one per process; a test per bucket). */
function limiter(limits: RateLimits) {
  const windows = new Map<string, { start: number; count: number }>();
  return (bucket: keyof RateLimits, key: string, now: number) =>
    Effect.gen(function* () {
      const windowMs = 60_000;
      const entry = windows.get(`${bucket}:${key}`);
      const open = entry !== undefined && now - entry.start < windowMs;
      const start = open ? entry.start : now;
      const count = open ? entry.count + 1 : 1;
      windows.set(`${bucket}:${key}`, { start, count });
      if (count > limits[bucket]) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((start + windowMs - now) / 1000),
        );
        return yield* Effect.fail(
          new RateLimited(
            `Too many requests; try again in ${retryAfterSeconds}s`,
            retryAfterSeconds,
          ),
        );
      }
    });
}

/** Builds the KeltarHQ auth layer over the application database. */
export const layer = (limits: RateLimits = AUTH_RATE_LIMITS) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const { db } = yield* Database.Service;
      const limit = limiter(limits);
      const now = () => Date.now();
      const findAccount = (email: string) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select()
              .from(accountTable)
              .where(
                and(
                  eq(accountTable.email, email),
                  isNull(accountTable.deletedAt),
                ),
              )
              .limit(1),
          );
          return rows[0];
        });
      const createAccount = (email: string) =>
        Effect.gen(function* () {
          const id = `act_${randomBytes(12).toString("hex")}`;
          yield* Effect.orDie(
            db
              .insert(accountTable)
              .values({ id, email, role: "owner", createdAt: now() }),
          );
          return id;
        });
      const accountByEmail = (emailInput: string) =>
        Effect.map(findAccount(normalizeEmail(emailInput)), (row) =>
          row ? { id: row.id, email: row.email } : undefined,
        );
      const issueSession = (accountId: string) =>
        Effect.gen(function* () {
          const session = token();
          const createdAt = now();
          yield* Effect.orDie(
            db.insert(sessionTable).values({
              id: `ses_${randomBytes(12).toString("hex")}`,
              accountId,
              tokenHash: sha256(session),
              createdAt,
              expiresAt: createdAt + SESSION_TTL_MS,
            }),
          );
          return session;
        });
      const startEmailSignIn = (emailInput: string) =>
        Effect.gen(function* () {
          const email = normalizeEmail(emailInput);
          if (!validEmail(email))
            return yield* Effect.fail(
              new Invalid("Enter a valid email address"),
            );
          yield* limit("signInStartPerMinute", email, now());
          const raw = token();
          const createdAt = now();
          yield* Effect.orDie(
            db.insert(signInTokenTable).values({
              id: `sit_${randomBytes(12).toString("hex")}`,
              tokenHash: sha256(raw),
              purpose: "email",
              email,
              createdAt,
              expiresAt: createdAt + SIGN_IN_TOKEN_TTL_MS,
            }),
          );
          return { token: raw, expiresAt: createdAt + SIGN_IN_TOKEN_TTL_MS };
        });
      const verifyEmailSignIn = (raw: string) =>
        Effect.gen(function* () {
          yield* limit("signInVerifyPerMinute", sha256(raw), now());
          const rows = yield* Effect.orDie(
            db
              .select()
              .from(signInTokenTable)
              .where(eq(signInTokenTable.tokenHash, sha256(raw)))
              .limit(1),
          );
          const row = rows[0];
          if (!row || row.purpose !== "email" || !row.email)
            return yield* Effect.fail(
              new Invalid("This sign-in link is invalid"),
            );
          if (row.consumedAt !== null)
            return yield* Effect.fail(
              new Invalid("This sign-in link was already used"),
            );
          if (row.expiresAt < now())
            return yield* Effect.fail(
              new Invalid("This sign-in link has expired"),
            );
          yield* Effect.orDie(
            db
              .update(signInTokenTable)
              .set({ consumedAt: now() })
              .where(eq(signInTokenTable.id, row.id)),
          );
          const account = yield* findAccount(row.email);
          const accountId = account
            ? account.id
            : yield* createAccount(row.email);
          const session = yield* issueSession(accountId);
          return { session, accountId };
        });
      const startWalletSignIn = (addressInput: string, domain: string) =>
        Effect.gen(function* () {
          const address = normalizeAddress(addressInput);
          if (!address)
            return yield* Effect.fail(new Invalid("Wallet address is invalid"));
          yield* limit("signInStartPerMinute", address, now());
          const nonce = randomBytes(8).toString("hex");
          const issuedAt = now();
          const message = buildMessage({
            domain,
            address,
            nonce,
            now: new Date(issuedAt),
          });
          yield* Effect.orDie(
            db.insert(signInTokenTable).values({
              id: `sit_${randomBytes(12).toString("hex")}`,
              tokenHash: sha256(message.message),
              purpose: "wallet",
              address,
              message: message.message,
              createdAt: issuedAt,
              expiresAt: issuedAt + SIGN_IN_TOKEN_TTL_MS,
            }),
          );
          return message;
        });
      const verifyWalletSignIn = (message: string, signature: string) =>
        Effect.gen(function* () {
          yield* limit("signInVerifyPerMinute", sha256(message), now());
          const rows = yield* Effect.orDie(
            db
              .select()
              .from(signInTokenTable)
              .where(eq(signInTokenTable.tokenHash, sha256(message)))
              .limit(1),
          );
          const row = rows[0];
          if (!row || row.purpose !== "wallet" || !row.address)
            return yield* Effect.fail(
              new Invalid("This sign-in message is invalid"),
            );
          if (row.consumedAt !== null)
            return yield* Effect.fail(
              new Invalid("This sign-in message was already used"),
            );
          if (row.expiresAt < now())
            return yield* Effect.fail(
              new Invalid("This sign-in message has expired"),
            );
          const signer = recoverSigner(message, signature);
          if (!signer || signer !== row.address)
            return yield* Effect.fail(
              new Invalid("The wallet signature does not match this address"),
            );
          yield* Effect.orDie(
            db
              .update(signInTokenTable)
              .set({ consumedAt: now() })
              .where(eq(signInTokenTable.id, row.id)),
          );
          const email = `${row.address}@wallet.keltarhq`;
          const existing = yield* findAccount(email);
          const accountId = existing
            ? existing.id
            : yield* createAccount(email);
          const session = yield* issueSession(accountId);
          return { session, accountId };
        });
      const session = (raw: string) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select({ session: sessionTable, account: accountTable })
              .from(sessionTable)
              .innerJoin(
                accountTable,
                eq(accountTable.id, sessionTable.accountId),
              )
              .where(eq(sessionTable.tokenHash, sha256(raw)))
              .limit(1),
          );
          const found = rows[0];
          if (!found || found.session.revokedAt !== null)
            return yield* Effect.fail(new Unauthenticated());
          if (found.session.expiresAt < now())
            return yield* Effect.fail(
              new Unauthenticated("Your session has expired"),
            );
          if (found.account.deletedAt !== null)
            return yield* Effect.fail(new Unauthenticated());
          return {
            accountId: found.account.id,
            email: found.account.email,
            role: found.account.role,
            via: "session" as const,
            sessionId: found.session.id,
          };
        });
      const logout = (raw: string) =>
        Effect.gen(function* () {
          yield* Effect.orDie(
            db
              .update(sessionTable)
              .set({ revokedAt: now() })
              .where(eq(sessionTable.tokenHash, sha256(raw))),
          );
        });
      const revokeAllSessions = (accountId: string) =>
        Effect.gen(function* () {
          yield* Effect.orDie(
            db
              .update(sessionTable)
              .set({ revokedAt: now() })
              .where(
                and(
                  eq(sessionTable.accountId, accountId),
                  isNull(sessionTable.revokedAt),
                ),
              ),
          );
        });
      const createApiKey = (accountId: string, name: string, role: Role) =>
        Effect.gen(function* () {
          if (!validName(name))
            return yield* Effect.fail(new Invalid("Key name is required"));
          if (!ROLES.includes(role))
            return yield* Effect.fail(new Invalid("Unknown role"));
          const secret = randomBytes(32).toString("base64url");
          const key = `klt_live_${secret}`;
          const prefix = key.slice(0, 16);
          const id = `key_${randomBytes(12).toString("hex")}`;
          yield* Effect.orDie(
            db.insert(apiKeyTable).values({
              id,
              accountId,
              name: name.trim(),
              prefix,
              keyHash: sha256(key),
              role,
              createdAt: now(),
            }),
          );
          return { id, name: name.trim(), prefix, role, key };
        });
      const apiKey = (key: string) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select({ key: apiKeyTable, account: accountTable })
              .from(apiKeyTable)
              .innerJoin(
                accountTable,
                eq(accountTable.id, apiKeyTable.accountId),
              )
              .where(eq(apiKeyTable.keyHash, sha256(key)))
              .limit(1),
          );
          const found = rows[0];
          if (!found || found.key.revokedAt !== null)
            return yield* Effect.fail(
              new Unauthenticated("This API key is invalid or revoked"),
            );
          return {
            accountId: found.account.id,
            email: found.account.email,
            role: found.key.role,
            via: "api_key" as const,
            apiKeyId: found.key.id,
          };
        });
      const revokeApiKey = (accountId: string, id: string) =>
        Effect.gen(function* () {
          const existing = yield* Effect.orDie(
            db
              .select()
              .from(apiKeyTable)
              .where(
                and(
                  eq(apiKeyTable.id, id),
                  eq(apiKeyTable.accountId, accountId),
                ),
              )
              .limit(1),
          );
          if (!existing[0] || existing[0].revokedAt !== null) return false;
          yield* Effect.orDie(
            db
              .update(apiKeyTable)
              .set({ revokedAt: now() })
              .where(eq(apiKeyTable.id, id)),
          );
          return true;
        });
      const listApiKeys = (accountId: string) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select()
              .from(apiKeyTable)
              .where(eq(apiKeyTable.accountId, accountId)),
          );
          return rows.map((row) => ({
            id: row.id,
            name: row.name,
            prefix: row.prefix,
            role: row.role,
            createdAt: row.createdAt,
            revokedAt: row.revokedAt,
          }));
        });
      const requireRole = (principal: Principal, role: Role) =>
        Effect.gen(function* () {
          if (ROLE_ORDER[principal.role] < ROLE_ORDER[role])
            return yield* Effect.fail(new Forbidden());
        });
      const subscription = (accountId: string) =>
        Effect.gen(function* () {
          const rows = yield* Effect.orDie(
            db
              .select()
              .from(subscriptionTable)
              .where(eq(subscriptionTable.accountId, accountId))
              .limit(1),
          );
          const row = rows[0];
          if (!row) return null;
          return {
            plan: row.plan,
            status: row.status,
            currentPeriodEnd: row.currentPeriodEnd,
            processorSubscriptionId: row.processorSubscriptionId,
          };
        });
      const applySubscription: Interface["applySubscription"] = (input) =>
        Effect.gen(function* () {
          const updatedAt = now();
          const existing = yield* Effect.orDie(
            db
              .select({ accountId: subscriptionTable.accountId })
              .from(subscriptionTable)
              .where(eq(subscriptionTable.accountId, input.accountId))
              .limit(1),
          );
          if (existing[0]) {
            yield* Effect.orDie(
              db
                .update(subscriptionTable)
                .set({
                  plan: input.plan,
                  status: input.status,
                  processorSubscriptionId:
                    input.processorSubscriptionId ?? null,
                  processorCustomerId: input.processorCustomerId ?? null,
                  currentPeriodEnd: input.currentPeriodEnd ?? null,
                  updatedAt,
                })
                .where(eq(subscriptionTable.accountId, input.accountId)),
            );
          } else {
            yield* Effect.orDie(
              db.insert(subscriptionTable).values({
                accountId: input.accountId,
                plan: input.plan,
                status: input.status,
                processorSubscriptionId: input.processorSubscriptionId ?? null,
                processorCustomerId: input.processorCustomerId ?? null,
                currentPeriodEnd: input.currentPeriodEnd ?? null,
                updatedAt,
              }),
            );
          }
        });
      return Service.of({
        startEmailSignIn,
        verifyEmailSignIn,
        startWalletSignIn,
        verifyWalletSignIn,
        session,
        logout,
        revokeAllSessions,
        createApiKey,
        apiKey,
        revokeApiKey,
        listApiKeys,
        requireRole,
        limit,
        subscription,
        applySubscription,
        accountByEmail,
      });
    }),
  );
