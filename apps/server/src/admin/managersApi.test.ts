import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../config";
import { initLogger, log } from "../log/logger";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "./auth";
import { createApp } from "../server";
import { ManagerStore } from "../managers/store";
import { OrgDirectory } from "../directory/orgs";

/** A live-looking config; the gateway tests only need the DOMjudge block. */
const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "managers-api-secret", ttlSeconds: 3600 },
  domjudge: {
    baseUrl: "http://dj.example",
    adminUser: "djadmin",
    adminPassword: "dj-pass",
    timeoutSeconds: 5,
  },
});

type World = {
  dataDir: string;
  managers: ManagerStore;
  orgsDir: OrgDirectory;
  app: ReturnType<typeof createApp>;
  superHeaders: Record<string, string>;
  orgHeaders: Record<string, string>;
  /** Plaintext gateway token per seeded username. */
  tokens: Record<string, string>;
};

/**
 * Defaults: two supers (admin, super2), an org manager `org1` and an org manager
 * `mod` whose plaintext token the gateway tests use. `onlyAdmin` leaves a single
 * super so the "last super" refusal is reachable.
 */
async function makeWorld(options: { onlyAdmin?: boolean } = {}): Promise<World> {
  const dataDir = mkdtempSync(join(tmpdir(), "managers-api-"));
  const cfg = makeCfg();
  const managers = new ManagerStore(join(dataDir, "managers.json"));
  const tokens: Record<string, string> = {};
  const seed = (username: string, password: string, role: "super" | "org", orgIds: string[]) => {
    const created = managers.create({ username, password, role, orgIds });
    if (!created.ok) throw new Error(`seed ${username} failed: ${created.reason}`);
    tokens[username] = created.token;
  };
  seed("admin", "admin-pass", "super", []);
  if (!options.onlyAdmin) seed("super2", "super2-pass", "super", []);
  seed("org1", "org1-pass", "org", ["o1"]);
  seed("mod", "mod-pass", "org", ["o1"]);

  const orgsDir = new OrgDirectory(join(dataDir, "organizations.json"));
  orgsDir.replace([
    { id: "o1", name: "组织一" },
    { id: "o2", name: "组织二" },
  ]);

  const app = createApp(cfg, { dataDir, managers, orgsDir });
  return {
    dataDir,
    managers,
    orgsDir,
    app,
    superHeaders: await adminAuthHeaders(cfg, managers, "admin"),
    orgHeaders: await adminAuthHeaders(cfg, managers, "org1"),
    tokens,
  };
}

/** Replaces the global fetch the gateway falls back to, answering 200 upstream. */
async function withUpstream<T>(run: () => Promise<T>): Promise<T> {
  const globals = globalThis as unknown as { fetch: typeof fetch };
  const saved = globals.fetch;
  globals.fetch = (async () => new Response("upstream-ok", { status: 200 })) as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globals.fetch = saved;
  }
}

const createBody = (overrides: Record<string, unknown> = {}) => ({
  username: "ops1",
  password: "ops1-pass",
  role: "org",
  orgIds: [],
  ...overrides,
});

