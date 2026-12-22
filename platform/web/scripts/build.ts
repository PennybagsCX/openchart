// Purpose: Build the shared app against the web host's bootstrap entry into platform/web/dist.

import { dirname } from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";

import { webConfig } from "../web-vite.config.ts";

const require = createRequire(import.meta.url);
const appDirectory = dirname(require.resolve("@openchart/app/package.json"));

// Tailwind's content paths are relative to the shared app's directory, as in Desktop's build.
process.chdir(appDirectory);
await build(webConfig());
console.log("Web renderer built into platform/web/dist");
