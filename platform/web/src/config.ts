// Purpose: Describe the connection details the web host injects into the page.

/** Connection and account settings the web host writes into index.html. */
export interface WebConfig {
  /** Per-run API secret, sent as `Authorization: Bearer` on HTTP and `?token=` on the Hose socket. */
  readonly token: string;
  /** Public origin the web host was started for; the browser itself uses `location.origin`. */
  readonly origin: string;
  /** Clerk publishable key for the web account provider. */
  readonly publishableKey: string;
  /** First-run view and browser preferences seeded into localStorage before the app loads. */
  readonly initialLocalStorage?: Readonly<Record<string, string>>;
  /** First-window app route for a new profile, mirroring Desktop's initial window path. */
  readonly initialPath?: string;
}

declare global {
  interface Window {
    /** Injected by the web host as an inline script in index.html. */
    readonly __OPENCHART_WEB__?: WebConfig;
  }
}

/**
 * Reads the Clerk Frontend API origin from a publishable key (`pk_test_<base64 host$>`).
 * Mirrors Desktop's `configureClerk` so the CSP can allow exactly that origin.
 * @example const origin = clerkOriginFromPublishableKey(publishableKey);
 */
export function clerkOriginFromPublishableKey(publishableKey: string): string {
  const encoded = publishableKey.split("_")[2];
  if (!encoded)
    throw new Error("Publishable key is missing its instance segment");
  const host = Buffer.from(encoded, "base64")
    .toString("utf8")
    .replace(/\$$/, "");
  return new URL(`https://${host}`).origin;
}
