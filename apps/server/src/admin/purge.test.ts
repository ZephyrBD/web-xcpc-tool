import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hashSync } from "bcryptjs";
import { loadConfig, type Config } from "../config";
import { createApp } from "../server";
import { adminAuthHeaders, isSameOriginRequest, MANAGE_API_PREFIX } from "./auth";
import { ManagerStore } from "../managers/store";
import { purgePulledData, type PurgeDeps, type PurgeTarget } from "./purge";
import { LoginHistoryStore } from "./loginHistory";
import { GatewayAudit } from "../gateway/audit";
import { LoginRequestStore } from "../auth/loginRequests";
import { ConfigStore } from "../store/configStore";
import { JsonStore } from "../store/store";
import { SecretBox, ensureKeyFile } from "../store/secretbox";
import { AccountDirectory } from "../directory/accounts";
import { TeamCodeStore } from "../directory/codes";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { PrintLog } from "../print/forward";
import type { DjClient } from "../domjudge/client";
import type { BalloonTask } from "../balloon/service";

const cfg = (overrides: Partial<Config> = {}): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "purge-test-secret", ttlSeconds: 3600 },
  ...overrides,
});

/**
 * API tests act as an ordinary super account: the bootstrapped admin/admin
 * still carries `mustChangePassword`, which the API gate rejects.
 */
async function authHeaders(cfg: Config, dataDir: string): Promise<Record<string, string>> {
  const managers = new ManagerStore(join(dataDir, "managers.json"));
  if (!managers.get("tester")) {
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
  }
  return adminAuthHeaders(cfg, managers, "tester");
}

/** Minimal DOMjudge client; a test overrides the read it wants to park. */
const djStub = (overrides: Partial<DjClient> = {}): DjClient =>
  ({
    getOrganizations: async () => [{ id: "o1", name: "组织一" }],
    getAllTeams: async () => [{ id: "t1", name: "Team One", organization_id: "o1" }],
    getContests: async () => [{ id: "c1", name: "比赛一" }],
    getTeams: async () => [{ id: "t1", name: "Team One", organization_id: "o1" }],
    getGroups: async () => [{ id: "1", name: "正式组" }],
    getUsers: async () => [{ id: "u1", username: "team1", team_id: "t1", roles: ["team"] }],
    ...overrides,
  }) as unknown as DjClient;

/** Valid 64-hex SecretBox key; the purge must leave this exact file alone. */
const KEEP_KEY = "a".repeat(32) + "b".repeat(32);

const DJ_BLOCK = {
  baseUrl: "http://dj.example.com",
  adminUser: "djadmin",
  adminPassword: "dj-pass",
  timeoutSeconds: 10,
};

/**
 * Every store the route purges, in report order. Task 14 asserts exactly these
 * eight names in this order; organizations.json, managers.json, settings.json,
 * secret.key and the group-name mirror are not targets.
 */
const TARGET_NAMES = [
  "teams",
  "accounts",
  "team-codes",
  "login-history",
  "login-requests",
  "balloons",
  "prints",
  "gateway-audit",
] as const;

