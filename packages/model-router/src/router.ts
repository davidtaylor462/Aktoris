import type { ModelProvider } from "./provider";

export interface Router {
  get(name: string): ModelProvider;
}

export function createRouter(providers: Record<string, ModelProvider>): Router {
  return {
    get(name) {
      const p = providers[name];
      if (!p) throw new Error(`unknown provider: ${name}`);
      return p;
    },
  };
}
