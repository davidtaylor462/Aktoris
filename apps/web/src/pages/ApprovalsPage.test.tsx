import { describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApprovalsPage } from "./ApprovalsPage";
import { approval, fakeApi, httpError, renderWithApi } from "../test-utils";

describe("ApprovalsPage", () => {
  it("shows an empty state when nothing is pending", async () => {
    const { client } = fakeApi({ "GET /v1/approvals": () => [] });
    renderWithApi(<ApprovalsPage />, client);
    expect(await screen.findByText("Nothing waiting")).toBeTruthy();
  });

  it("lists held calls with their arguments and reason", async () => {
    const { client } = fakeApi({ "GET /v1/approvals": () => [approval()] });
    renderWithApi(<ApprovalsPage />, client);
    expect(await screen.findByText("fs.write")).toBeTruthy();
    expect(screen.getByText("high-risk tool")).toBeTruthy();
    expect(screen.getByText(/"path": "\/tmp\/x"/)).toBeTruthy();
  });

  it("approves through the API as 'dashboard' and refreshes the list", async () => {
    let pending = [approval()];
    const { client, calls } = fakeApi({
      "GET /v1/approvals": () => pending,
      "POST /v1/approvals/ap-1/approve": () => ((pending = []), approval({ status: "approved", decidedBy: "dashboard" })),
    });
    renderWithApi(<ApprovalsPage />, client);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText("Nothing waiting")).toBeTruthy());
    expect(calls.find((c) => c.path.endsWith("/approve"))?.body).toEqual({ decidedBy: "dashboard" });
  });

  it("rejects through the API", async () => {
    const { client, calls } = fakeApi({
      "GET /v1/approvals": () => [approval()],
      "POST /v1/approvals/ap-1/reject": () => approval({ status: "rejected" }),
    });
    renderWithApi(<ApprovalsPage />, client);
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/reject"))).toBe(true));
  });

  it("treats 'already decided' as a refresh, not an error", async () => {
    let pending = [approval()];
    const { client } = fakeApi({
      "GET /v1/approvals": () => pending,
      "POST /v1/approvals/ap-1/approve": () => ((pending = []), httpError(409, "already_decided")),
    });
    renderWithApi(<ApprovalsPage />, client);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText("Nothing waiting")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces a failed decision and re-enables the buttons", async () => {
    const { client } = fakeApi({
      "GET /v1/approvals": () => [approval()],
      "POST /v1/approvals/ap-1/approve": () => httpError(500, "boom"),
    });
    renderWithApi(<ApprovalsPage />, client);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/boom/);
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a load error with retry when the server is unreachable", async () => {
    const { client } = fakeApi({ "GET /v1/approvals": () => httpError(500, "server down") });
    renderWithApi(<ApprovalsPage />, client);
    expect((await screen.findByRole("alert")).textContent).toMatch(/server down/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("shows decided approvals under History", async () => {
    const { client } = fakeApi({
      "GET /v1/approvals": (c) => (c.path.includes("status=pending") ? [] : [approval({ status: "approved", decidedBy: "alice", decidedAt: new Date().toISOString() })]),
    });
    renderWithApi(<ApprovalsPage />, client);
    await userEvent.click(await screen.findByRole("tab", { name: /history/i }));
    expect(await screen.findByText(/by alice/)).toBeTruthy();
  });
});
