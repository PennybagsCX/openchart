# @openchart/web — single-user self-hosted web host

Serves the shared React app (`app/`) and the existing OpenChart server (`server/`) as one
same-origin web app instead of an Electron window. It adds no new external packages: every
dependency already exists in the repository's `bun.lock`.

## Build and run

```sh
# from the repository root, once
git submodule update --init -- vendor/tea
npm --prefix vendor/tea ci --ignore-scripts && npm --prefix vendor/tea run build:package
bun install --frozen-lockfile

# build the browser bundle into platform/web/dist
bun run --cwd platform/web build
bun run --cwd platform/web typecheck

# start the host (defaults shown); it runs under Node through tsx
cd platform/web
PORT=8124 HOST=127.0.0.1 \
OPENCHART_HOME="$PWD/data/openchart-home" \
OPENCHART_CREDENTIAL_KEY="$(openssl rand -base64 32)" \
bun run web
```

Then open `http://127.0.0.1:8124/`.

Runtime note: the host must execute under Node (`tsx src/main.ts`), not Bun's runtime.
`@effect/sql-sqlite-node` opens `node:sqlite` with `allowExtension: true`; Bun's embedded
SQLite is built with `SQLITE_OMIT_LOAD_EXTENSION`, so starting the server under
`bun src/main.ts` fails at database open with `ERR_LOAD_SQLITE_EXTENSION`. The `typecheck`
script reports 5 pre-existing errors in `app/src/features/workspace/api/tea-language-client.ts`
(identical to `tsc -p app/tsconfig.json --noEmit`); platform/web's own files are clean.

### Environment

| Variable                          | Default                                                      | Meaning                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                            | `8124`                                                       | Public HTTP port.                                                                                                                             |
| `HOST`                            | `127.0.0.1`                                                  | Public bind address; set `0.0.0.0` behind a TLS reverse proxy.                                                                                |
| `PUBLIC_ORIGIN`                   | `http://127.0.0.1:<PORT>`                                    | Origin the internal loopback guard accepts and the CSP names. Must match the URL the browser opens (including the proxy's `https://` scheme). |
| `OPENCHART_HOME`                  | `platform/web/data/openchart-home`                           | Profile directory: SQLite database, settings, workspaces.                                                                                     |
| `OPENCHART_CREDENTIAL_KEY`        | ephemeral random                                             | Base64 of 32 bytes that encrypt saved integration credentials. Set it to keep credentials readable across restarts; unset logs a warning.     |
| `OPENCHART_CLERK_PUBLISHABLE_KEY` | `VITE_APP_CLERK_PUBLISHABLE_KEY` from `app/.env.development` | Clerk publishable key (`pk_test_…` / `pk_live_…`); its host is decoded to allow Clerk in the CSP.                                             |
| `OPENCHART_STATIC_DIR`            | `platform/web/dist`                                          | Built renderer assets.                                                                                                                        |

## How it works

- `src/main.ts` starts the same `createServer()` the desktop backend uses, in-process, on an
  ephemeral `127.0.0.1` port with the loopback access guard (`{access: {token, origin}}`).
  `models.installOnStartup` is `false`, so nothing is downloaded at startup. Auth and billing
  are omitted; without them sign-in key handoff and subscription management report unavailable,
  and the workspace still works signed out.
- `src/server.ts` is the public server. It serves `dist` with an SPA fallback, injects
  `window.__OPENCHART_WEB__ = {token, origin, publishableKey, initialLocalStorage, initialPath}` and the
  Content-Security-Policy into `index.html`, and relays `/trpc/*` (keeping SSE streaming) and
  `/hose` WebSocket upgrades to the loopback server. The relay rewrites `Host` to
  `127.0.0.1:<port>`, sets `Origin` to `PUBLIC_ORIGIN`, adds the bearer token when absent and
  appends `?token=` on the Hose handshake. `server/` and `app/` are untouched. `GET /healthz`
  reports readiness.
- `src/renderer.tsx` mirrors the desktop renderer: seeds `initialLocalStorage`, opens the
  onboarding dashboard route at `/` for a new profile (as Desktop does for its first window),
  imports `@openchart/app/bootstrap` and calls `bootstrap({origin: location.origin, token}, provider, host)`.
- `src/clerk-provider.tsx` uses the web `@clerk/react` `ClerkProvider` with the shared
  `accountAppearance`; no native OAuth bridge.
- `src/host.ts` is the web `AppHost`; `src/onboarding.ts` installs the same first-run snapshot
  (`platform/desktop/src/onboarding/content/`) Desktop uses for a new profile, which is why a
  fresh home opens the default Bitcoin dashboard.
- `web-vite.config.ts` + `scripts/build.ts` reuse `app/vite.config.ts` as the Vite base and
  inject `src/renderer.tsx` as the HTML entry, mirroring `platform/desktop/scripts/renderer-config.ts`.

## What works

- Opening the workspace, default onboarding dashboard with the BTCUSDT chart (Binance public
  data fetched by the server process), watchlists, research, agent sessions, SSE events,
  `/hose` live streams, settings, TradingView integration credential storage (encrypted with
  `OPENCHART_CREDENTIAL_KEY`).
- Signed-out use; Clerk sign-in modal renders from the web SDK. The Cloud API-key handoff and
  billing pages require the `auth`/`billing` options, which this host does not configure.

## What is disabled

- **Folder picker / new workspace from the OS** — `pickDirectory` returns `null` (browsers
  cannot give the server an absolute folder path).
- **Open / reveal local path** — no-ops; links to workspace files cannot open the server's
  Finder/Explorer.
- **Auto-update** — `onUpdateReady` never fires and `restartToUpdate` is a no-op; update a web
  deployment by rebuilding and restarting the host.
- **Local CLI agent providers (claude-code, codex, antigravity, grok)** — not installed on
  startup (`installOnStartup: false`) and cannot be interactively logged in from a browser.
  Any provider already installed and authenticated on the host under
  `<OPENCHART_HOME>/model-providers/` remains usable by its normal settings.
- **Server OS notifications** — the runtime's `notify` hook is omitted (notifications are
  logged by the server); browsers only get the permission prompt from `enableNotifications`.
- **Billing and OpenChart Cloud sign-in** — no `auth` / `billing` runtime options.

## Security notes

- The host is single-user: one `home`, one SQLite database and one credential store serve every
  visitor. Bind to `127.0.0.1` and put TLS plus your own access control in front of it before
  exposing it.
- The per-run token is injected into the HTML and held in memory by the app; it is required on
  every proxied `/trpc` request and `/hose` socket, and the loopback guard still verifies Host,
  Origin and token. The token is not logged.
- The CSP is `default-src 'self'`; `script-src` allows inline (the injected config script),
  eval/wasm for Monaco and PDFium, the Clerk origin and Cloudflare Turnstile. `connect-src`
  allows this origin, its `ws:`/`wss:` scheme, Clerk and Turnstile.

## Licence

MIT, same as the repository (`LICENSE`). `vendor/tea/package-lock.json` was checked separately
for its transitive licences (see the port report); no new packages were added here.