/** Seeds settings.json + secret.key. */
function seedSettings(dataDir: string) {
  writeFileSync(
    join(dataDir, "settings.json"),
    JSON.stringify(
      {
        port: 8080,
        domjudge: DJ_BLOCK,
        jwt: { secret: "purge-test-secret", ttlSeconds: 3600 },
        teamLogin: { start: "", end: "" },
        print: { token: "print-token", forwardUrl: "" },
        balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dataDir, "secret.key"), KEEP_KEY);
}

/** Seeds every store the purge touches plus the surviving files; returns its deps. */
function seed(dataDir: string): PurgeDeps {
  seedSettings(dataDir);

  const teams = new TeamDirectory(join(dataDir, "teams.json"));
  const accounts = new AccountDirectory(
    join(dataDir, "directory-accounts.json"),
    new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
  );
  const codeStore = new TeamCodeStore(join(dataDir, "team-codes.json"));
  const contestGroups = new JsonStore<unknown[]>(join(dataDir, "contest-groups.json"), []);
  // The contest-name mirror is metadata, not pulled contest data: it survives.
  const contests = new JsonStore<unknown[]>(join(dataDir, "contests.json"), []);
  // organisations.json is a mirror that survives a purge: seed it to prove so.
  const organizations = new JsonStore<unknown[]>(join(dataDir, "organizations.json"), []);
  const printLog = new PrintLog(join(dataDir, "print-log.json"));
  const balloonTasks = new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks.json"), []);
  const loginHistory = new LoginHistoryStore(join(dataDir, "login-history.json"));
  const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
  const gatewayAudit = new GatewayAudit(join(dataDir, "gateway-audit.json"));

  const teamRows: TeamRecord[] = [
    {
      id: "t1",
      icpcId: "icpc1",
      name: "队伍一",
      displayName: null,
      orgId: "o1",
      groupIds: ["1"],
      seat: "A-101",
      contestIds: ["contest-1"],
      members: [],
    },
  ];
  teams.replace(teamRows);
  accounts.replace({
    "t1\u0000team1": {
      username: "team1",
      userId: "u1",
      roles: ["team"],
      enabled: true,
      passwordEnc: null,
    },
  });
  codeStore.set("t1", "abcdef234567");
  contestGroups.save([{ id: "1", name: "正式组" }]);
  contests.save([{ id: "contest-1", name: "比赛一" }]);
  organizations.save([{ id: "o1", name: "组织一" }]);
  printLog.append({
    teamId: "t1",
    orgId: "o1",
    teamName: "队伍一",
    seat: "A-101",
    filename: "a.cpp",
    at: new Date().toISOString(),
    ip: null,
    forwarded: false,
  });
  balloonTasks.save([
    {
      id: "b1",
      contestId: "contest-1",
      problemLabel: "A",
      teamName: "队伍一",
      location: null,
      status: "pending",
      createdAt: new Date().toISOString(),
    },
  ]);
  loginHistory.append({ teamId: "icpc1", teamCode: "code", at: "2026-01-01T00:00:00Z", ip: null });
  loginRequests.create({ teamId: "icpc1", teamCode: "code", teamName: "队伍一", ip: null });
  gatewayAudit.append({
    manager: "mod",
    method: "GET",
    path: "/contests",
    status: 200,
    at: new Date().toISOString(),
    ip: null,
  });

  // One file one level down: proves filesRemoved recurses instead of only
  // listing the top level (a non-recursive purge would report 0 and leave it).
  mkdirSync(join(dataDir, "printed", "sub"), { recursive: true });
  writeFileSync(join(dataDir, "printed", "source.cpp"), "int main(){}");
  writeFileSync(join(dataDir, "printed", "sub", "x.cpp"), "int main(){}");

  const targets: PurgeTarget[] = [
    { name: "teams", store: teams.store as JsonStore<unknown> },
    { name: "accounts", store: accounts.store as JsonStore<unknown> },
    { name: "team-codes", store: codeStore.store as JsonStore<unknown> },
    { name: "login-history", store: loginHistory.store as JsonStore<unknown> },
    { name: "login-requests", store: loginRequests.store as JsonStore<unknown> },
    { name: "balloons", store: balloonTasks as JsonStore<unknown> },
    { name: "prints", store: printLog.store as JsonStore<unknown> },
    { name: "gateway-audit", store: gatewayAudit.store as JsonStore<unknown> },
  ];

  return {
    dataDir,
    liveCfg: cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } }),
    targets,
  };
}

/**
 * One row count per pulled store, read straight off disk. Used to prove a
 * refused purge (or a sync/purge interleaving) left every row where it was.
 */
function purgeCounts(dir: string): Record<string, number> {
  const rows = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), "utf8"));
  return {
    teams: (rows("teams.json") as unknown[]).length,
    accounts: Object.keys(rows("directory-accounts.json") as Record<string, unknown>).length,
    "team-codes": Object.keys(rows("team-codes.json") as Record<string, unknown>).length,
    "login-history": (rows("login-history.json") as unknown[]).length,
    "login-requests": (rows("login-requests.json") as unknown[]).length,
    balloons: (rows("balloon-tasks.json") as unknown[]).length,
    prints: (rows("print-log.json") as unknown[]).length,
    "gateway-audit": (rows("gateway-audit.json") as unknown[]).length,
  };
}

