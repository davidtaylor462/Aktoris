import { loadConfig, routerFromEnv } from "./config";
import { startServer } from "./server";

const cfg = loadConfig();
const { url } = await startServer({ dbPath: cfg.dbPath, port: cfg.port, router: routerFromEnv() });
console.log(`aktoris server listening on ${url}`);
