import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RunsPage } from "./RunsPage";
import { UsagePage } from "./UsagePage";
import { fakeApi, httpError, renderWithApi, run } from "../test-utils";

const T = "2026-01-01T00:00:00.000Z";

describe("RunsPage", () => {
  it("lists runs with agent, status, cost and a link to the inspector", async () => {
    const { client } = fakeApi({ "GET /v1/runs": () => [run({ id: "abc", status: "waiting_approval", costUsd: 0.5, tokensIn: 900, tokensOut: 300, startedAt: T, input: "summarise the report" })] });
    renderWithApi(<RunsPage />, client);
    const row = (await screen.findByText("helper")).closest("tr")!;
    expect(within(row).getByText("needs approval")).toBeTruthy();
    expect(within(row).getByText("$0.500")).toBeTruthy();
    expect(within(row).getByText("1.2k")).toBeTruthy();
    expect(within(row).getByText("summarise the report")).toBeTruthy();
    expect(within(row).getByRole("link").getAttribute("href")).toBe("#/runs/abc");
  });

  it("sends the chosen status filter and sub-run toggle to the server", async () => {
    const { client, calls } = fakeApi({ "GET /v1/runs": () => [] });
    renderWithApi(<RunsPage />, client);
    expect(await screen.findByText("No runs yet")).toBeTruthy();
    expect(calls.at(-1)!.path).toBe("/v1/runs?limit=100&topLevel=true");
    await userEvent.click(screen.getByRole("button", { name: "Needs approval" }));
    expect(await screen.findByText("No runs match this filter")).toBeTruthy();
    expect(calls.at(-1)!.path).toContain("status=waiting_approval");
    await userEvent.click(screen.getByRole("checkbox", { name: /sub-agent/ }));
    await screen.findByText("No runs match this filter");
    expect(calls.at(-1)!.path).not.toContain("topLevel");
  });

  it("falls back to a short agent id and survives a null agent slug, array input, and no start time", async () => {
    const { client } = fakeApi({ "GET /v1/runs": () => [run({ id: "x", agentSlug: null, agentId: "1234567890", input: { a: [1, 2] }, startedAt: null })] });
    renderWithApi(<RunsPage />, client);
    expect(await screen.findByText("12345678")).toBeTruthy();
    expect(screen.getByText('{"a":[1,2]}')).toBeTruthy();
  });

  it("reports an unreachable server", async () => {
    const { client } = fakeApi({ "GET /v1/runs": () => httpError(500, "db locked") });
    renderWithApi(<RunsPage />, client);
    expect((await screen.findByRole("alert")).textContent).toMatch(/db locked/);
  });
});

const stats = {
  totals: { runs: 3, costUsd: 0.75, tokensIn: 2000, tokensOut: 500 },
  byDay: [
    { day: "2026-01-01", runs: 1, costUsd: 0.25, tokensIn: 800, tokensOut: 200 },
    { day: "2026-01-02", runs: 2, costUsd: 0.5, tokensIn: 1200, tokensOut: 300 },
  ],
  byAgent: [{ agent: "helper", runs: 3, costUsd: 0.75, tokensIn: 2000, tokensOut: 500 }],
  byStatus: { completed: 2, failed: 1 },
};

describe("UsagePage", () => {
  it("shows totals and accessible charts", async () => {
    const { client } = fakeApi({ "GET /v1/stats": () => stats });
    renderWithApi(<UsagePage />, client);
    expect((await screen.findAllByText("$0.750")).length).toBeGreaterThan(0); // total + the agent's share
    expect(screen.getAllByText("2.0k").length).toBeGreaterThan(0); // tokens-in stat (and the chart axis)
    expect(screen.getByRole("img", { name: /Cost per day/ })).toBeTruthy();
    expect(screen.getByRole("img", { name: /Tokens per day/ })).toBeTruthy();
    expect(screen.getByText("helper")).toBeTruthy();
    expect(screen.getByText("failed")).toBeTruthy();
  });

  it("requests the selected range", async () => {
    const { client, calls } = fakeApi({ "GET /v1/stats": () => stats });
    renderWithApi(<UsagePage />, client);
    await screen.findAllByText("$0.750");
    expect(calls.at(-1)!.path).toBe("/v1/stats?days=30");
    await userEvent.click(screen.getByRole("button", { name: "7d" }));
    await screen.findAllByText("$0.750");
    expect(calls.at(-1)!.path).toBe("/v1/stats?days=7");
  });

  it("shows an empty state with no runs, and a note when the range has none", async () => {
    const empty = fakeApi({ "GET /v1/stats": () => ({ ...stats, totals: { runs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 }, byDay: [], byAgent: [], byStatus: {} }) });
    renderWithApi(<UsagePage />, empty.client);
    expect(await screen.findByText("No usage yet")).toBeTruthy();
  });

  it("explains a range with no activity", async () => {
    const { client } = fakeApi({ "GET /v1/stats": () => ({ ...stats, byDay: [] }) });
    renderWithApi(<UsagePage />, client);
    expect((await screen.findAllByText(/No runs in the last 30 days/)).length).toBe(2);
  });
});