describe("purgePulledData", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "purge-test-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("empties every target store, deletes archive dirs, resets contestId, keeps secrets", () => {
    const deps = seed(dataDir);
    const reset: Config[] = [];
    const report = purgePulledData({ ...deps, resetContestId: (next) => reset.push(next) });

    // One row in each seeded store; accounts and team-codes are keyed maps, so
    // their count is the number of keys.
    const expected: Record<string, number> = {};
    for (const name of TARGET_NAMES) expected[name] = 1;
    expect(report.counts).toEqual(expected);
    expect(report.filesRemoved).toBe(2);

    // Every target is empty afterwards, with the shape its store holds.
    for (const { name, store } of deps.targets) {
      const emptied = store.load();
      if (name === "accounts" || name === "team-codes") expect(emptied).toEqual({});
      else expect(emptied).toEqual([]);
    }
    expect(existsSync(join(dataDir, "printed"))).toBe(false);

    // organisations.json and the group-name mirror are not targets: they survive.
    expect(JSON.parse(readFileSync(join(dataDir, "organizations.json"), "utf8"))).toEqual([
      { id: "o1", name: "组织一" },
    ]);
    expect(JSON.parse(readFileSync(join(dataDir, "contest-groups.json"), "utf8"))).toEqual([
      { id: "1", name: "正式组" },
    ]);
    // contests.json is the ninth file but NOT a purge target: the 比赛 column
    // must keep its names after the pulled data is cleared.
    expect(JSON.parse(readFileSync(join(dataDir, "contests.json"), "utf8"))).toEqual([
      { id: "contest-1", name: "比赛一" },
    ]);

    expect(reset.length).toBe(1);
    expect(reset[0].balloon.contestId).toBe("");

    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("");
    expect(saved.balloon.pollIntervalSeconds).toBe(45);
    expect(saved.domjudge).toEqual(DJ_BLOCK);
    expect(saved.jwt.secret).toBe("purge-test-secret");
    expect(saved.print.token).toBe("print-token");
    expect(saved.teamLogin).toEqual({ start: "", end: "" });
    // Schema-valid after the atomic rewrite.
    expect(loadConfig(join(dataDir, "settings.json")).balloon.contestId).toBe("");
    expect(readFileSync(join(dataDir, "secret.key"), "utf8")).toBe(KEEP_KEY);
  });

  test("the report comes from the caller's target list, not hard-coded names", () => {
    const extra = new JsonStore<string[]>(join(dataDir, "extra.json"), []);
    extra.save(["a", "b", "c"]);
    const keyed = new JsonStore<Record<string, string>>(join(dataDir, "keyed.json"), {});
    keyed.save({ x: "1", y: "2" });
    const report = purgePulledData({
      dataDir,
      liveCfg: cfg(),
      targets: [
        { name: "something-new", store: extra as JsonStore<unknown> },
        { name: "something-keyed", store: keyed as JsonStore<unknown> },
      ],
    });
    expect(report.counts).toEqual({ "something-new": 3, "something-keyed": 2 });
    expect(extra.load()).toEqual([]);
    expect(keyed.load()).toEqual({});
  });

  test("tolerates missing dirs and missing settings.json", () => {
    const report = purgePulledData({
      dataDir,
      liveCfg: cfg(),
      targets: [
        { name: "teams", store: new JsonStore<unknown[]>(join(dataDir, "teams.json"), []) },
        {
          name: "team-codes",
          store: new JsonStore<Record<string, unknown>>(join(dataDir, "team-codes.json"), {}),
        },
      ],
    });
    expect(report.counts).toEqual({ teams: 0, "team-codes": 0 });
    expect(report.filesRemoved).toBe(0);
  });
});

