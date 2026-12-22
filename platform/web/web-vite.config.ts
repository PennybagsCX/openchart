// Purpose: Configure Vite to build the shared app with the web host's bootstrap entry injected.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InlineConfig, Plugin } from "vite";

const require = createRequire(import.meta.url);
// This config lives in platform/web, so its own directory needs no workspace resolution.
const directory = dirname(fileURLToPath(import.meta.url));
const appDirectory = dirname(require.resolve("@openchart/app/package.json"));

/**
 * The shared app's Vite config (root + Tailwind content paths stay in app/) with the web
 * host's entry injected as the page entry, mirroring the Desktop renderer config.
 * Builds fail when the bundle misses that entry or includes mock APIs or Helmet.
 * @example await build(webConfig());
 */
export function webConfig(): InlineConfig {
  const webEntry = join(directory, "src/renderer.tsx");
  const entryPlugin: Plugin = {
    name: "web-renderer-entry",
    transformIndexHtml: {
      order: "pre",
      handler: () => [
        {
          tag: "script",
          attrs: { type: "module", src: `/@fs/${webEntry}` },
          injectTo: "body",
        },
      ],
    },
    generateBundle() {
      if (
        [...this.getModuleIds()].some(
          (id) =>
            id.includes("/src/testing/mocks/") ||
            id.includes("/node_modules/msw/") ||
            id.includes("/node_modules/react-helmet-async/"),
        )
      )
        this.error("Web renderer must not bundle mock APIs or Helmet");
      // @agent invariant: Every web renderer build uses the web host's bootstrap entry.
      if (!this.getModuleInfo(webEntry))
        this.error("Web renderer must include its web bootstrap entry");
    },
  };
  return {
    root: appDirectory,
    configFile: join(appDirectory, "vite.config.ts"),
    base: "/",
    plugins: [entryPlugin],
    // index.html has no script tag, so dependency scanning must start from the injected entry.
    optimizeDeps: { entries: [webEntry] },
    build: {
      outDir: join(directory, "dist"),
      emptyOutDir: true,
      // Gzip sizes mean nothing for a local host and cost heap after the bundle is written.
      reportCompressedSize: false,
    },
  };
}
