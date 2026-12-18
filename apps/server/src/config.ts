import { createAnthropicProvider, createOpenAICompatProvider, createRouter, type Router } from "@aktoris/model-router";

export interface Config {
  dbPath: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return { dbPath: env.AKTORIS_DB ?? "./aktoris.db", port: Number(env.PORT ?? 4317) };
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
