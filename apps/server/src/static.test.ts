import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteDb } from "@aktoris/db";
import { MockModelProvider } from "@aktoris/model-router";
import { buildApp } from "./app";
import { RunExecutor } from "./executor";

function make(webRoot?: string) {
  const db = createSqliteDb(":memory:");
  const executor = new RunExecutor({ db, provider: new MockModelProvider([]) });
  return buildApp({ db, executor, webRoot });
}
function site() {
  const dir = mkdtempSync(join(tmpdir(), "aktoris-web-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Aktoris</title><div id=root></div>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
  writeFileSync(join(tmpdir(), "aktoris-secret.txt"), "top secret");
  return dir;
}

describe("dashboard hosting", () => {
  it("serves index.html at / and assets by path", async () => {
    const app = make(site());
    const root = await app.inject({ method: "GET", url: "/" });
    expect(root.statusCode).toBe(200);
    expect(root.headers["content-type"]).toMatch(/text\/html/);
    expect(root.body).toContain("Aktoris");
    const js = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toMatch(/javascript/);
  });

  it("falls back to index.html for client-side routes (browser navigation) but not for missing assets or API paths", async () => {
    const app = make(site());
    const nav = await app.inject({ method: "GET", url: "/runs/abc", headers: { accept: "text/html,application/xhtml+xml" } });
    expect(nav.statusCode).toBe(200);
    expect(nav.body).toContain('id=root');
    expect((await app.inject({ method: "GET", url: "/assets/missing.js", headers: { accept: "*/*" } })).statusCode).toBe(404);
    const api = await app.inject({ method: "GET", url: "/v1/nope", headers: { accept: "text/html" } });
    expect(api.statusCode).toBe(404);
    expect(api.headers["content-type"]).toMatch(/json/);
  });

  it("does not serve files outside the web root", async () => {
    const app = make(site());
    for (const url of ["/../aktoris-secret.txt", "/%2e%2e/aktoris-secret.txt", "/assets/../../aktoris-secret.txt"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.body).not.toContain("top secret");
    }
  });

  it("leaves the API untouched when hosting is enabled, and is absent when not configured", async () => {
    const hosted = make(site());
    expect((await hosted.inject({ method: "GET", url: "/v1/runs" })).json()).toEqual([]);
    const bare = make();
    expect((await bare.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
  });
});