describe("isSameOriginRequest", () => {
  const req = (headers: Record<string, string>) => new Request("http://localhost/manage/api/v2/data/purge", { method: "POST", headers });

  test("allows requests without Origin/Referer", () => {
    expect(isSameOriginRequest(req({ host: "localhost:8080" }))).toBe(true);
  });

  test("matches the Origin host and scheme against the request", () => {
    expect(isSameOriginRequest(req({ host: "localhost:8080", origin: "http://localhost:8080" }))).toBe(true);
    expect(isSameOriginRequest(req({ host: "localhost:8080", origin: "https://evil.example" }))).toBe(false);
    // A different scheme on the same host:port is still cross-origin.
    expect(isSameOriginRequest(req({ host: "localhost:8080", origin: "https://localhost:8080" }))).toBe(false);
    // ...unless the reverse proxy says TLS terminates upstream.
    expect(
      isSameOriginRequest(req({ host: "localhost:8080", origin: "https://localhost:8080", "x-forwarded-proto": "https" })),
    ).toBe(true);
  });

  test("falls back to Referer, then to x-forwarded-host", () => {
    expect(isSameOriginRequest(req({ host: "localhost:8080", referer: "http://localhost:8080/admin/" }))).toBe(true);
    expect(isSameOriginRequest(req({ host: "localhost:8080", referer: "https://evil.example/x" }))).toBe(false);
    // Reverse proxy keeps the public host in x-forwarded-host (see proxy.ts).
    expect(
      isSameOriginRequest(
        req({
          host: "127.0.0.1:8080",
          "x-forwarded-host": "ct.example.com",
          "x-forwarded-proto": "https",
          origin: "https://ct.example.com",
        }),
      ),
    ).toBe(true);
    // Forwarded host alone is not enough when the scheme still disagrees.
    expect(
      isSameOriginRequest(req({ host: "127.0.0.1:8080", "x-forwarded-host": "ct.example.com", origin: "https://ct.example.com" })),
    ).toBe(false);
  });

  test("rejects the opaque 'null' origin and malformed values", () => {
    expect(isSameOriginRequest(req({ host: "localhost:8080", origin: "null" }))).toBe(false);
    expect(isSameOriginRequest(req({ host: "localhost:8080", referer: "not a url" }))).toBe(false);
  });

  test("still checks the origin when the request carries no Host header", () => {
    // HTTP/1.0 clients can omit Host; the request URL still knows its host.
    const noHost = (origin: string) =>
      new Request("http://localhost:8080/manage/api/v2/data/purge", {
        method: "POST",
        headers: { origin },
      });
    expect(isSameOriginRequest(noHost("https://evil.example"))).toBe(false);
    expect(isSameOriginRequest(noHost("http://localhost:8080"))).toBe(true);
  });
});

