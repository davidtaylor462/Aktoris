import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { McpConfig } from "@aktoris/core";
import { createAnthropicProvider, createOpenAICompatProvider, createRouter, type Router } from "@aktoris/model-router";

export interface Config {
  dbPath: string;
  port: number;
  mcpConfigPath?: string;
  approvalTtlMs?: number;
  embeddingsUrl?: string;
  embeddingsModel?: string;
  /** PostgreSQL connection string. When set, it is used instead of the SQLite file at `dbPath`. */
  databaseUrl?: string;
  /** OTLP/HTTP traces endpoint, e.g. http://collector:4318/v1/traces. */
  otlpEndpoint?: string;
  sandbox?: "docker" | "local";
  /** Directory of the built dashboard (apps/web/dist). */
  webRoot?: string;
}

/** The standard OTEL_EXPORTER_OTLP_* variables: a traces-specific URL wins; a base URL gets /v1/traces appended. */
export function otlpTracesEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  return base ? `${base.replace(/\/+$/, "")}/v1/traces` : undefined;
}

export function parseSandbox(v: string | undefined): "docker" | "local" | undefined {
  if (v === undefined || v === "" || v === "off") return undefined;
  if (v === "docker" || v === "local") return v;
  throw new Error(`AKTORIS_SANDBOX must be "docker", "local" or "off", got "${v}"`);
}

/** Reads the MCP server list (JSON or YAML). `${secret:NAME}` placeholders stay unresolved until connect time. */
export function loadMcpConfig(path: string): McpConfig {
  const text = readFileSync(path, "utf8");
  const config = McpConfig.parse(extname(path) === ".json" ? JSON.parse(text) : parseYaml(text));
  if ("aktoris" in config.servers) {
    throw new Error('MCP server name "aktoris" is reserved for built-in tools (handoff, fan-out, memory)');
  }
  return config;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: env.AKTORIS_DB ?? "./aktoris.db",
    port: Number(env.PORT ?? 4317),
    mcpConfigPath: env.AKTORIS_MCP_CONFIG,
    approvalTtlMs: env.AKTORIS_APPROVAL_TTL_MS ? Number(env.AKTORIS_APPROVAL_TTL_MS) : undefined,
    embeddingsUrl: env.AKTORIS_EMBEDDINGS_URL,
    embeddingsModel: env.AKTORIS_EMBEDDINGS_MODEL,
    databaseUrl: env.DATABASE_URL || undefined,
    otlpEndpoint: otlpTracesEndpoint(env),
    sandbox: parseSandbox(env.AKTORIS_SANDBOX),
    webRoot: env.AKTORIS_WEB_ROOT || undefined,
  };
}

/** Builds a router from whichever provider env vars are present. */
export function routerFromEnv(env: NodeJS.ProcessEnv = process.env): Router {
  const providers: Parameters<typeof createRouter>[0] = {};
  if (env.ANTHROPIC_API_KEY) providers.anthropic = createAnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY });
  if (env.OPENAI_BASE_URL || env.OPENAI_API_KEY) {
    providers.openai = createOpenAICompatProvider({
      baseUrl: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: env.OPENAI_API_KEY,
    });
  }
  return createRouter(providers);
}
