// Purpose: Supply the browser equivalent of Desktop's native operations to the shared app.
import type { AppHost } from "../../../app/src/lib/host/host.ts";
import changelog from "../../desktop/src/changelog/changelog.json";

/**
 * Parses a billing link the backend may open in the browser. Only Stripe Checkout,
 * Stripe's billing portal and Longsurf's billing portal are allowed, on HTTPS with no
 * embedded credentials or explicit port.
 * @example const target = parseBillingLink(url); if (target) location.assign(target.href);
 */
export function parseBillingLink(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return undefined;
  return [
    "checkout.stripe.com",
    "billing.stripe.com",
    "billing.longsurf.ai",
    "billing.sandbox.longsurf.ai",
  ].includes(url.hostname)
    ? url
    : undefined;
}

/**
 * The web AppHost. Native desktop operations have no browser equivalent and resolve
 * as no-ops (or a cancelled picker); billing opens in the same tab and notifications
 * use the browser permission prompt.
 * @example bootstrap(connection, createClerkProvider(publishableKey), webHost);
 */
export const webHost: AppHost = {
  // Browsers cannot hand the server an absolute folder path; creating a workspace goes inert.
  pickDirectory: async () => null,
  // The browser cannot open or reveal a path on the server's filesystem.
  openPath: async () => {},
  revealPath: async () => {},
  openBilling: async (url) => {
    const target = parseBillingLink(url);
    if (!target) throw new Error("Refused to open a non-billing URL");
    window.location.assign(target.href);
  },
  onBillingReturn: (listener) => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("billing") !== "return") return () => {};
    url.searchParams.delete("billing");
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
    queueMicrotask(listener);
    return () => {};
  },
  changelog,
  // Updates reach a web deployment by redeploying the host; nothing installs in the browser.
  onUpdateReady: () => () => {},
  restartToUpdate: async () => {},
  enableNotifications: async () => {
    if (
      typeof Notification !== "undefined" &&
      typeof Notification.requestPermission === "function"
    )
      await Notification.requestPermission();
  },
};
