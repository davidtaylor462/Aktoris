import { loadConfig, routerFromEnv } from "./config";
import { startServer } from "./server";

const cfg = loadConfig();
const { url } = await startServer({ ...cfg, router: routerFromEnv() });
console.log(`aktoris server listening on ${url}`);
