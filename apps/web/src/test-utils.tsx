import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import { AktorisClient } from "@aktoris/sdk";
import { ApiProvider } from "./lib/api";

class HttpFailure {
  constructor(
    readonly status: number,
    readonly error: string,
  ) {}
}
/** Returned from a route handler to simulate an HTTP error response. */
export const httpError = (status: number, error: string): HttpFailure => new HttpFailure(status, error);

export interface RecordedCall {
  method: string;
  /** Path including the query string. */
  path: string;
  body: unknown;
}
export type RouteHandler = (call: RecordedCall) => unknown;

/**
 * A fetch stub keyed by "METHOD /path". Handlers return the JSON body (or `httpError(...)`); the real SDK, with its
 * response validation, runs on top. Unmatched requests fail with 404 so a missing route is loud.
 */
export function fakeApi(routes: Record<string, RouteHandler>) {
  const calls: RecordedCall[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call: RecordedCall = { method, path: url.pathname + url.search, body };
    calls.push(call);
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: `no route ${method} ${url.pathname}` }), { status: 404 });
    const out = handler(call);
    if (out instanceof HttpFailure) return new Response(JSON.stringify({ error: out.error }), { status: out.status });
    return new Response(JSON.stringify(out ?? null), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { client: new AktorisClient({ baseUrl: "http://t", fetch: fetchStub }), calls };
}

export const renderWithApi = (ui: ReactElement, client: AktorisClient) => render(<ApiProvider client={client}>{ui}</ApiProvider>);

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
export const run = (over: Record<string, unknown> = {}) => ({
  id: "run-1", agentId: "agent-1", agentSlug: "helper", parentRunId: null, parentStepKey: null, threadId: null, status: "completed",
  input: "do it", output: { text: "done" }, error: null, costUsd: 0.0123, tokensIn: 1200, tokensOut: 300,
  startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 2000).toISOString(), ...over,
});
export const step = (seq: number, over: Record<string, unknown> = {}) => ({
  id: `s${seq}`, runId: "run-1", seq, type: "llm_call", idempotencyKey: `run-1:${seq}:llm_call`, input: { model: "claude" }, output: { text: "x" },
  status: "completed", latencyMs: 500, costUsd: 0.001, createdAt: new Date(T0 + seq * 600).toISOString(), ...over,
});
export const approval = (over: Record<string, unknown> = {}) => ({
  id: "ap-1", runId: "run-1", stepId: "s1", toolName: "fs.write", args: { path: "/tmp/x" }, reason: "high-risk tool",
  status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString(), ...over,
});
