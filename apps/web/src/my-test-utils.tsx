import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import { AktorisClient } from "@aktoris/sdk";
import { ApiProvider } from "./lib/api";

export type Handler = (body: unknown, url: URL) => { status?: number; json: unknown } | undefined;

/** A fetch stub keyed by "METHOD /path"; the real SDK (and its response parsing) runs on top of it. */
export function fakeApi(routes: Record<string, Handler | unknown>) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ key, body });
    const route = routes[key];
    if (route === undefined) return new Response(JSON.stringify({ error: `no route ${key}` }), { status: 404 });
    const out = typeof route === "function" ? (route as Handler)(body, url) : { json: route };
    return new Response(JSON.stringify(out?.json ?? null), { status: out?.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { client: new AktorisClient({ baseUrl: "http://t", fetch: fetchStub }), calls };
}

export const renderWith = (client: AktorisClient, ui: ReactElement) => render(<ApiProvider client={client}>{ui}</ApiProvider>);

export const run = (over: Record<string, unknown> = {}) => ({
  id: "run-1", agentId: "a1", agentSlug: "helper", parentRunId: null, parentStepKey: null, threadId: null, status: "completed",
  input: "do it", output: { text: "done" }, error: null, costUsd: 0.0123, tokensIn: 1200, tokensOut: 300,
  startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:02.000Z", ...over,
});
export const step = (seq: number, over: Record<string, unknown> = {}) => ({
  id: `s${seq}`, runId: "run-1", seq, type: "llm_call", idempotencyKey: `run-1:${seq}:llm_call`, input: { model: "m" }, output: { text: "x" },
  status: "completed", latencyMs: 500, costUsd: 0.001, createdAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") + seq * 600).toISOString(), ...over,
});
export const approval = (over: Record<string, unknown> = {}) => ({
  id: "ap-1", runId: "run-1", stepId: "s1", toolName: "fs.write", args: { path: "/etc/x" }, reason: "high risk tool",
  status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString(), ...over,
});
