import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadConfig, type Config } from "../config";
import { ManagerStore } from "../managers/store";
import { createApp } from "../server";
import { signAdminToken } from "../auth/token";
import {
  ADMIN_COOKIE,
  MANAGE_API_PREFIX,
  adminAuthHeaders,
  currentManager,
  requireAdmin,
  requirePasswordChangedApi,
  requirePasswordChangedPage,
  requireSuper,
  resolveManager,
  verifyAdminToken,
} from "./auth";

const TESTER = { username: "tester", password: "tester-pass" };
const ORG_MANAGER = { username: "orgman", password: "org-pass" };

const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "admin-test-secret", ttlSeconds: 3600 },
});

/**
 * Two ordinary accounts (a super and an org admin), both with the default
 * `mustChangePassword: false`. Seeding them before createApp also suppresses
 * the admin/admin bootstrap, so a test that needs the default account has to
 * start from an empty data dir.
 */
function seedManagers(dataDir: string): ManagerStore {
  const managers = new ManagerStore(join(dataDir, "managers.json"));
  managers.create({ ...TESTER, role: "super", orgIds: [] });
  managers.create({ ...ORG_MANAGER, role: "org", orgIds: ["o1"] });
  return managers;
}

const login = (app: Hono, body: unknown) =>
  app.request(`${MANAGE_API_PREFIX}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/**
 * The store refuses to disable the only enabled super (anti-lockout), so a
 * test that wants a disabled super needs a second one to keep the account
 * disableable through the normal write path.
 */
const addBackupSuper = (managers: ManagerStore) =>
  managers.create({ username: "backup-super", password: "backup-pass", role: "super", orgIds: [] });

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("manager auth", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "admin-auth-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a fresh store bootstraps admin/admin, which logs in and gets the cookie", async () => {
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const res = await login(app, { username: "admin", password: "admin" });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    const payload = await verifyAdminToken(cfg.jwt.secret, token);
    expect(payload).not.toBeNull();
    expect(payload?.role).toBe("admin");
    expect(payload?.sub).toBe("admin");

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${ADMIN_COOKIE}=${token}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/wxt/");
  });

  test("wrong password and an unknown username get the same 401 body", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const wrong = await login(app, { username: "admin", password: "wrong" });
    const unknown = await login(app, { username: "nobody", password: "wrong" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  test("a disabled manager cannot log in even with the right password", async () => {
    const managers = seedManagers(dataDir);
    addBackupSuper(managers);
    expect(managers.update(TESTER.username, { enabled: false })!.enabled).toBe(false);
    const app = createApp(makeCfg(), { dataDir });
    const res = await login(app, { username: TESTER.username, password: TESTER.password });
    expect(res.status).toBe(401);
  });

  test("a disabled manager's existing token stops working", async () => {
    const managers = seedManagers(dataDir);
    addBackupSuper(managers);
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const token = (await (await login(app, { username: TESTER.username, password: TESTER.password })).json()) as {
      token: string;
    };
    expect((await app.request(`${MANAGE_API_PREFIX}/settings`, { headers: bearer(token.token) })).status).toBe(200);

    expect(managers.update(TESTER.username, { enabled: false })!.enabled).toBe(false);
    const denied = await app.request(`${MANAGE_API_PREFIX}/settings`, { headers: bearer(token.token) });
    expect(denied.status).toBe(401);
  });

  test("the bootstrap admin is blocked from every other API until it changes its password", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const loginRes = await login(app, { username: "admin", password: "admin" });
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };

    // A GET is enough: the flag gate is not about mutating methods.
    const blocked = await app.request(`${MANAGE_API_PREFIX}/settings`, { headers: bearer(token) });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "must-change-password" });

    // Login itself is registered above the middleware, so the flag never
    // blocks signing in (that is how the password can ever be changed). The
    // password-change route sits next to login; the ordering harness above
    // pins that pattern until Task 10 registers the real handler.
    expect((await login(app, { username: "admin", password: "admin" })).status).toBe(200);

  });

  test("a manager without the flag can use the API", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      headers: await adminAuthHeaders(cfg, managers, TESTER.username),
    });
    expect(res.status).toBe(200);
  });

  test("the login cookie authenticates API requests too", async () => {
    seedManagers(dataDir);
    const app = createApp(makeCfg(), { dataDir });
    const loginRes = await login(app, { username: TESTER.username, password: TESTER.password });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie.startsWith(`${ADMIN_COOKIE}=`)).toBe(true);
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  test("routes registered above the middleware stay open, routes below are gated", async () => {
    // Mirrors createApp's fixed registration order: login and password above
    // `app.use`, everything else below. Hono applies `app.use` only to the
    // routes registered after it, so the order is the whole implementation of
    // "changing a password is possible while the flag is set".
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.bootstrapDefault();
    const cfg = makeCfg();
    const app = new Hono();
    app.post(`${MANAGE_API_PREFIX}/login`, () => new Response("login", { status: 200 }));
    app.post(`${MANAGE_API_PREFIX}/password`, () => new Response("password", { status: 200 }));
    app.use(`${MANAGE_API_PREFIX}/*`, requireAdmin(() => managers, () => cfg));
    app.use(`${MANAGE_API_PREFIX}/*`, requirePasswordChangedApi());
    app.get(`${MANAGE_API_PREFIX}/settings`, (c) => c.json({ ok: true }));

    expect((await app.request(`${MANAGE_API_PREFIX}/login`, { method: "POST" })).status).toBe(200);
    const headers = await adminAuthHeaders(cfg, managers);
    expect(
      (await app.request(`${MANAGE_API_PREFIX}/password`, { method: "POST", headers })).status,
    ).toBe(200);
    expect((await app.request(`${MANAGE_API_PREFIX}/settings`, { headers })).status).toBe(403);
  });

  test("requireSuper lets a super through and 403s an org manager", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    // The managers API itself lands in Task 13; this harness pins the
    // middleware's contract at the same path so Task 13 only adds handlers.
    const app = new Hono();
    app.use(`${MANAGE_API_PREFIX}/*`, requireAdmin(() => managers, () => cfg));
    app.use(`${MANAGE_API_PREFIX}/*`, requirePasswordChangedApi());
    app.use(`${MANAGE_API_PREFIX}/managers`, requireSuper(() => managers));
    app.get(`${MANAGE_API_PREFIX}/managers`, (c) => c.json({ managers: [] }));

    const asSuper = await app.request(`${MANAGE_API_PREFIX}/managers`, {
      headers: await adminAuthHeaders(cfg, managers, TESTER.username),
    });
    expect(asSuper.status).toBe(200);
    const asOrg = await app.request(`${MANAGE_API_PREFIX}/managers`, {
      headers: await adminAuthHeaders(cfg, managers, ORG_MANAGER.username),
    });
    expect(asOrg.status).toBe(403);
  });

  test("requirePasswordChangedPage 302s the bootstrap admin to /wxt/manage/password", async () => {
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.bootstrapDefault();
    const cfg = makeCfg();
    // The page routes land in Task 10; the harness pins the page middleware.
    const app = new Hono();
    app.use("/manage/*", requireAdmin(() => managers, () => cfg));
    app.use("/manage/*", requirePasswordChangedPage());
    app.get("/manage/teams", (c) => c.text("teams"));

    const res = await app.request("/manage/teams", { headers: await adminAuthHeaders(cfg, managers) });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("requirePasswordChangedPage passes a manager whose password is already set", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    const app = new Hono();
    app.use("/manage/*", requireAdmin(() => managers, () => cfg));
    app.use("/manage/*", requirePasswordChangedPage());
    app.get("/manage/teams", (c) => c.text("teams"));

    const res = await app.request("/manage/teams", {
      headers: await adminAuthHeaders(cfg, managers, TESTER.username),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("teams");
  });

  test("currentManager throws (500) when no auth middleware ran", async () => {
    const app = new Hono();
    app.get("/unset", (c) => {
      currentManager(c);
      return c.text("unreachable");
    });
    expect((await app.request("/unset")).status).toBe(500);
  });

  test("adminAuthHeaders refuses an unknown manager instead of minting a ghost token", async () => {
    const managers = seedManagers(dataDir);
    await expect(adminAuthHeaders(makeCfg(), managers, "nobody")).rejects.toThrow("unknown manager");
  });

  test("unauthenticated admin routes all return 401", async () => {
    const app = createApp(makeCfg(), {
      dataDir,
      balloonService: {
        list: () => [],
        ack: () => null,
        refresh: () => {},
        pollOnce: async () => 0,
        start: () => {},
        stop: () => {},
      } as never,
      djClient: { getTeams: async () => [], getProblems: async () => [] } as never,
    });
    const cases: Array<[string, RequestInit]> = [
      [`${MANAGE_API_PREFIX}/balloon-tasks`, {}],
      [`${MANAGE_API_PREFIX}/teams`, {}],
      [
        `${MANAGE_API_PREFIX}/teams/bulk`,
        { method: "POST", headers: { "content-type": "application/json" }, body: '{"mode":"full"}' },
      ],
      [`${MANAGE_API_PREFIX}/teams/export`, {}],
      [
        `${MANAGE_API_PREFIX}/teams/t1/reveal`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"password":"x","username":"team1"}',
        },
      ],
      [`${MANAGE_API_PREFIX}/balloon-tasks/t1/ack`, { method: "POST" }],
      [`${MANAGE_API_PREFIX}/events`, {}],
    ];
    for (const [path, init] of cases) {
      const res = await app.request(path, init);
      expect(res.status).toBe(401);
    }
  });

  test("Bearer token grants access to admin routes", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/teams`, {
      headers: await adminAuthHeaders(cfg, managers, TESTER.username),
    });
    expect(res.status).toBe(200);
  });

  test("the removed print-task routes are gone (404 for an authorized admin)", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const headers = await adminAuthHeaders(cfg, managers, TESTER.username);
    const cases: Array<[string, RequestInit]> = [
      [`${MANAGE_API_PREFIX}/print-tasks`, {}],
      [`${MANAGE_API_PREFIX}/print-tasks/t1/ack`, { method: "POST" }],
      [`${MANAGE_API_PREFIX}/print-tasks/t1/pdf`, {}],
      [`${MANAGE_API_PREFIX}/print-tasks/t1/source-html`, {}],
    ];
    for (const [path, init] of cases) {
      const res = await app.request(path, { ...init, headers });
      expect(res.status).toBe(404);
    }
  });

  test("6th failed login within a minute is rate limited with 429", async () => {
    const app = createApp(makeCfg(), { dataDir });
    for (let i = 0; i < 5; i++) {
      const res = await login(app, { username: "admin", password: "wrong" });
      expect(res.status).toBe(401);
    }
    const sixth = await login(app, { username: "admin", password: "wrong" });
    expect(sixth.status).toBe(429);
  });

  test("a successful login still works after unrelated failures (limit counts failures only)", async () => {
    const app = createApp(makeCfg(), { dataDir });
    await login(app, { username: "admin", password: "wrong" });
    await login(app, { username: "admin", password: "wrong" });
    const res = await login(app, { username: "admin", password: "admin" });
    expect(res.status).toBe(200);
  });

  test("SSE events accepts ?token= query param", async () => {
    seedManagers(dataDir);
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const { token } = (await (
      await login(app, { username: TESTER.username, password: TESTER.password })
    ).json()) as {
      token: string;
    };
    const controller = new AbortController();
    const res = await app.request(`${MANAGE_API_PREFIX}/events?token=${encodeURIComponent(token)}`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    controller.abort();
  });

  test("SSE events rejects a bad ?token=", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const controller = new AbortController();
    const res = await app.request(`${MANAGE_API_PREFIX}/events?token=bogus`, { signal: controller.signal });
    expect(res.status).toBe(401);
    controller.abort();
  });

  test("401 applies through a /wxt mount too", async () => {
    const cfg = makeCfg();
    const mounted = new Hono().route("/wxt", createApp(cfg, { dataDir }));
    const res = await mounted.request(`/wxt${MANAGE_API_PREFIX}/settings`);
    expect(res.status).toBe(401);
    const loginRes = await mounted.request(`/wxt${MANAGE_API_PREFIX}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("set-cookie")).toContain("Path=/wxt/");
  });

  // Production mounts the whole app at /wxt, so these paths carry the prefix:
  // an unmounted-only test would hide a path comparison that never matches.
  test("SSE events accepts ?token= query param through the /wxt mount", async () => {
    seedManagers(dataDir);
    const mounted = new Hono().route("/wxt", createApp(makeCfg(), { dataDir }));
    const { token } = (await (
      await mounted.request(`/wxt${MANAGE_API_PREFIX}/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: TESTER.username, password: TESTER.password }),
      })
    ).json()) as { token: string };
    const controller = new AbortController();
    const res = await mounted.request(`/wxt${MANAGE_API_PREFIX}/events?token=${encodeURIComponent(token)}`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    controller.abort();
  });

  test("SSE events still rejects a bad ?token= through the /wxt mount", async () => {
    const mounted = new Hono().route("/wxt", createApp(makeCfg(), { dataDir }));
    const controller = new AbortController();
    const res = await mounted.request(`/wxt${MANAGE_API_PREFIX}/events?token=bogus`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(401);
    controller.abort();
  });

  test("a mounted POST login is not gated by requireAdmin", async () => {
    const mounted = new Hono().route("/wxt", createApp(makeCfg(), { dataDir }));
    const res = await mounted.request(`/wxt${MANAGE_API_PREFIX}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(`${ADMIN_COOKIE}=`);
  });
});

/**
 * The one session-resolution path: `requireAdmin`, the console page routes and
 * the console API all decode the token and re-read managers.json here, so a
 * disabled/deleted account loses access without waiting for the JWT to expire.
 */
describe("resolveManager", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "admin-resolve-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const tokenFor = (cfg: Config, username: string, secret = cfg.jwt.secret): Promise<string> =>
    signAdminToken(secret, cfg.jwt.ttlSeconds, username);

  test("an enabled account behind a valid token resolves", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    const manager = await resolveManager(await tokenFor(cfg, TESTER.username), managers, cfg);
    expect(manager?.username).toBe(TESTER.username);
    expect(manager?.role).toBe("super");
  });

  test("empty, malformed and foreign-secret tokens resolve to null", async () => {
    const managers = seedManagers(dataDir);
    const cfg = makeCfg();
    expect(await resolveManager("", managers, cfg)).toBeNull();
    expect(await resolveManager("not-a-jwt", managers, cfg)).toBeNull();
    expect(await resolveManager(await tokenFor(cfg, TESTER.username, "some-other-secret"), managers, cfg)).toBeNull();
  });

  test("a disabled or deleted account loses access immediately", async () => {
    const managers = seedManagers(dataDir);
    addBackupSuper(managers);
    const cfg = makeCfg();
    const token = await tokenFor(cfg, TESTER.username);
    expect(await resolveManager(token, managers, cfg)).not.toBeNull();

    expect(managers.update(TESTER.username, { enabled: false })!.enabled).toBe(false);
    expect(await resolveManager(token, managers, cfg)).toBeNull();

    const ghost = await tokenFor(cfg, "ghost");
    expect(await resolveManager(ghost, managers, cfg)).toBeNull();
  });
});
