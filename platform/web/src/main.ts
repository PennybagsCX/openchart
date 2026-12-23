// Purpose: Start the OpenChart web host: loopback server plus the public app/proxy server.

import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, setGlobalDispatcher } from "undici";

import { createServer } from "@openchart/server";
import { jweEncryption } from "@openchart/server/access/credential/encryption";
import { OPENCHART_CLOUD } from "@openchart/server/access/integration/openchart-cloud";
import { TRADINGVIEW } from "@openchart/server/access/integration/tradingview";

import { clerkOriginFromPublishableKey } from "./config.ts";
import { prepareOnboardingContent } from "./onboarding.ts";
import { createKeltarHandler } from "@openchart/server/access/keltar/http";
import { createWebServer } from "./server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

/** Reads a non-negative TCP port from the environment or falls back. */
function readPort(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(
      `PORT must be an integer between 0 and 65535, got ${value}`,
    );
  return port;
}

/** Parses `VITE_APP_CLERK_PUBLISHABLE_KEY` from the shared app's development env file. */
async function defaultPublishableKey(): Promise<string> {
  const text = await readFile(join(repoRoot, "app/.env.development"), "utf8");
  const match = text.match(/^VITE_APP_CLERK_PUBLISHABLE_KEY=(.+)$/m);
  const key = match?.[1]?.trim();
  if (!key)
    throw new Error(
      "OPENCHART_CLERK_PUBLISHABLE_KEY is unset and app/.env.development has no VITE_APP_CLERK_PUBLISHABLE_KEY",
    );
  return key;
}

/**
 * Reads the 32-byte saved-credential key from OPENCHART_CREDENTIAL_KEY (base64).
 * Without it an ephemeral random key keeps the process starting; saved credentials
 * written under it cannot be decrypted after a restart.
 */
function readCredentialKey(): Buffer {
  const raw = process.env.OPENCHART_CREDENTIAL_KEY;
  if (raw === undefined || raw.trim() === "") {
    console.warn(
      "[web] OPENCHART_CREDENTIAL_KEY is unset; using an ephemeral credential key. Saved integrations will not decrypt after this process exits.",
    );
    return randomBytes(32);
  }
  const key = Buffer.from(raw.trim(), "base64");
  if (key.byteLength !== 32)
    throw new Error(
      `OPENCHART_CREDENTIAL_KEY must be base64 of exactly 32 bytes, got ${key.byteLength}`,
    );
  return key;
}

async function main(): Promise<void> {
  const port = readPort(process.env.PORT, 8124);
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const home = resolve(
    process.env.OPENCHART_HOME?.trim() || join(here, "../data/openchart-home"),
  );
  const staticDir = resolve(
    process.env.OPENCHART_STATIC_DIR?.trim() || join(here, "../dist"),
  );
  const publicOrigin = (
    process.env.PUBLIC_ORIGIN?.trim() || `http://127.0.0.1:${port}`
  ).replace(/\/+$/, "");
  new URL(publicOrigin); // Fail fast on a malformed public origin.

  const publishableKey =
    process.env.OPENCHART_CLERK_PUBLISHABLE_KEY?.trim() ||
    (await defaultPublishableKey());
  const clerkOrigin = clerkOriginFromPublishableKey(publishableKey);
  const credentialKey = readCredentialKey();

  // Network defaults for every connection this process opens, set before the
  // server starts (same rationale as platform/desktop/src/backend-entry.ts):
  // try each resolved address for 1 s, and keep idle connections 30 s.
  setDefaultAutoSelectFamilyAttemptTimeout(1_000);
  setGlobalDispatcher(new Agent({ keepAliveTimeout: 30_000 }));

  // First launch seeds the default Bitcoin workspace and preferences, like Desktop.
  const onboarding = await prepareOnboardingContent(home);

  // A fresh secret lets the loopback server reject requests from other local programs.
  const token = randomBytes(32).toString("hex");

  const internal = await createServer(
    {
      home,
      // Do not download the four platform CLIs at startup; a web deployment has them
      // only when the operator already installed and logged them on this host.
      models: { installOnStartup: false },
      integrations: {
        integrations: [
          { id: OPENCHART_CLOUD.integrationID, name: "OpenChart" },
          { id: TRADINGVIEW.integrationID, name: "TradingView" },
        ],
        methods: [OPENCHART_CLOUD, TRADINGVIEW],
      },
      credentialEncryption: jweEncryption(credentialKey),
    },
    { access: { token, origin: publicOrigin } },
  );
  internal.listen(0, "127.0.0.1");
  await once(internal, "listening");
  const address = internal.address();
  if (!address || typeof address === "string")
    throw new Error("OpenChart server did not bind a TCP port");

  const terminalDir =
    process.env.KELTAR_TERMINAL_DIR?.trim() ||
    resolve(repoRoot, "../KeltarHQ/terminal");
  const web = createWebServer({
    keltar: createKeltarHandler(internal.runtime),
    terminalDir,
    staticDir,
    token,
    publicOrigin,
    internalPort: address.port,
    publishableKey,
    clerkOrigin,
    initialLocalStorage: onboarding?.localStorage,
    initialPath: onboarding?.path,
  });
  web.listen(port, host);
  await once(web, "listening");
  const webAddress = web.address();
  const boundPort =
    typeof webAddress === "object" && webAddress !== null
      ? webAddress.port
      : port;
  console.log(
    `[web] OpenChart web host listening on http://${host}:${boundPort}`,
  );
  console.log(`[web] public origin ${publicOrigin}`);
  console.log(`[web] internal server on 127.0.0.1:${address.port}`);
  console.log(`[web] home ${home}`);
  console.log(`[web] static directory ${staticDir}`);
  console.log(`[web] clerk origin ${clerkOrigin}`);

  let closing = false;
  async function shutdown(signal: string): Promise<void> {
    if (closing) return;
    closing = true;
    console.log(`[web] ${signal} received; shutting down`);
    const closed = new Promise<void>((resolveClosed) =>
      web.close(() => resolveClosed()),
    );
    web.closeAllConnections();
    await closed;
    await internal.shutdown();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((cause: unknown) => {
  console.error(cause);
  process.exit(1);
});
