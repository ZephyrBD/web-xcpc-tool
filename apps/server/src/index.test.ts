import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { CONTEXT_PATH, loadConfig } from "./config";
import { createApp } from "./server";
import { MANAGE_API_PREFIX } from "./admin/auth";

describe("index mount wiring", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "index-wiring-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("routes are mounted at the fixed /wxt path, so bare /health 404s", async () => {
    const app = createApp(loadConfig("/nonexistent/settings.json"), { dataDir });
    // mirrors the wrapping done in index.ts
    const serving = new Hono().route(CONTEXT_PATH, app);

    const nested = await serving.request("/wxt/health");
    expect(nested.status).toBe(200);
    expect(await nested.json()).toEqual({ ok: true });

    const bare = await serving.request("/health");
    expect(bare.status).toBe(404);
  });

  test("the manage API login is reached through the /wxt mount with the seeded default account", async () => {
    const app = createApp(
      { ...loadConfig("/nonexistent/settings.json"), jwt: { secret: "index-test-secret", ttlSeconds: 3600 } },
      { dataDir },
    );
    const serving = new Hono().route(CONTEXT_PATH, app);
    const res = await serving.request(`/wxt${MANAGE_API_PREFIX}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("cxtool-admin=");
  });
});
