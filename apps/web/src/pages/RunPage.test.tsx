import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RunPage } from "./RunPage";
import { approval, fakeApi, httpError, renderWithApi, run, step } from "../test-utils";

const T = (ms: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + ms).toISOString();
const toolStep = (seq: number, over: Record<string, unknown> = {}) =>
  step(seq, { type: "tool_call", idempotencyKey: `run-1:${seq}:tool_call`, input: { name: "fs.write", args: { p: "/a" }, decision: { action: "allow", reason: "ok" } }, output: { result: { text: "wrote", isError: false } }, ...over });

function setup(r: ReturnType<typeof run> & { steps: unknown[] }, extra: Record<string, () => unknown> = {}) {
  return fakeApi({
    "GET /v1/runs/run-1": () => r,
    "GET /v1/runs/run-1/children": () => [],
    "GET /v1/approvals": () => [],
    "GET /v1/runs/run-1/stream": () => new Response("", { status: 200 }),
    ...extra,
  });
}

describe("RunPage", () => {
  it("renders the run summary and a waterfall row per step, labelled by model and tool", async () => {
    const r = { ...run({ costUsd: 0.0234, tokensIn: 1500, tokensOut: 320, startedAt: T(0), endedAt: T(2500), output: { text: "all done" } }), steps: [step(0, { createdAt: T(0) }), toolStep(1, { createdAt: T(100), latencyMs: 900 }), step(2, { createdAt: T(1000) })] };
    const { client } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    expect(await screen.findByRole("heading", { name: "helper" })).toBeTruthy();
    expect(screen.getByText("completed")).toBeTruthy();
    expect(screen.getByText("$0.023")).toBeTruthy();
    expect(screen.getByText("2.50s")).toBeTruthy();
    expect(screen.getByText("1.5k")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Step 0: chat claude" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Step 1: fs.write" })).toBeTruthy();
    expect(screen.getByText(/all done/)).toBeTruthy();
  });

  it("expands a step to show its input and output", async () => {
    const r = { ...run({ startedAt: T(0), endedAt: T(10) }), steps: [toolStep(0, { createdAt: T(0) })] };
    const { client } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    const row = await screen.findByRole("button", { name: "Step 0: fs.write" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText(/"p": "\/a"/).length).toBeGreaterThan(0);
    expect(screen.getByText(/wrote/)).toBeTruthy();
    await userEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
  });

  it("flags a held call and offers Approve/Reject inline while the run waits", async () => {
    const held = toolStep(1, { status: "pending", output: null, input: { name: "fs.write", args: {}, decision: { action: "hold", reason: "high risk" } }, createdAt: T(100) });
    const r = { ...run({ status: "waiting_approval", startedAt: T(0) }), steps: [step(0, { createdAt: T(0) }), held] };
    const { client, calls } = setup(r, {
      "GET /v1/approvals": () => [approval({ runId: "run-1" }), approval({ id: "other", runId: "elsewhere" })],
      "POST /v1/approvals/ap-1/approve": () => approval({ status: "approved" }),
    });
    renderWithApi(<RunPage id="run-1" />, client);
    expect((await screen.findAllByText("needs approval")).length).toBe(2); // run status + the card
    const card = await screen.findByRole("article", { name: "Approval for fs.write" });
    expect(screen.getAllByRole("article")).toHaveLength(1); // other runs' approvals are not shown here
    expect(screen.getByText("hold")).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: "Approve" }));
    expect(calls.some((c) => c.path === "/v1/approvals/ap-1/approve")).toBe(true);
  });

  it("shows a failed run's error and marks the failing step", async () => {
    const r = { ...run({ status: "failed", error: "max turns exceeded (10)", startedAt: T(0), endedAt: T(5) }), steps: [toolStep(0, { output: { result: { text: "Error: nope", isError: true } }, createdAt: T(0) })] };
    const { client } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    expect((await screen.findByRole("alert")).textContent).toMatch(/max turns exceeded/);
    expect(screen.getByText("failed")).toBeTruthy();
  });

  it("lists sub-agent runs with links", async () => {
    const r = { ...run({ startedAt: T(0), endedAt: T(5) }), steps: [] };
    const { client } = setup(r, { "GET /v1/runs/run-1/children": () => [run({ id: "child-1", agentSlug: "researcher", input: "dig into X", parentRunId: "run-1", costUsd: 0.5 })] });
    renderWithApi(<RunPage id="run-1" />, client);
    const link = (await screen.findByText("researcher")).closest("a");
    expect(link?.getAttribute("href")).toBe("#/runs/child-1");
    expect(screen.getByText("dig into X")).toBeTruthy();
  });

  it("links a sub-agent run back to its parent", async () => {
    const r = { ...run({ parentRunId: "parent-9", startedAt: T(0), endedAt: T(5) }), steps: [] };
    const { client } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    expect((await screen.findByText("↑ sub-agent of parent-9")).closest("a")?.getAttribute("href")).toBe("#/runs/parent-9");
  });

  it("opens the fork dialog", async () => {
    const r = { ...run({ startedAt: T(0), endedAt: T(5) }), steps: [step(0, { createdAt: T(0) })] };
    const { client } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    await userEvent.click(await screen.findByRole("button", { name: /Fork/ }));
    expect(screen.getByRole("dialog", { name: /Fork/ })).toBeTruthy();
  });

  it("explains an empty journal and an unknown run", async () => {
    const empty = setup({ ...run({ status: "queued" }), steps: [] });
    renderWithApi(<RunPage id="run-1" />, empty.client);
    expect(await screen.findByText("No steps recorded yet.")).toBeTruthy();
  });

  it("shows a not-found error with a way back", async () => {
    const { client } = fakeApi({ "GET /v1/runs/ghost": () => httpError(404, "not_found"), "GET /v1/runs/ghost/children": () => [], "GET /v1/approvals": () => [], "GET /v1/runs/ghost/stream": () => httpError(404, "not_found") });
    renderWithApi(<RunPage id="ghost" />, client);
    expect((await screen.findByRole("alert")).textContent).toMatch(/not_found/);
    expect(screen.getByRole("link", { name: /All runs/ })).toBeTruthy();
  });

  it("does not open a live stream for a finished run", async () => {
    const r = { ...run({ startedAt: T(0), endedAt: T(5) }), steps: [step(0, { createdAt: T(0) })] };
    const { client, calls } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    await screen.findByRole("heading", { name: "helper" });
    expect(calls.some((c) => c.path.endsWith("/stream"))).toBe(false);
  });

  it("opens a live stream for a running run", async () => {
    const r = { ...run({ status: "running", startedAt: T(0) }), steps: [step(0, { createdAt: T(0) })] };
    const { client, calls } = setup(r);
    renderWithApi(<RunPage id="run-1" />, client);
    await screen.findByRole("heading", { name: "helper" });
    await new Promise((res) => setTimeout(res, 30));
    expect(calls.some((c) => c.path.endsWith("/stream"))).toBe(true);
  });
});