describe("POST /manage/api/v2/data/purge", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "purge-route-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("requires admin auth", async () => {
    const app = createApp(cfg(), { dataDir });
    const res = await app.request("/manage/api/v2/data/purge", { method: "POST" });
    expect(res.status).toBe(401);
    // Unauthenticated purge must not touch anything.
    expect(existsSync(join(dataDir, "teams.json"))).toBe(false);
  });

  test("returns the counts of every store the app targets", async () => {
    seed(dataDir);
    const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
    const app = createApp(live, { dataDir });
    const res = await app.request("/manage/api/v2/data/purge", {
      method: "POST",
      headers: await authHeaders(live, dataDir),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { counts: Record<string, number>; filesRemoved: number };
    for (const key of TARGET_NAMES) {
      expect(typeof body.counts[key]).toBe("number");
      expect(body.counts[key]).toBe(1);
    }
    expect(body.filesRemoved).toBe(2);
    expect(Object.keys(body.counts)).toEqual([...TARGET_NAMES]);
    expect(JSON.parse(readFileSync(join(dataDir, "balloon-tasks.json"), "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dataDir, "directory-accounts.json"), "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(join(dataDir, "team-codes.json"), "utf8"))).toEqual({});
    expect(existsSync(join(dataDir, "printed"))).toBe(false);
    // The organisation mirror and the group names survive — only pulled contest
    // data is cleared (Task 14 asserts the list of eight stores).
    expect(JSON.parse(readFileSync(join(dataDir, "organizations.json"), "utf8"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dataDir, "contest-groups.json"), "utf8"))).toHaveLength(1);
    // The contest-name mirror is not among the eight targets.
    expect(JSON.parse(readFileSync(join(dataDir, "contests.json"), "utf8"))).toEqual([
      { id: "contest-1", name: "比赛一" },
    ]);
  });

  test("the balloon poller is stopped BEFORE the balloon store is wiped", async () => {
    // Order matters: a poll that is already past its generation check would
    // otherwise write its stale snapshot back over the emptied file.
    seed(dataDir);
    const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
    const events: string[] = [];
    const balloonService = {
      stop: () => events.push("stop"),
      reconfigure: () => events.push("reconfigure"),
      refresh: () => events.push("refresh"),
    } as unknown as NonNullable<Parameters<typeof createApp>[1]>["balloonService"];
    const app = createApp(live, {
      dataDir,
      balloonService,
      balloonTasks: {
        load: () => [],
        save: (next: unknown[]) => {
          events.push("balloonTasks.save");
          void next;
        },
      } as never,
    });

    const res = await app.request("/manage/api/v2/data/purge", {
      method: "POST",
      headers: await authHeaders(live, dataDir),
    });
    expect(res.status).toBe(200);
    expect(events[0]).toBe("stop");
    expect(events).toContain("balloonTasks.save");
    expect(events.indexOf("stop")).toBeLessThan(events.indexOf("balloonTasks.save"));
  });

  test("after purging, a new contest id can be set (round trip)", async () => {
    seed(dataDir);
    // A ConfigStore exercises the live path: replace() must reach subscribers.
    const store = new ConfigStore(cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } }));
    const seen: string[] = [];
    store.onChange((next) => seen.push(next.balloon.contestId));
    const app = createApp(store, { dataDir });
    const headers = await authHeaders(store.current, dataDir);

    const locked = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "contest-2" } }),
    });
    expect(locked.status).toBe(403);

    expect((await app.request("/manage/api/v2/data/purge", { method: "POST", headers })).status).toBe(200);
    // The live config saw the emptied id (that is what stops the poller).
    expect(store.current.balloon.contestId).toBe("");
    expect(seen).toEqual([""]);

    const setNew = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "contest-2" } }),
    });
    expect(setNew.status).toBe(200);
    expect(store.current.balloon.contestId).toBe("contest-2");
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("contest-2");
  });

  describe("same-origin guard (CSRF)", () => {
    const purgeWith = (app: ReturnType<typeof createApp>, headers: Record<string, string>) =>
      app.request("/manage/api/v2/data/purge", { method: "POST", headers });

    test("a same-origin Origin is allowed", async () => {
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const res = await purgeWith(app, {
        ...(await authHeaders(live, dataDir)),
        host: "localhost:8080",
        origin: "http://localhost:8080",
      });
      expect(res.status).toBe(200);
    });

    test("a cross-origin Origin is rejected with 403 and purges nothing", async () => {
      seed(dataDir);
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const res = await purgeWith(app, {
        ...(await authHeaders(live, dataDir)),
        host: "localhost:8080",
        origin: "https://evil.example",
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-origin forbidden" });
      // Nothing was touched: the seeded rows and the archive dir survive.
      expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8")).length).toBe(1);
      expect(existsSync(join(dataDir, "printed"))).toBe(true);
      expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).balloon.contestId).toBe(
        "contest-1",
      );
    });

    test("a cross-origin request with no Host header is rejected", async () => {
      seed(dataDir);
      // HTTP/1.0-style request: no Host header, only a foreign Origin.
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const res = await app.request(
        new Request("http://localhost/manage/api/v2/data/purge", {
          method: "POST",
          headers: { ...(await authHeaders(live, dataDir)), origin: "https://evil.example" },
        }),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-origin forbidden" });
      expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8")).length).toBe(1);
    });

    test("the guard covers other mutating admin routes too", async () => {
      seed(dataDir);
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const auth = await authHeaders(live, dataDir);
      const foreign = { ...auth, host: "localhost:8080", origin: "https://evil.example" };
      const sameOrigin = { ...auth, host: "localhost:8080", origin: "http://localhost:8080" };

      // teams/:id/code: foreign origin is refused, same-origin works.
      const genForeign = await app.request("/manage/api/v2/teams/t1/code", {
        method: "POST",
        headers: foreign,
        body: JSON.stringify({ code: "foreign99999" }),
      });
      expect(genForeign.status).toBe(403);
      expect(await genForeign.json()).toEqual({ error: "cross-origin forbidden" });
      // The seeded team kept its code; a refused call must not change it.
      expect(JSON.parse(readFileSync(join(dataDir, "team-codes.json"), "utf8"))).toEqual({
        t1: "abcdef234567",
      });

      const genSame = await app.request("/manage/api/v2/teams/t1/code", {
        method: "POST",
        headers: sameOrigin,
        body: JSON.stringify({ code: "sameorigin99" }),
      });
      expect(genSame.status).toBe(200);

      // settings PUT: foreign origin is refused and writes nothing.
      const putForeign = await app.request("/manage/api/v2/settings", {
        method: "PUT",
        headers: foreign,
        body: JSON.stringify({ domjudge: { baseUrl: "http://evil.example" } }),
      });
      expect(putForeign.status).toBe(403);
      expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).domjudge.baseUrl).toBe(
        DJ_BLOCK.baseUrl,
      );

      const putSame = await app.request("/manage/api/v2/settings", {
        method: "PUT",
        headers: sameOrigin,
        body: JSON.stringify({ print: { token: "new-token" } }),
      });
      expect(putSame.status).toBe(200);
    });

    test("read-only admin routes are not origin-gated", async () => {
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const res = await app.request("/manage/api/v2/settings", {
        headers: { ...(await authHeaders(live, dataDir)), host: "localhost:8080", origin: "https://evil.example" },
      });
      expect(res.status).toBe(200);
    });

    test("a same-site but different-port Origin is rejected", async () => {
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const res = await purgeWith(app, {
        ...(await authHeaders(live, dataDir)),
        host: "localhost:8080",
        origin: "http://localhost:8081",
      });
      expect(res.status).toBe(403);
    });

    test("no Origin and no Referer is allowed (curl, server-side callers)", async () => {
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      expect((await purgeWith(app, await authHeaders(live, dataDir))).status).toBe(200);
    });

    test("Referer is checked when Origin is absent", async () => {
      const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
      const app = createApp(live, { dataDir });
      const headers = await authHeaders(live, dataDir);
      const evil = await purgeWith(app, { ...headers, host: "localhost:8080", referer: "https://evil.example/x" });
      expect(evil.status).toBe(403);
      const same = await purgeWith(app, {
        ...headers,
        host: "localhost:8080",
        referer: "http://localhost:8080/admin/",
      });
      expect(same.status).toBe(200);
    });
  });

  test("a failure mid-purge reports that part of the data is already gone", async () => {
    seed(dataDir);
    const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
    const app = createApp(live, { dataDir });
    // Make the final settings rewrite fail (the file is a directory): by then
    // the stores and archive dirs are already gone — a genuine partial state.
    const settingsFile = join(dataDir, "settings.json");
    rmSync(settingsFile);
    mkdirSync(join(settingsFile, "blocker"), { recursive: true });

    const res = await app.request("/manage/api/v2/data/purge", {
      method: "POST",
      headers: await authHeaders(live, dataDir),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("已清空部分数据");
    // The partial state is real: data rows and archives are already gone.
    expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dataDir, "team-codes.json"), "utf8"))).toEqual({});
    expect(existsSync(join(dataDir, "printed"))).toBe(false);
  });

  test("a directory sync in flight makes the purge answer 409 and touch nothing", async () => {
    seed(dataDir);
    const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client = djStub({
      getOrganizations: async () => {
        calls += 1;
        await gate;
        return [{ id: "o1", name: "组织一" }];
      },
    });
    // A refused purge must not stop the poller either: no side effect at all.
    const events: string[] = [];
    const balloonService = {
      stop: () => events.push("stop"),
      reconfigure: () => events.push("reconfigure"),
      refresh: () => events.push("refresh"),
    } as unknown as NonNullable<Parameters<typeof createApp>[1]>["balloonService"];
    const app = createApp(live, { dataDir, djClient: client, balloonService });
    const headers = await authHeaders(live, dataDir);

    // Park the sync on its first upstream read: it holds the lock, wrote nothing.
    const sync = app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers });
    for (let i = 0; i < 50 && calls === 0; i++) await new Promise((done) => setTimeout(done, 5));
    expect(calls).toBe(1);

    const before = new Map(DATA_FILES.map((name) => [name, readFileSync(join(dataDir, name))]));
    const beforeCounts = purgeCounts(dataDir);
    expect(beforeCounts).toEqual({
      teams: 1,
      accounts: 1,
      "team-codes": 1,
      "login-history": 1,
      "login-requests": 1,
      balloons: 1,
      prints: 1,
      "gateway-audit": 1,
    });

    const blocked = await app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: "已有同步正在进行，请稍候再试", reason: "sync-in-flight" });
    // Nothing happened: no poller stop, every file byte-identical, row counts
    // unchanged, and the archive dir is still there for an immediate retry.
    expect(events).toEqual([]);
    for (const name of DATA_FILES) {
      expect(readFileSync(join(dataDir, name)).equals(before.get(name)!)).toBe(true);
    }
    expect(purgeCounts(dataDir)).toEqual(beforeCounts);
    expect(existsSync(join(dataDir, "printed"))).toBe(true);

    // Once the sync finishes the lock frees, and the retry empties everything.
    release();
    expect((await sync).status).toBe(200);
    const cleared = await app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers });
    expect(cleared.status).toBe(200);
    const report = (await cleared.json()) as { counts: Record<string, number> };
    expect(Object.keys(report.counts)).toEqual([...TARGET_NAMES]);
    for (const name of TARGET_NAMES) expect(report.counts[name]).toBe(1);
    expect(purgeCounts(dataDir)).toEqual({
      teams: 0,
      accounts: 0,
      "team-codes": 0,
      "login-history": 0,
      "login-requests": 0,
      balloons: 0,
      prints: 0,
      "gateway-audit": 0,
    });
    expect(existsSync(join(dataDir, "printed"))).toBe(false);
    expect(events).toContain("stop");
  });

  test("a purge and a sync issued together never interleave: only the sync waits, the wipe is atomic", async () => {
    // The purge handler has no await: once it holds the event loop it runs to
    // completion, so no sync can observe a half-wiped table. The honest
    // ordering is therefore one of two: the sync took the lock first (the purge
    // answers 409 and wipes nothing), or the purge ran entirely before the sync
    // started (the sync then refills an empty table — a legitimate fresh pull).
    // No second "purge running" lock is needed; the existing flag covers the
    // only point where the purge can be observed (a sync awaiting upstream).
    seed(dataDir);
    const live = cfg({ balloon: { contestId: "contest-1", pollIntervalSeconds: 45 } });
    const app = createApp(live, { dataDir, djClient: djStub() });
    const headers = await authHeaders(live, dataDir);

    const [purge, sync] = await Promise.all([
      app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers }),
      app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers }),
    ]);
    // A sync never consults a purge flag (there is nothing to consult); it
    // always answers its own report.
    expect(sync.status).toBe(200);
    expect([200, 409]).toContain(purge.status);

    if (purge.status === 409) {
      // The sync won the flag: the refused purge wipes nothing, and the retry
      // after the sync finishes is a clean wipe.
      expect(await purge.json()).toEqual({ error: "已有同步正在进行，请稍候再试", reason: "sync-in-flight" });
      expect((await app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers })).status).toBe(200);
    }

    // Never a mixture: either the sync refilled the wiped table (1 team and 1
    // account) or the purge wiped the sync's result (all eight empty). The
    // seeded-only stores are empty either way when the sync ran after the wipe,
    // so a partially cleared state would fail this.
    const after = purgeCounts(dataDir);
    for (const name of ["team-codes", "login-history", "login-requests", "balloons", "prints", "gateway-audit"]) {
      expect(after[name]).toBe(0);
    }
    expect([0, 1]).toContain(after.teams);
    expect(after.accounts).toBe(after.teams);
    // Both routes end with an empty contest id: the purge resets it, and the
    // sync never writes settings.json.
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).balloon.contestId).toBe("");
    expect(existsSync(join(dataDir, "printed"))).toBe(false);
  });

  /** Every file a purge (or a refused purge) could touch. */
  const DATA_FILES = [
    "teams.json",
    "directory-accounts.json",
    "team-codes.json",
    "login-history.json",
    "login-requests.json",
    "balloon-tasks.json",
    "print-log.json",
    "gateway-audit.json",
    "managers.json",
    "organizations.json",
    "contests.json",
    "settings.json",
    "secret.key",
  ];

  test("an org admin gets 403 on purge, sync, audit and settings, and not one byte changes", async () => {
    seed(dataDir);
    const live = cfg({
      domjudge: DJ_BLOCK,
      balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
    });
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "orgman", password: "org-pass", role: "org", orgIds: ["o1"] });
    const app = createApp(live, { dataDir, managers });
    const headers = await adminAuthHeaders(live, managers, "orgman");

    const before = new Map(DATA_FILES.map((name) => [name, readFileSync(join(dataDir, name))]));
    const beforeCounts = {
      teams: JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8")).length,
      accounts: Object.keys(JSON.parse(readFileSync(join(dataDir, "directory-accounts.json"), "utf8"))).length,
      codes: Object.keys(JSON.parse(readFileSync(join(dataDir, "team-codes.json"), "utf8"))).length,
      audit: JSON.parse(readFileSync(join(dataDir, "gateway-audit.json"), "utf8")).length,
    };
    expect(beforeCounts).toEqual({ teams: 1, accounts: 1, codes: 1, audit: 1 });

    const requests: Array<[string, string, RequestInit?]> = [
      ["POST", "/data/purge", { method: "POST" }],
      ["POST", "/settings/sync", { method: "POST" }],
      ["GET", "/gateway-audit"],
      ["GET", "/settings"],
      [
        "PUT",
        "/settings",
        {
          method: "PUT",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ balloon: { pollIntervalSeconds: 99 } }),
        },
      ],
    ];
    for (const [method, path, init] of requests) {
      const res = await app.request(`${MANAGE_API_PREFIX}${path}`, {
        ...(init ?? {}),
        headers: init?.headers ?? headers,
      });
      expect(res.status).toBe(403);
    }

    // Not just the status: byte-for-byte, every file is where it was.
    for (const name of DATA_FILES) {
      expect(readFileSync(join(dataDir, name)).equals(before.get(name)!)).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8"))).toHaveLength(beforeCounts.teams);
    expect(JSON.parse(readFileSync(join(dataDir, "directory-accounts.json"), "utf8"))).toHaveProperty(
      "t1\u0000team1",
    );
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).balloon.pollIntervalSeconds).toBe(45);
  });

  test("purge unlocks a different contest id (set A, change to B 403, purge, B accepted)", async () => {
    seed(dataDir);
    const live = cfg({
      domjudge: DJ_BLOCK,
      balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
    });
    const app = createApp(live, { dataDir });
    const headers = await authHeaders(live, dataDir);
    const putContest = (contestId: string) =>
      app.request(`${MANAGE_API_PREFIX}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ balloon: { contestId } }),
      });

    expect((await putContest("contest-2")).status).toBe(403);

    expect((await app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers })).status).toBe(200);
    const unlocked = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(unlocked.balloon.contestId).toBe("");

    expect((await putContest("contest-2")).status).toBe(200);
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).balloon.contestId).toBe("contest-2");
  });

  test("after a purge the eight stores are empty, the survivors are byte-identical, and the gateway still works", async () => {
    seed(dataDir);
    const live = cfg({
      domjudge: DJ_BLOCK,
      balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
    });
    const settingsPath = join(dataDir, "settings.json");
    // The purge rewrites settings.json with an empty contest id. Normalise the
    // seed to exactly that rewrite shape first (same parse + stringify), so
    // "byte-identical" below is a real assertion instead of a format accident.
    const seeded = JSON.parse(readFileSync(settingsPath, "utf8"));
    seeded.balloon.contestId = "";
    writeFileSync(settingsPath, JSON.stringify(seeded));
    writeFileSync(settingsPath, JSON.stringify(loadConfig(settingsPath), null, 2));

    const managers = new ManagerStore(join(dataDir, "managers.json"));
    const created = managers.create({ username: "mod", password: "mod-pass", role: "super", orgIds: [] });
    if (!created.ok) throw new Error(`manager create failed: ${created.reason}`);
    const managerToken = created.token;

    const survivors = ["managers.json", "organizations.json", "contests.json", "settings.json"] as const;
    const before = new Map(survivors.map((name) => [name, readFileSync(join(dataDir, name))]));

    const app = createApp(live, { dataDir, managers });
    const headers = await adminAuthHeaders(live, managers, "mod");
    const purge = await app.request(`${MANAGE_API_PREFIX}/data/purge`, { method: "POST", headers });
    expect(purge.status).toBe(200);
    const report = (await purge.json()) as { counts: Record<string, number> };
    expect(Object.keys(report.counts)).toEqual([
      "teams",
      "accounts",
      "team-codes",
      "login-history",
      "login-requests",
      "balloons",
      "prints",
      "gateway-audit",
    ]);
    for (const count of Object.values(report.counts)) expect(count).toBe(1);

    // ① The eight pulled stores are empty; the four survivors are untouched.
    for (const [name, body] of [
      ["teams.json", []],
      ["team-codes.json", {}],
      ["directory-accounts.json", {}],
      ["login-history.json", []],
      ["login-requests.json", []],
      ["balloon-tasks.json", []],
      ["print-log.json", []],
      ["gateway-audit.json", []],
    ] as const) {
      expect(JSON.parse(readFileSync(join(dataDir, name), "utf8"))).toEqual(body);
    }
    for (const name of survivors) {
      expect(readFileSync(join(dataDir, name)).equals(before.get(name)!)).toBe(true);
    }

    // ② No real upstream: stub the fetch the gateway falls back to, and prove
    // the proxy path still resolves the manager and reaches "DOMjudge".
    const globals = globalThis as unknown as { fetch: typeof fetch };
    const savedFetch = globals.fetch;
    const calls: string[] = [];
    globals.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      const res = await app.request(`/mod/${managerToken}/api/v4/contests`);
      expect(res.status).toBe(200);
      expect(calls).toEqual(["http://dj.example.com/api/v4/contests"]);
    } finally {
      globals.fetch = savedFetch;
    }
  });
});
