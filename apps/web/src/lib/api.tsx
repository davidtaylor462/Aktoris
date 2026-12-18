import { createContext, useContext, type ReactNode } from "react";
import { AktorisClient } from "@aktoris/sdk";

const Ctx = createContext<AktorisClient | null>(null);

export function ApiProvider({ client, children }: { client: AktorisClient; children: ReactNode }) {
  return <Ctx.Provider value={client}>{children}</Ctx.Provider>;
}

export function useApi(): AktorisClient {
  const client = useContext(Ctx);
  if (!client) throw new Error("ApiProvider is missing");
  return client;
}

/** The dashboard talks to the server that served it (or the Vite dev proxy). */
export const defaultClient = (): AktorisClient => new AktorisClient({ baseUrl: window.location.origin });
