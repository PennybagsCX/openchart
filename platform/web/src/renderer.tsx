// Purpose: Open the shared app in a browser using the configuration the web host injected.
import { createClerkProvider } from "./clerk-provider.tsx";
import type { WebConfig } from "./config.ts";
import { webHost } from "./host.ts";

// Get the connection details before rendering; the page then calls the backend through
// the web host's same-origin proxy, which adds the loopback token and Origin.
void Promise.resolve(window.__OPENCHART_WEB__).then(
  async (config: WebConfig | undefined) => {
    if (!config)
      throw new Error("The web host did not inject window.__OPENCHART_WEB__");
    // The onboarding snapshot records browser preferences; seed them before modules read storage.
    for (const [key, value] of Object.entries(
      config.initialLocalStorage ?? {},
    )) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }
    // Desktop opens its first window at the onboarding dashboard; a browser tab at `/`
    // takes the same route before the router mounts.
    if (config.initialPath && location.pathname === "/")
      window.history.replaceState(window.history.state, "", config.initialPath);
    const { bootstrap } = await import("@openchart/app/bootstrap");
    bootstrap(
      { origin: location.origin, token: config.token, profileID: "web" },
      createClerkProvider(config.publishableKey),
      webHost,
    );
  },
);
