import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig, routerFromEnv } from "./config";
import { startServer } from "./server";

const cfg = loadConfig();
// Serve the dashboard if it has been built (`pnpm --filter @aktoris/web build`).
const builtWeb = fileURLToPath(new URL("../../web/dist", import.meta.url));
const webRoot = cfg.webRoot ?? (existsSync(builtWeb) ? builtWeb : undefined);
const { url } = await startServer({ ...cfg, webRoot, router: routerFromEnv() });
console.log(`aktoris server listening on ${url}${webRoot ? " (dashboard at /)" : ""}`);
if (cfg.sandbox === "local") console.warn("WARNING: AKTORIS_SANDBOX=local gives agents code execution without isolation. Development only.");
