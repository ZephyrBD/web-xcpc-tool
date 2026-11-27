import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadConfig, CONTEXT_PATH, type Config } from "../config";
import { initLogger } from "../log/logger";
import { ManagerStore } from "../managers/store";
import { createApp } from "../server";
import { GatewayAudit } from "./audit";
import { GATEWAY_TIMEOUT_MS, gatewayTokenOf, gatewayUpstreamPath, gatewayUpstreamTarget, handleGateway } from "./gateway";

/** A live-looking config; only the DOMjudge block matters to the gateway. */
function makeCfg(domjudge: Partial<Config["domjudge"]> = {}): Config {
  return {
    ...loadConfig("/nonexistent/settings.json"),
    jwt: { secret: "gateway-test-secret", ttlSeconds: 3600 },
    domjudge: {
      baseUrl: "http://dj.example",
      adminUser: "admin",
      adminPassword: "pass",
      timeoutSeconds: 10,
      ...domjudge,
    },
  };
}

const BASIC = "Basic " + Buffer.from("admin:pass").toString("base64");

describe("gateway path shape", () => {
  test("both path shapes reach api/v4 once", () => {
    expect(gatewayUpstreamPath("/api/v4/contests")).toBe("/contests");
    expect(gatewayUpstreamPath("/contests")).toBe("/contests");
    expect(gatewayUpstreamPath("api/v4/contests")).toBe("/contests");
    expect(gatewayUpstreamPath("/api/v4")).toBe("/");
    expect(gatewayUpstreamPath("")).toBe("/");
    expect(gatewayUpstreamPath("/api/v4/contests/3/balloons")).toBe("/contests/3/balloons");
  });

  test("the timeout constant is a positive, finite bound", () => {
    expect(Number.isFinite(GATEWAY_TIMEOUT_MS)).toBe(true);
    expect(GATEWAY_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

describe("handleGateway", () => {
  let dataDir: string;
  let managers: ManagerStore;
  let audit: GatewayAudit;
  /** Plaintext token of the `mod` manager created for each test. */
  let token: string;

  type Captured = { url: string; init: RequestInit };
  const calls: Captured[] = [];
  let respond: (url: string, init: RequestInit) => Response | Promise<Response>;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "gateway-test-"));
    managers = new ManagerStore(join(dataDir, "managers.json"));
    const created = managers.create({ username: "mod", password: "mod-pass", role: "org", orgIds: [] });
    if (!created.ok) throw new Error(`manager create failed: ${created.reason}`);
    token = created.token;
    audit = new GatewayAudit(join(dataDir, "gateway-audit.json"));
    calls.length = 0;
    respond = () => new Response("upstream-ok", { status: 200, headers: { "content-type": "text/plain" } });
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** The exact route `registerFallbacks` mounts: `/` + manager + token + rest. */
  const app = (cfg: Config = makeCfg()) => {
    const a = new Hono();
    a.all("/:manager/:token/*", (c) =>
      handleGateway(c, {
        managers: () => managers,
        cfg: () => cfg,
        audit,
        fetchImpl: (async (input, init) => {
          const url = String(input);
          calls.push({ url, init: init ?? {} });
          return respond(url, init ?? {});
        }) as typeof fetch,
        ipOf: () => "10.0.0.9",
      }),
    );
    return a;
  };

  test("a bare /{manager}/{token} reaches the api root instead of blowing up", async () => {
    const res = await app().request(`/mod/${token}`);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://dj.example/api/v4/");

    calls.length = 0;
    const trailing = await app().request(`/mod/${token}/`);
    expect(trailing.status).toBe(200);
    expect(calls[0].url).toBe("http://dj.example/api/v4/");
  });

  test("the remainder is still found when the app is mounted under /wxt", async () => {
    // Production mounts createApp's Hono under CONTEXT_PATH (index.ts), where
    // c.req.url still carries the prefix; appPath() subtracts it exactly once.
    const outer = new Hono().route(CONTEXT_PATH, app());
    const res = await outer.request(`${CONTEXT_PATH}/mod/${token}/api/v4/contests/3`);
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe("http://dj.example/api/v4/contests/3");

    calls.length = 0;
    await outer.request(`${CONTEXT_PATH}/mod/${token}`);
    expect(calls[0].url).toBe("http://dj.example/api/v4/");
  });

  test("forwards method, body, query and status verbatim", async () => {
    respond = (url) =>
      url.endsWith("/done?x=1")
        ? new Response("created", { status: 201, headers: { "content-type": "text/plain" } })
        : new Response("nope", { status: 500 });

    const res = await app().request(`/mod/${token}/api/v4/contests/3/balloons/7/done?x=1`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "payload",
    });

    expect(res.status).toBe(201);
    expect(await res.text()).toBe("created");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://dj.example/api/v4/contests/3/balloons/7/done?x=1");
    expect(calls[0].init.method).toBe("POST");
    expect(await new Response(calls[0].init.body ?? null).text()).toBe("payload");
    expect(calls[0].init.redirect).toBe("manual");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  test("upstream credentials are injected and the caller's are dropped", async () => {
    respond = () =>
      new Response("hello", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-encoding": "gzip",
          connection: "keep-alive",
          "x-upstream": "kept",
        },
      });

    const req = new Request(`http://localhost/mod/${token}/api/v4/contests`, {
      headers: {
        authorization: "Bearer caller-token",
        cookie: "token=caller-token; session=xyz",
        host: "evil.example",
        "content-length": "999",
        "x-forwarded-for": "203.0.113.7",
        "x-real-ip": "203.0.113.7",
        "x-custom": "kept",
      },
    });
    const res = await app().fetch(req);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    const sent = new Headers(calls[0].init.headers);
    expect(sent.get("authorization")).toBe(BASIC);
    expect(sent.get("cookie")).toBeNull();
    expect(sent.get("host")).toBeNull();
    expect(sent.get("content-length")).toBeNull();
    // A caller cannot write its own IP into upstream records through the gateway.
    expect(sent.get("x-forwarded-for")).toBeNull();
    expect(sent.get("x-real-ip")).toBeNull();
    expect(sent.get("x-custom")).toBe("kept");
    // The body is already decompressed, so these would misdescribe it.
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("connection")).toBeNull();
    expect(res.headers.get("x-upstream")).toBe("kept");
  });

  test("an unknown manager, a disabled manager and a stale token all answer 401 with the same body", async () => {
    const off = managers.create({ username: "off", password: "off-pass", role: "org", orgIds: [] });
    if (!off.ok) throw new Error("off create failed");
    managers.update("off", { enabled: false });
    const stale = token;
    managers.resetToken("mod");

    const attempts: Array<[string, string]> = [
      ["nope", token],
      ["off", off.token],
      ["mod", stale],
      // valid token, wrong manager segment
      ["nope", token],
    ];
    for (const [manager, candidate] of attempts) {
      const res = await app().request(`/${manager}/${candidate}/api/v4/contests`);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('{"error":"unauthorized"}');
    }
    // Nothing reached upstream, and every attempt is audited.
    expect(calls).toHaveLength(0);
    expect(audit.list()).toHaveLength(attempts.length);
    expect(audit.list().every((row) => row.status === 401)).toBe(true);
  });

  test("each call appends one audit row with the manager name and upstream status", async () => {
    respond = () => new Response("ok", { status: 200 });
    await app().request(`/mod/${token}/api/v4/contests?limit=5`);
    respond = () => new Response("boom", { status: 500 });
    await app().request(`/mod/${token}/contests/3/balloons`);

    const rows = audit.list();
    expect(rows).toHaveLength(2);
    // Newest first.
    expect(rows[0]).toMatchObject({
      manager: "mod",
      method: "GET",
      path: "/contests/3/balloons",
      status: 500,
      ip: "10.0.0.9",
    });
    expect(rows[1]).toMatchObject({ manager: "mod", status: 200, path: "/contests?limit=5" });
    expect(new Date(rows[0].at).toString()).not.toBe("Invalid Date");
  });

  test("a token in the query string is redacted from the audit file, other parameters kept", async () => {
    respond = () => new Response("ok", { status: 200 });
    const res = await app().request(`/mod/${token}/api/v4/contests?token=${token}&cid=c1`);
    expect(res.status).toBe(200);
    // Upstream still receives the query verbatim; only the audit copy is redacted.
    expect(calls[0].url).toBe(`http://dj.example/api/v4/contests?token=${token}&cid=c1`);

    const raw = readFileSync(join(dataDir, "gateway-audit.json"), "utf8");
    expect(raw).not.toContain(token);
    expect(raw).toContain("cid=c1");
    expect(audit.list()[0].path).toBe("/contests?token=<识别Token>&cid=c1");
  });

  test("redaction covers every token candidate, not only the URL segment", async () => {
    respond = () => new Response("ok", { status: 200 });
    // Wrong URL segment, real token in Authorization, repeated in the query.
    const res = await app().request(`/mod/not-the-token/api/v4/contests?token=${token}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(readFileSync(join(dataDir, "gateway-audit.json"), "utf8")).not.toContain(token);
  });

  test("a 401 whose URL segment holds the token keeps it out of the audit file", async () => {
    const stale = token;
    managers.resetToken("mod");
    const res = await app().request(`/mod/${stale}/api/v4/contests?token=${stale}&cid=c1`);
    expect(res.status).toBe(401);

    const raw = readFileSync(join(dataDir, "gateway-audit.json"), "utf8");
    expect(raw).not.toContain(stale);
    expect(audit.list()[0]).toMatchObject({
      status: 401,
      path: "/contests?token=<识别Token>&cid=c1",
    });
  });

  test("a failed audit write is logged with the file name and the error, never the row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gateway-audit-warn-"));
    const logPath = join(dir, "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      audit.append = () => {
        throw new Error("EPERM: rename failed");
      };
      respond = () => new Response("ok", { status: 200 });
      const res = await app().request(`/mod/${token}/contests?marker=row-content-xyz`);
      // A failed audit write must not turn a proxied call into an error…
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      // …but it must not disappear silently either.
      const logText = readFileSync(logPath, "utf8");
      expect(logText).toContain("gateway-audit.json");
      expect(logText).toContain("EPERM: rename failed");
      expect(logText).not.toContain("row-content-xyz");
    } finally {
      initLogger({ logFilePath: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an upstream failure answers 502 and is audited too", async () => {
    respond = () => {
      throw new Error("connection refused");
    };
    const res = await app().request(`/mod/${token}/contests`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream error" });
    expect(audit.list()[0]).toMatchObject({ manager: "mod", status: 502, path: "/contests" });
  });

  test("the upstream failure log line carries the redacted URL, never the token", async () => {
    // The audit row is redacted, but the log line prints the upstream URL, so a
    // token repeated in the query string would leak there instead.
    const dir = mkdtempSync(join(tmpdir(), "gateway-url-log-"));
    const logPath = join(dir, "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      respond = () => {
        throw new Error("connection refused");
      };
      const res = await app().request(`/mod/${token}/contests?token=${token}&cid=c1`);
      expect(res.status).toBe(502);
      const logText = readFileSync(logPath, "utf8");
      expect(logText).toContain("上游请求失败");
      expect(logText).toContain("/contests?token=<识别Token>&cid=c1");
      expect(logText).not.toContain(token);
    } finally {
      initLogger({ logFilePath: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a caller abort releases upstream at once and is audited as 499, not a 502", async () => {
    // The mock upstream answers only when its signal aborts, so nothing here
    // waits on the real 30 s deadline: only the caller's signal can finish it.
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    respond = (_url, init) => {
      const signal = init.signal as AbortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      markStarted();
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    };

    const caller = new AbortController();
    const pending = app().request(`/mod/${token}/api/v4/contests`, { signal: caller.signal });
    await started;
    caller.abort();

    // The dead response is simply dropped: no throw, no unhandled rejection.
    const res = await pending;
    expect(res.status).toBe(499);
    // The combined signal really was handed to the upstream fetch.
    expect(calls[0].init.signal?.aborted).toBe(true);

    // The call happened, so it is audited — as a caller abort, not an upstream error.
    const rows = audit.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ manager: "mod", method: "GET", path: "/contests", status: 499 });
  });

  test("the token may come from Authorization when the URL segment is wrong", async () => {
    for (const authorization of [`Bearer ${token}`, token]) {
      calls.length = 0;
      const res = await app().request(`/mod/not-the-token/api/v4/contests`, {
        headers: { authorization },
      });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("http://dj.example/api/v4/contests");
    }
  });

  test("the token may come from Cookie when neither URL segment nor Authorization match", async () => {
    // xcpc-tools sends the bare token as the whole Cookie value; the named form
    // is what a browser/hand-written client would use.
    for (const cookie of [`token=${token}`, `other=1; token=${token}`, token]) {
      calls.length = 0;
      const res = await app().request(`/mod/nope/api/v4/contests`, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
    }
  });

  test("gatewayTokenOf prefers the URL segment, then Authorization, then Cookie", async () => {
    const a = new Hono();
    a.get("/:manager/:token/*", (c) => c.text(gatewayTokenOf(c, c.req.param("token") ?? "")));
    const urlSegment = await a.request(`/m/segment/api/v4`, {
      headers: { authorization: `Bearer header-token`, cookie: "token=cookie-token" },
    });
    expect(await urlSegment.text()).toBe("segment");

    const fromHeader = await a.request(`/m/%20/api/v4`, {
      headers: { authorization: `Bearer header-token`, cookie: "token=cookie-token" },
    });
    expect(await fromHeader.text()).toBe("header-token");

    const fromCookie = await a.request(`/m/%20/api/v4`, { headers: { cookie: "token=cookie-token" } });
    expect(await fromCookie.text()).toBe("cookie-token");
  });

  test("the target stays on the configured host under the API root", () => {
    const cfg = makeCfg();
    // Escapes are refused before any URL is built.
    for (const rest of [
      "/api/v4/../../evil",
      "/../../evil",
      "/%2e%2e/%2e%2e/evil",
      "/%2E%2E/%2E%2E/evil",
      "/api/v4/%2f%2fevil.example/x",
      "/%2e%2e%2f%2e%2e%2fevil",
      "/api/v4/%5c%5cevil.example",
    ]) {
      const target = gatewayUpstreamTarget(cfg, rest, "");
      expect(target.ok).toBe(false);
      if (!target.ok) expect(target.status).toBe(400);
    }

    // Every accepted shape keeps the configured origin and the /api/v4/ root.
    for (const rest of [
      "",
      "/",
      "/api/v4",
      "/api/v4/",
      "/contests",
      "/api/v4/contests/3",
      // A doubled slash is contained; the configured base still owns the host.
      "/api/v4//evil.example/x",
    ]) {
      const target = gatewayUpstreamTarget(cfg, rest, "?x=1");
      expect(target.ok).toBe(true);
      if (target.ok) {
        const parsed = new URL(target.url);
        expect(parsed.origin).toBe("http://dj.example");
        expect(parsed.pathname.startsWith("/api/v4/")).toBe(true);
        expect(parsed.search).toBe("?x=1");
      }
    }

    // A base URL with its own prefix stays in front of the API root.
    const prefixed = gatewayUpstreamTarget(makeCfg({ baseUrl: "http://dj.example/demoweb/" }), "/contests", "");
    expect(prefixed.ok).toBe(true);
    if (prefixed.ok) expect(prefixed.url).toBe("http://dj.example/demoweb/api/v4/contests");

    // No base URL configured is a gateway problem, not a caller problem.
    const unset = gatewayUpstreamTarget(makeCfg({ baseUrl: "" }), "/contests", "");
    expect(unset.ok).toBe(false);
    if (!unset.ok) expect(unset.status).toBe(502);
  });

  test("a request cannot escape the DOMjudge API root", async () => {
    for (const path of [
      `/mod/${token}/api/v4/%2f%2fevil.example/x`,
      `/mod/${token}/%2e%2e%2f%2e%2e%2fevil`,
      `/mod/${token}/api/v4/%5c%5cevil.example`,
    ]) {
      calls.length = 0;
      const res = await app().request(path);
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    }

    // A literal ".." is collapsed by the URL parser before Hono sees the
    // request; whatever remains still targets the configured host under
    // /api/v4/ — never another origin.
    calls.length = 0;
    await app().request(`/mod/${token}/api/v4/../../evil`);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith("http://dj.example/api/v4/")).toBe(true);
  });
});

describe("GatewayAudit", () => {
  test("keeps the newest rows up to the cap and clears on demand", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "gateway-audit-"));
    try {
      const audit = new GatewayAudit(join(dataDir, "gateway-audit.json"), 3);
      for (let i = 0; i < 5; i++) {
        audit.append({
          manager: "mod",
          method: "GET",
          path: `/p${i}`,
          status: 200,
          at: new Date(2026, 0, 1, 0, 0, i).toISOString(),
          ip: null,
        });
      }
      expect(audit.list().map((row) => row.path)).toEqual(["/p4", "/p3", "/p2"]);
      audit.clear();
      expect(audit.list()).toEqual([]);
      expect(audit.store.load()).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("the default cap keeps the newest 500 rows, newest first", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "gateway-audit-cap-"));
    try {
      const audit = new GatewayAudit(join(dataDir, "gateway-audit.json"));
      for (let i = 0; i < 501; i++) {
        audit.append({
          manager: "mod",
          method: "GET",
          path: `/p${i}`,
          status: 200,
          at: new Date(2026, 0, 1, 0, 0, 0).toISOString(),
          ip: null,
        });
      }
      const rows = audit.list();
      expect(rows).toHaveLength(500);
      expect(rows[0].path).toBe("/p500");
      expect(rows[499].path).toBe("/p1");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("createApp registration order", () => {
  let dataDir: string;
  let managers: ManagerStore;
  let token: string;
  let cfg: Config;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "gateway-order-"));
    managers = new ManagerStore(join(dataDir, "managers.json"));
    const created = managers.create({ username: "mod", password: "mod-pass", role: "org", orgIds: [] });
    if (!created.ok) throw new Error(`manager create failed: ${created.reason}`);
    token = created.token;
    cfg = makeCfg();
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("team pages, manage API and the manage 404 fallback all win over the gateway", async () => {
    const app = createApp(cfg, { dataDir, managers });

    const verify = await app.request("/public/verify");
    expect(verify.status).toBe(200);
    expect(verify.headers.get("content-type")).toContain("text/html");

    // No route of its own: the /manage/* fallback answers before the gateway.
    const typo = await app.request("/manage/nope/deep");
    expect(typo.status).toBe(404);

    // A real API path is still handled by requireAdmin, not swallowed by the fallback.
    const api = await app.request("/manage/api/v2/teams");
    expect(api.status).toBe(401);

    // The login route sits above the auth middleware and the fallbacks.
    const login = await app.request("/manage/api/v2/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(login.status).not.toBe(404);
    expect(login.headers.get("content-type")).toContain("application/json");

    // The super account is literally named `admin`, so this URL shape must work.
    const gw = await app.request(`/admin/${token}/api/v4/contests`);
    expect(gw.status).toBe(401);
    expect(await gw.json()).toEqual({ error: "unauthorized" });
  });

  test("a manager literally named admin is reachable through the gateway", async () => {
    const created = managers.create({ username: "admin", password: "admin-pass", role: "super", orgIds: [] });
    if (!created.ok) throw new Error(`admin create failed: ${created.reason}`);
    const upstream = Bun.serve({
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    try {
      const app = createApp(makeCfg({ baseUrl: `http://127.0.0.1:${upstream.port}` }), {
        dataDir,
        managers,
      });
      const res = await app.request(`/admin/${created.token}/api/v4/contests`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      upstream.stop(true);
    }
  });

  test("createApp forwards a valid token to the configured DOMjudge base and audits it", async () => {
    const seen: string[] = [];
    const upstream = Bun.serve({
      port: 0,
      fetch: (req) => {
        seen.push(req.headers.get("authorization") ?? "");
        return Response.json({ from: new URL(req.url).pathname });
      },
    });
    try {
      const app = createApp(makeCfg({ baseUrl: `http://127.0.0.1:${upstream.port}` }), {
        dataDir,
        managers,
      });
      const res = await app.request(`/mod/${token}/api/v4/contests`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ from: "/api/v4/contests" });
      expect(seen).toEqual([BASIC]);

      // The default audit store lives under dataDir, like every other store.
      const audit = new GatewayAudit(join(dataDir, "gateway-audit.json"));
      expect(audit.list()[0]).toMatchObject({ manager: "mod", status: 200, path: "/contests" });
    } finally {
      upstream.stop(true);
    }
  });
});