describe("managers API auth", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  test("an org admin gets 403 on every managers API and nothing changes", async () => {
    const { app, orgHeaders, managers } = world;
    const requests: Array<[string, string, RequestInit?]> = [
      ["GET", "/managers"],
      [
        "POST",
        "/managers",
        {
          method: "POST",
          headers: { ...orgHeaders, "content-type": "application/json" },
          body: JSON.stringify(createBody()),
        },
      ],
      [
        "PATCH",
        "/managers/super2",
        {
          method: "PATCH",
          headers: { ...orgHeaders, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        },
      ],
      ["DELETE", "/managers/super2", { method: "DELETE" }],
      ["POST", "/managers/super2/token", { method: "POST" }],
    ];

    for (const [method, path, init] of requests) {
      const res = await app.request(`${MANAGE_API_PREFIX}${path}`, {
        ...(init ?? {}),
        headers: init?.headers ?? orgHeaders,
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("没有权限执行此操作");
    }
    // The 403 must happen before any store write.
    expect(managers.get("ops1")).toBeNull();
    expect(managers.get("super2")!.enabled).toBe(true);
  });
});

describe("GET managers", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  test("lists every manager with resolved org names and never a secret", async () => {
    const res = await world.app.request(`${MANAGE_API_PREFIX}/managers`, { headers: world.superHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      managers: Array<Record<string, unknown>>;
      orgs: Array<{ id: string; name: string }>;
    };
    const text = JSON.stringify(body);
    expect(text).not.toContain("tokenSha256");
    expect(text).not.toContain("passwordHash");

    const mod = body.managers.find((m) => m.username === "mod")!;
    expect(Object.keys(mod).sort()).toEqual(
      [
        "createdAt",
        "enabled",
        "mustChangePassword",
        "orgIds",
        "orgNames",
        "printForwardUrl",
        "role",
        "username",
        "hasToken",
      ].sort(),
    );
    expect(mod).toMatchObject({
      username: "mod",
      role: "org",
      orgIds: ["o1"],
      orgNames: ["组织一"],
      enabled: true,
      mustChangePassword: false,
      hasToken: true,
    });
    expect(typeof mod.createdAt).toBe("string");

    // A super sees every org, so it carries no org list at all.
    const admin = body.managers.find((m) => m.username === "admin")!;
    expect(admin).toMatchObject({ role: "super", orgIds: [], orgNames: [] });

    expect(body.orgs).toEqual([
      { id: "o1", name: "组织一" },
      { id: "o2", name: "组织二" },
    ]);
  });

  test("an org id missing from the mirror renders as the id, never blank", async () => {
    world.managers.create({ username: "m9", password: "m9-pass", role: "org", orgIds: ["o9", "o1"] });
    const res = await world.app.request(`${MANAGE_API_PREFIX}/managers`, { headers: world.superHeaders });
    const body = (await res.json()) as { managers: Array<{ username: string; orgNames: string[] }> };
    expect(body.managers.find((m) => m.username === "m9")!.orgNames).toEqual(["o9", "组织一"]);
  });
});

describe("POST managers", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  const post = (body: Record<string, unknown>) =>
    world.app.request(`${MANAGE_API_PREFIX}/managers`, {
      method: "POST",
      headers: { ...world.superHeaders, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("returns the username and the one-time token, never the password hash", async () => {
    const res = await post(createBody({ orgIds: ["o1", "o9"] }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      manager: Record<string, unknown>;
      token: string;
    };

    expect(body.manager).toMatchObject({
      username: "ops1",
      role: "org",
      orgIds: ["o1", "o9"],
      orgNames: ["组织一", "o9"],
      enabled: true,
      mustChangePassword: false,
      hasToken: true,
    });
    expect(body.token).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{32}$/);

    const text = JSON.stringify(body);
    for (const forbidden of ["passwordHash", "tokenSha256", "ops1-pass"]) {
      expect(text).not.toContain(forbidden);
    }
    expect(world.managers.get("ops1")).not.toBeNull();
  });

  test("the same username cannot be created twice", async () => {
    expect((await post(createBody())).status).toBe(200);
    const again = await post(createBody());
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toContain("已存在");
  });

  test("a bad name and a weak password are 400 with distinct reasons", async () => {
    const badName = await post(createBody({ username: "Bad Name" }));
    expect(badName.status).toBe(400);
    expect(((await badName.json()) as { reason: string }).reason).toBe("bad-name");

    const weak = await post(createBody({ username: "ops2", password: "abc" }));
    expect(weak.status).toBe(400);
    expect(((await weak.json()) as { reason: string }).reason).toBe("weak-password");
  });

  test("a bad role is rejected before the store sees it", async () => {
    const res = await post(createBody({ role: "owner" }));
    expect(res.status).toBe(400);
    expect(world.managers.get("ops1")).toBeNull();
  });

  test("role super stores an empty org list even when orgIds were sent", async () => {
    const res = await post(createBody({ username: "bigboss", role: "super", orgIds: ["o1", "o2"] }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { manager: { orgIds: string[]; orgNames: string[] } };
    expect(body.manager.orgIds).toEqual([]);
    expect(body.manager.orgNames).toEqual([]);
    expect(world.managers.get("bigboss")!.orgIds).toEqual([]);
  });

  test("the plaintext password of a create and a self-change is masked in the file log", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "managers-secret-log-"));
    const logPath = join(logDir, "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      const created = await post(createBody({ username: "ops9", password: "ops9-first-pass" }));
      expect(created.status).toBe(200);

      // The route sees this password in plaintext; it must join the secret list.
      log.info("admin", "created ops9 with ops9-first-pass");
      const headers = await adminAuthHeaders(makeCfg(), world.managers, "ops9");
      const changed = await world.app.request(`${MANAGE_API_PREFIX}/password`, {
        method: "POST",
        headers,
        body: JSON.stringify({ current: "ops9-first-pass", next: "ops9-second-pass" }),
      });
      expect(changed.status).toBe(200);
      log.info("admin", "ops9 changed to ops9-second-pass");

      const text = readFileSync(logPath, "utf8");
      expect(text).not.toContain("ops9-first-pass");
      expect(text).not.toContain("ops9-second-pass");
      expect(text).toContain("********");
    } finally {
      initLogger({ logFilePath: false });
      rmSync(logDir, { recursive: true, force: true });
    }
  });
});

describe("PATCH managers", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  const patch = (username: string, body: Record<string, unknown>, headers = world.superHeaders) =>
    world.app.request(`${MANAGE_API_PREFIX}/managers/${encodeURIComponent(username)}`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("only password, orgIds, enabled and printForwardUrl are accepted; username is always 400", async () => {
    // Even an identical value is refused: the name is immutable by design.
    for (const body of [{ username: "super2" }, { role: "org" }, { mustChangePassword: false }]) {
      const res = await patch("super2", body);
      expect(res.status).toBe(400);
    }
    const res = await patch("super2", { username: "super2", enabled: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("账号名");
  });

  test("a weak password is 400 weak-password and keeps the old hash", async () => {
    const before = world.managers.get("org1")!.passwordHash;
    const res = await patch("org1", { password: "abc" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { reason: string }).reason).toBe("weak-password");
    expect(world.managers.get("org1")!.passwordHash).toBe(before);
  });

  test("a strong password replaces the hash and is never echoed", async () => {
    const before = world.managers.get("org1")!.passwordHash;
    const res = await patch("org1", { password: "newpass1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { manager: Record<string, unknown> };
    expect(world.managers.get("org1")!.passwordHash).not.toBe(before);
    expect(JSON.stringify(body)).not.toContain("newpass1");
    expect(body.manager).not.toHaveProperty("passwordHash");
  });

  test("a super-admin password reset is masked in the file log too", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "managers-reset-log-"));
    const logPath = join(logDir, "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      const res = await patch("org1", { password: "reset-pass-4471" });
      expect(res.status).toBe(200);
      log.info("admin", "org1 reset to reset-pass-4471");
      const text = readFileSync(logPath, "utf8");
      expect(text).not.toContain("reset-pass-4471");
      expect(text).toContain("********");
    } finally {
      initLogger({ logFilePath: false });
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  test("orgIds on a super is 400; on an org manager it replaces the scope", async () => {
    const onSuper = await patch("super2", { orgIds: ["o1"] });
    expect(onSuper.status).toBe(400);
    expect(((await onSuper.json()) as { error: string }).error).toContain("组织");

    const onOrg = await patch("org1", { orgIds: ["o2"] });
    expect(onOrg.status).toBe(200);
    const body = (await onOrg.json()) as { manager: { orgIds: string[]; orgNames: string[] } };
    expect(body.manager.orgIds).toEqual(["o2"]);
    expect(body.manager.orgNames).toEqual(["组织二"]);
  });

  test("printForwardUrl is stored, trimmed, validated and refused on a super", async () => {
    const saved = await patch("org1", { printForwardUrl: "  http://org1.test/print/x  " });
    expect(saved.status).toBe(200);
    expect(
      ((await saved.json()) as { manager: { printForwardUrl: string } }).manager.printForwardUrl,
    ).toBe("http://org1.test/print/x");
    expect(world.managers.get("org1")!.printForwardUrl).toBe("http://org1.test/print/x");

    const cleared = await patch("org1", { printForwardUrl: "" });
    expect(
      ((await cleared.json()) as { manager: { printForwardUrl: string } }).manager.printForwardUrl,
    ).toBe("");

    for (const [value, reason] of [
      ["ftp://handler.test/p", "invalid"],
      ["not a url", "invalid"],
      [42, "not-a-string"],
    ] as const) {
      const res = await patch("org1", { printForwardUrl: value });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { reason: string }).reason).toBe(reason);
    }

    const onSuper = await patch("super2", { printForwardUrl: "http://x.test/p" });
    expect(onSuper.status).toBe(400);
    expect(((await onSuper.json()) as { reason: string }).reason).toBe("super-print-url");
    expect(world.managers.get("super2")!.printForwardUrl).toBe("");
  });

  test("a second address on one organisation is refused before any write", async () => {
    expect((await patch("org1", { printForwardUrl: "http://org1.test/p" })).status).toBe(200);
    const res = await patch("mod", { printForwardUrl: "http://mod.test/p" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      reason: string;
      conflicts: Array<{ orgId: string; other: string }>;
    };
    expect(body.reason).toBe("print-conflict");
    expect(body.conflicts).toEqual([{ orgId: "o1", other: "org1" }]);
    expect(world.managers.get("mod")!.printForwardUrl).toBe("");
    expect(world.managers.get("org1")!.printForwardUrl).toBe("http://org1.test/p");
  });

  test("re-enabling or re-scoping can create the same conflict, also 409", async () => {
    expect((await patch("org1", { printForwardUrl: "http://org1.test/p" })).status).toBe(200);
    // A disabled account may keep an address; enabling it starts the overlap.
    expect((await patch("mod", { enabled: false })).status).toBe(200);
    expect((await patch("mod", { printForwardUrl: "http://mod.test/p" })).status).toBe(200);
    const enabled = await patch("mod", { enabled: true });
    expect(enabled.status).toBe(409);
    expect(((await enabled.json()) as { reason: string }).reason).toBe("print-conflict");
    expect(world.managers.get("mod")!.enabled).toBe(false);
    expect(world.managers.get("mod")!.printForwardUrl).toBe("http://mod.test/p");

    // Disjoint orgs are fine until the scope starts overlapping.
    expect((await patch("mod", { orgIds: ["o2"] })).status).toBe(200);
    expect((await patch("mod", { enabled: true })).status).toBe(200);
    const scoped = await patch("mod", { orgIds: ["o1"] });
    expect(scoped.status).toBe(409);
    expect(world.managers.get("mod")!.orgIds).toEqual(["o2"]);
    expect(world.managers.get("mod")!.enabled).toBe(true);
  });

  test("neither settings field, orgIds, enabled nor the URL could have conflicts", async () => {
    // An overlap a hand-edited store already holds must not block a patch that
    // touches no routing field (a forgotten-password reset, say).
    expect((await patch("org1", { printForwardUrl: "http://org1.test/p" })).status).toBe(200);
    world.managers.update("mod", { printForwardUrl: "http://mod.test/p" });
    const password = await patch("org1", { password: "new-pass-1" });
    expect(password.status).toBe(200);
    expect(world.managers.get("org1")!.printForwardUrl).toBe("http://org1.test/p");
  });

  test("a super may clear a hand-edited address but may not set one", async () => {
    world.managers.update("super2", { printForwardUrl: "http://leftover.test/p" });
    const refused = await patch("super2", { printForwardUrl: "http://new.test/p" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { reason: string }).reason).toBe("super-print-url");
    expect(world.managers.get("super2")!.printForwardUrl).toBe("http://leftover.test/p");

    const cleared = await patch("super2", { printForwardUrl: "" });
    expect(cleared.status).toBe(200);
    expect(world.managers.get("super2")!.printForwardUrl).toBe("");
  });

  test("disabling yourself is 400 and leaves the account enabled", async () => {
    const res = await patch("admin", { enabled: false });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("当前登录");
    expect(world.managers.get("admin")!.enabled).toBe(true);
  });

  test("another account can be disabled and re-enabled", async () => {
    const off = await patch("org1", { enabled: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { manager: { enabled: boolean } }).manager.enabled).toBe(false);
    expect(world.managers.get("org1")!.enabled).toBe(false);

    const on = await patch("org1", { enabled: true });
    expect(((await on.json()) as { manager: { enabled: boolean } }).manager.enabled).toBe(true);
  });

  test("an unknown username is 404", async () => {
    expect((await patch("nobody", { enabled: true })).status).toBe(404);
  });

  test("a store refusal to disable the last enabled super is 403 last-enabled-super", async () => {
    // Not reachable from an ordinary live session: the caller is an enabled
    // super and self-disable is 400. An interleaved disable from another tab
    // can still hit it, so force the store's anti-lockout refusal and prove the
    // status/reason mapping (a 404 here would tell the admin the account is
    // gone when it is not).
    const original = world.managers.update.bind(world.managers);
    world.managers.update = ((username: string, body: Parameters<typeof original>[1]) =>
      body.enabled === false ? null : original(username, body)) as typeof world.managers.update;
    try {
      const res = await patch("super2", { enabled: false });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { reason: string; error: string };
      expect(body.reason).toBe("last-enabled-super");
      expect(body.error).toContain("启用的超级管理员");
      expect(world.managers.get("super2")!.enabled).toBe(true);
    } finally {
      world.managers.update = original as typeof world.managers.update;
    }
  });
});

describe("DELETE managers", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  const del = (username: string, w = world, headers = w.superHeaders) =>
    w.app.request(`${MANAGE_API_PREFIX}/managers/${encodeURIComponent(username)}`, {
      method: "DELETE",
      headers,
    });

  test("an unknown username is 404", async () => {
    expect((await del("nobody")).status).toBe(404);
  });

  test("deleting another account removes it", async () => {
    expect((await del("org1")).status).toBe(200);
    expect(world.managers.get("org1")).toBeNull();
  });

  test("deleting yourself is 400 while another super remains", async () => {
    const res = await del("admin");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("当前登录");
    expect(world.managers.get("admin")).not.toBeNull();
  });

  test("the last super admin cannot be deleted, and the refusal is 403 not 404", async () => {
    const solo = await makeWorld({ onlyAdmin: true });
    try {
      const res = await del("admin", solo);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain("超级管理员");
      expect(solo.managers.get("admin")).not.toBeNull();
    } finally {
      rmSync(solo.dataDir, { recursive: true, force: true });
    }
  });

  test("deleting a manager kills their old gateway token", async () => {
    const oldToken = world.tokens.mod;
    // Control: the token works before the delete.
    await withUpstream(async () => {
      expect((await world.app.request(`/mod/${oldToken}/api/v4/contests`)).status).toBe(200);
      expect((await del("mod")).status).toBe(200);
      // The record is gone, so the same URL is refused by construction.
      expect((await world.app.request(`/mod/${oldToken}/api/v4/contests`)).status).toBe(401);
      // Another manager's token is untouched: the 401 is about the record.
      expect((await world.app.request(`/super2/${world.tokens.super2}/api/v4/contests`)).status).toBe(200);
    });
  });
});

describe("POST managers/:username/token", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  test("returns the new plaintext once and breaks the old URL through the real gateway", async () => {
    const oldToken = world.tokens.mod;
    const res = await world.app.request(`${MANAGE_API_PREFIX}/managers/mod/token`, {
      method: "POST",
      headers: world.superHeaders,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string };
    expect(body.token).not.toBe(oldToken);
    expect(JSON.stringify(body)).not.toContain("tokenSha256");
    expect(world.managers.get("mod")!.tokenSha256).toBeTruthy();

    await withUpstream(async () => {
      // Old URL: 401 (no upstream call happens). New URL: 200 from the gateway.
      expect((await world.app.request(`/mod/${oldToken}/api/v4/contests`)).status).toBe(401);
      expect((await world.app.request(`/mod/${body.token}/api/v4/contests`)).status).toBe(200);
    });
  });

  test("an unknown username is 404", async () => {
    const res = await world.app.request(`${MANAGE_API_PREFIX}/managers/nobody/token`, {
      method: "POST",
      headers: world.superHeaders,
    });
    expect(res.status).toBe(404);
  });
});

describe("PUT me/print", () => {
  let world: World;

  beforeEach(async () => {
    world = await makeWorld();
  });

  afterEach(() => {
    rmSync(world.dataDir, { recursive: true, force: true });
  });

  const put = (body: unknown, headers = world.orgHeaders) =>
    world.app.request(`${MANAGE_API_PREFIX}/me/print`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("an org manager saves and clears its own address", async () => {
    const saved = await put({ forwardUrl: "  https://org1.test/print/route  " });
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { manager: Record<string, unknown> };
    expect(body.manager.printForwardUrl).toBe("https://org1.test/print/route");
    expect(JSON.stringify(body)).not.toContain("tokenSha256");
    expect(JSON.stringify(body)).not.toContain("passwordHash");
    expect(world.managers.get("org1")!.printForwardUrl).toBe("https://org1.test/print/route");

    const cleared = await put({ forwardUrl: "" });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { manager: { printForwardUrl: string } }).manager.printForwardUrl).toBe(
      "",
    );
    expect(world.managers.get("org1")!.printForwardUrl).toBe("");
  });

  test("a super admin is refused and the field is never stored", async () => {
    const res = await put({ forwardUrl: "http://admin.test/p" }, world.superHeaders);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { reason: string }).reason).toBe("super-print-url");
    expect(world.managers.get("admin")!.printForwardUrl).toBe("");
  });

  test("a bad URL is 400 and leaves the stored value alone", async () => {
    expect((await put({ forwardUrl: "http://org1.test/old" })).status).toBe(200);
    for (const [forwardUrl, reason] of [
      ["ftp://x.test/p", "invalid"],
      ["not a url", "invalid"],
      [7, "not-a-string"],
    ] as const) {
      const res = await put({ forwardUrl });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { reason: string }).reason).toBe(reason);
    }
    expect(world.managers.get("org1")!.printForwardUrl).toBe("http://org1.test/old");
    expect((await put({})).status).toBe(400);
    const unknownKey = await put({ forwardUrl: "http://org1.test/p", orgIds: ["o2"] });
    expect(unknownKey.status).toBe(400);
    expect(((await unknownKey.json()) as { reason: string }).reason).toBe("bad-field");
    expect(world.managers.get("org1")!.orgIds).toEqual(["o1"]);
  });

  test("an address overlapping another manager's organisation is 409", async () => {
    world.managers.update("mod", { printForwardUrl: "http://mod.test/p" });
    const res = await put({ forwardUrl: "http://org1.test/p" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      reason: string;
      conflicts: Array<{ orgId: string; other: string }>;
    };
    expect(body.reason).toBe("print-conflict");
    expect(body.conflicts).toEqual([{ orgId: "o1", other: "mod" }]);
    expect(world.managers.get("org1")!.printForwardUrl).toBe("");
  });
});
