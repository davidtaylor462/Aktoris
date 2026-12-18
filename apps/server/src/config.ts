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
}

/** Reads the MCP server list (JSON or YAML). `${secret:NAME}` placeholders stay unresolved until connect time. */
export function loadMcpConfig(path: string): McpConfig {
  const text = readFileSync(path, "utf8");
  return McpConfig.parse(extname(path) === ".json" ? JSON.parse(text) : parseYaml(text));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: env.AKTORIS_DB ?? "./aktoris.db",
    port: Number(env.PORT ?? 4317),
    mcpConfigPath: env.AKTORIS_MCP_CONFIG,
    approvalTtlMs: env.AKTORIS_APPROVAL_TTL_MS ? Number(env.AKTORIS_APPROVAL_TTL_MS) : undefined,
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
