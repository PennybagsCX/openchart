// Purpose: Serve the built app and relay /trpc and /hose to the loopback OpenChart server.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";

import type { WebConfig } from "./config.ts";

/** Everything the public web server needs to serve assets and reach the loopback server. */
export interface WebServerOptions {
  /** Directory holding the built renderer (index.html + assets). */
  readonly staticDir: string;
  /** Per-run API secret shared with the loopback server. */
  readonly token: string;
  /** Origin the loopback guard accepts; also used for the WebSocket scheme in the CSP. */
  readonly publicOrigin: string;
  /** Port the loopback server bound on 127.0.0.1. */
  readonly internalPort: number;
  /** Clerk publishable key injected into the page. */
  readonly publishableKey: string;
  /** Clerk Frontend API origin allowed by the CSP. */
  readonly clerkOrigin: string;
  /** First-run values seeded into the page's localStorage, when the profile is new. */
  readonly initialLocalStorage?: Readonly<Record<string, string>>;
  /** First-window app route to open at `/`, when the profile is new. */
  readonly initialPath?: string;
  /** KeltarHQ auth/billing handler for `/api/keltar/*` (optional; absent answers 404). */
  readonly keltar?: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>;
  /** Directory for the KeltarHQ terminal pages served under `/terminal/*` (optional). */
  readonly terminalDir?: string;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/**
 * Builds the page's Content-Security-Policy. Adapted from Desktop's protocol handler
 * (platform/desktop/src/main.ts) for a same-origin web deployment: scripts come from this
 * origin (plus the inline config script), connections go to this origin and its WebSocket
 * scheme, and Clerk's own origin plus Cloudflare Turnstile stay allowed.
 * @example res.setHeader("Content-Security-Policy", contentSecurityPolicy(options));
 */
export function contentSecurityPolicy(
  options: Pick<WebServerOptions, "publicOrigin" | "clerkOrigin">,
): string {
  const origin = new URL(options.publicOrigin);
  const socketOrigin = `${origin.protocol === "https:" ? "wss:" : "ws:"}//${origin.host}`;
  const clerk = options.clerkOrigin ? ` ${options.clerkOrigin}` : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'${clerk} https://challenges.cloudflare.com`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data: https://img.clerk.com https://api.elbstream.com",
    "media-src 'self' blob: data:",
    "font-src 'self' data:",
    `connect-src 'self' blob: ${socketOrigin}${clerk} https://challenges.cloudflare.com`,
    "worker-src 'self' blob:",
    "frame-src 'self' https://challenges.cloudflare.com",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

/** Serialises the config for an inline script; `<` is escaped so it cannot close the tag. */
function inlineConfigScript(config: WebConfig): string {
  const json = JSON.stringify(config)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<script>window.__OPENCHART_WEB__=${json};</script>`;
}

function pathnameOf(request: IncomingMessage): string | undefined {
  try {
    return decodeURIComponent(
      new URL(request.url ?? "/", "http://localhost").pathname,
    );
  } catch {
    return undefined;
  }
}

/** Normalises request headers for the loopback guard: Host, Origin and a bearer token. */
function upstreamHeaders(
  request: IncomingMessage,
  options: WebServerOptions,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...request.headers };
  delete headers.connection;
  headers.host = `127.0.0.1:${options.internalPort}`;
  // Browsers omit Origin on same-origin GET; the loopback guard always requires it.
  headers.origin = options.publicOrigin;
  if (!headers.authorization) headers.authorization = `Bearer ${options.token}`;
  return headers;
}

/**
 * Relays one /trpc request to the loopback server. Response chunks are written as they
 * arrive (SSE events.subscribe streams), headers are flushed first and hops are dropped.
 */
function proxyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: WebServerOptions,
): void {
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port: options.internalPort,
      method: request.method,
      path: request.url,
      headers: upstreamHeaders(request, options),
    },
    (upstreamResponse) => {
      const headers: OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamResponse.headers))
        if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        headers,
      );
      // Flush immediately so an idle SSE stream reaches the browser without buffering.
      response.flushHeaders();
      response.socket?.setNoDelay(true);
      upstreamResponse.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
    },
  );
  upstream.on("error", (cause) => {
    if (!response.headersSent)
      response.writeHead(502, {
        "content-type": "text/plain; charset=utf-8",
      });
    response.end(`OpenChart server request failed: ${cause.message}`);
  });
  response.on("close", () => upstream.destroy());
  request.on("aborted", () => upstream.destroy());
  request.pipe(upstream);
}

/**
 * Relays a /hose WebSocket upgrade as a raw byte stream after rewriting the handshake:
 * Host becomes the loopback address, Origin the public origin, and `?token=` the per-run
 * secret so the loopback server's single authorize predicate accepts the socket.
 */
function proxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: WebServerOptions,
): void {
  let url: URL;
  try {
    url = new URL(request.url ?? "/", "http://localhost");
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== "/hose") {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  url.searchParams.set("token", options.token);
  const headers: OutgoingHttpHeaders = {
    ...request.headers,
    host: `127.0.0.1:${options.internalPort}`,
    origin: options.publicOrigin,
  };
  let handshake = `GET ${url.pathname}${url.search} HTTP/1.1\r\n`;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value))
      for (const item of value) handshake += `${name}: ${item}\r\n`;
    else handshake += `${name}: ${value}\r\n`;
  }
  handshake += "\r\n";

  const upstream = netConnect(
    { host: "127.0.0.1", port: options.internalPort },
    () => {
      upstream.write(handshake);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    },
  );
  (socket as Socket).setNoDelay?.(true);
  upstream.setNoDelay(true);
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => {
    if (!socket.destroyed)
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
}

/** Serves the KeltarHQ terminal pages under `/terminal/*` from their own directory. */
async function serveTerminal(
  request: IncomingMessage,
  response: ServerResponse,
  terminalRoot: string,
  pathname: string,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const relative = pathname.slice("/terminal/".length);
  const candidate = resolve(
    terminalRoot,
    `.${relative === "" ? "/index.html" : `/${relative}`}`,
  );
  if (!candidate.startsWith(terminalRoot + sep)) {
    response
      .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      .end("Not found");
    return;
  }
  const info = await stat(candidate).catch(() => undefined);
  if (!info?.isFile()) {
    response
      .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      .end("Not found");
    return;
  }
  response.writeHead(200, {
    "content-type":
      MIME_TYPES[extname(candidate).toLowerCase()] ??
      "application/octet-stream",
    "content-length": String(info.size),
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(candidate);
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}

/** Serves built assets, falling back to index.html (with config injected) for app routes. */
async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  staticRoot: string,
  config: WebConfig,
  csp: string,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const pathname = pathnameOf(request);
  if (pathname === undefined) {
    response.writeHead(400).end();
    return;
  }

  let file: string | undefined;
  if (pathname !== "/") {
    const candidate = resolve(staticRoot, `.${pathname}`);
    // Never serve anything outside the build directory.
    if (candidate.startsWith(staticRoot + sep)) {
      const info = await stat(candidate).catch(() => undefined);
      if (info?.isFile()) file = candidate;
    }
  }
  // Missing files with an extension are 404 rather than the app shell.
  if (!file && pathname !== "/" && extname(pathname) !== "") {
    response
      .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      .end("Not found");
    return;
  }

  if (file === undefined) {
    const html = await readFile(join(staticRoot, "index.html"), "utf8");
    const injected = html.includes("</head>")
      ? html.replace("</head>", `${inlineConfigScript(config)}</head>`)
      : `${inlineConfigScript(config)}${html}`;
    const body = Buffer.from(injected, "utf8");
    response.writeHead(200, {
      "content-type": MIME_TYPES[".html"]!,
      "content-security-policy": csp,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-length": String(body.byteLength),
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return;
  }

  const size = (await stat(file)).size;
  const cache = pathname.startsWith("/assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  response.writeHead(200, {
    "content-type":
      MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": String(size),
    "cache-control": cache,
    "x-content-type-options": "nosniff",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(file);
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}

/**
 * Creates the public web host server. It serves `staticDir`, injects window.__OPENCHART_WEB__
 * and the CSP into index.html, and relays /trpc and /hose (including SSE and WebSocket
 * upgrades) to the loopback OpenChart server so server/index.ts stays unchanged.
 * @example const server = createWebServer(options); server.listen(8124, "127.0.0.1");
 */
export function createWebServer(options: WebServerOptions) {
  const staticRoot = resolve(options.staticDir);
  const config: WebConfig = {
    token: options.token,
    origin: options.publicOrigin,
    publishableKey: options.publishableKey,
    initialLocalStorage: options.initialLocalStorage,
    initialPath: options.initialPath,
  };
  const csp = contentSecurityPolicy(options);
  const server = createHttpServer((request, response) => {
    const pathname = pathnameOf(request);
    if (pathname === undefined) {
      response.writeHead(400).end();
      return;
    }
    if (pathname === "/healthz") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, internalPort: options.internalPort }));
      return;
    }
    if (pathname === "/trpc" || pathname.startsWith("/trpc/")) {
      proxyRequest(request, response, options);
      return;
    }
    if (pathname === "/api/keltar" || pathname.startsWith("/api/keltar/")) {
      if (options.keltar) void options.keltar(request, response);
      else
        response
          .writeHead(404, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "not_configured" }));
      return;
    }
    if (pathname.startsWith("/terminal/") && options.terminalDir) {
      void serveTerminal(
        request,
        response,
        resolve(options.terminalDir),
        pathname,
      ).catch((cause: unknown) => {
        if (!response.headersSent)
          response.writeHead(500, {
            "content-type": "text/plain; charset=utf-8",
          });
        response.end(`Terminal handler failed: ${String(cause)}`);
      });
      return;
    }
    void serveStatic(request, response, staticRoot, config, csp).catch(
      (cause: unknown) => {
        if (!response.headersSent)
          response.writeHead(500, {
            "content-type": "text/plain; charset=utf-8",
          });
        response.end(
          cause instanceof Error && "code" in cause && cause.code === "ENOENT"
            ? "The web build is missing. Run `bun run build` in platform/web first."
            : `Static handler failed: ${String(cause)}`,
        );
      },
    );
  });
  server.on("upgrade", (request, socket, head) =>
    proxyUpgrade(request, socket, head, options),
  );
  return server;
}
