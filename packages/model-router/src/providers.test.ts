import { describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "@aktoris/core";
import {
  MockModelProvider,
  ProviderError,
  createAnthropicProvider,
  createOpenAICompatProvider,
  createRouter,
} from "./index";

const req: ModelRequest = {
  model: "claude-sonnet-5-5",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
};
const resp = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 1, tokensOut: 2 }, costUsd: 0 });

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url);
    seen.init = init;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("MockModelProvider", () => {
  it("returns scripted responses in order and records calls", async () => {
    const m = new MockModelProvider([resp("a"), resp("b")]);
    expect((await m.complete(req)).text).toBe("a");
    expect((await m.complete(req)).text).toBe("b");
    expect(m.calls).toHaveLength(2);
  });
  it("throws scripted errors and on exhaustion", async () => {
    const m = new MockModelProvider([new Error("boom")]);
    await expect(m.complete(req)).rejects.toThrow("boom");
    await expect(m.complete(req)).rejects.toThrow(/exhausted/);
  });
});

describe("Anthropic provider", () => {
  it("maps request and response", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const p = createAnthropicProvider({
      apiKey: "k",
      fetch: fakeFetch(200, { content: [{ type: "text", text: "yo" }], usage: { input_tokens: 10, output_tokens: 4 } }, seen),
    });
    const out = await p.complete(req);
    expect(out.text).toBe("yo");
    expect(out.usage).toEqual({ tokensIn: 10, tokensOut: 4 });
    expect(seen.url).toBe("https://api.anthropic.com/v1/messages");
    const headers = seen.init?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("k");
    const body = JSON.parse(String(seen.init?.body));
    expect(body.system).toBe("sys");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });
  it("raises ProviderError carrying status on 429", async () => {
    const p = createAnthropicProvider({ apiKey: "k", fetch: fakeFetch(429, { error: "slow" }) });
    await expect(p.complete(req)).rejects.toMatchObject({ name: "ProviderError", status: 429 });
    await expect(p.complete(req)).rejects.toBeInstanceOf(ProviderError);
  });
  it("raises ProviderError on malformed body", async () => {
    const p = createAnthropicProvider({ apiKey: "k", fetch: fakeFetch(200, { nope: true }) });
    await expect(p.complete(req)).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("OpenAI-compatible provider", () => {
  it("maps chat/completions", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const p = createOpenAICompatProvider({
      baseUrl: "http://localhost:11434/v1/",
      fetch: fakeFetch(200, { choices: [{ message: { content: "hey" } }], usage: { prompt_tokens: 3, completion_tokens: 5 } }, seen),
    });
    const out = await p.complete(req);
    expect(out.text).toBe("hey");
    expect(out.usage).toEqual({ tokensIn: 3, tokensOut: 5 });
    expect(seen.url).toBe("http://localhost:11434/v1/chat/completions");
  });
});

describe("router", () => {
  it("gets by name and throws on unknown", () => {
    const m = new MockModelProvider([]);
    const r = createRouter({ mock: m });
    expect(r.get("mock")).toBe(m);
    expect(() => r.get("nope")).toThrow(/unknown provider/);
  });
});

describe("tool calling", () => {
  const tools = [{ name: "fs.read", description: "read", inputSchema: { type: "object" }, riskTier: "low" as const }];
  const convo: ModelRequest = {
    model: "m",
    tools,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fs.read", args: { p: "/a" } }] },
      { role: "tool", toolCallId: "c1", content: "file body" },
    ],
  };

  it("anthropic: sends tools, tool_use and tool_result; parses tool_use", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const p = createAnthropicProvider({
      apiKey: "k",
      fetch: fakeFetch(
        200,
        {
          content: [
            { type: "text", text: "calling" },
            { type: "tool_use", id: "c2", name: "fs__read", input: { p: "/b" } },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        seen,
      ),
    });
    const out = await p.complete(convo);
    const body = JSON.parse(String(seen.init?.body));
    expect(body.tools).toEqual([{ name: "fs__read", description: "read", input_schema: { type: "object" } }]);
    expect(body.messages[1].content).toEqual([{ type: "tool_use", id: "c1", name: "fs__read", input: { p: "/a" } }]);
    expect(body.messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "file body" }] });
    expect(out.toolCalls).toEqual([{ id: "c2", name: "fs.read", args: { p: "/b" } }]);
    expect(out.text).toBe("calling");
  });

  it("openai-compat: sends tools, tool_calls and tool role; parses tool_calls", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const p = createOpenAICompatProvider({
      baseUrl: "http://x/v1",
      fetch: fakeFetch(
        200,
        {
          choices: [{ message: { content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "fs__read", arguments: '{"p":"/b"}' } }] } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        },
        seen,
      ),
    });
    const out = await p.complete(convo);
    const body = JSON.parse(String(seen.init?.body));
    expect(body.tools[0]).toEqual({ type: "function", function: { name: "fs__read", description: "read", parameters: { type: "object" } } });
    expect(body.messages[2].tool_calls[0]).toEqual({ id: "c1", type: "function", function: { name: "fs__read", arguments: '{"p":"/a"}' } });
    expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "file body" });
    expect(out.toolCalls).toEqual([{ id: "c2", name: "fs.read", args: { p: "/b" } }]);
    expect(out.text).toBe("");
  });

  it("openai-compat: malformed tool arguments is a ProviderError", async () => {
    const p = createOpenAICompatProvider({
      baseUrl: "http://x/v1",
      fetch: fakeFetch(200, {
        choices: [{ message: { content: null, tool_calls: [{ id: "c", type: "function", function: { name: "a", arguments: "{oops" } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    });
    await expect(p.complete(convo)).rejects.toBeInstanceOf(ProviderError);
  });
});
