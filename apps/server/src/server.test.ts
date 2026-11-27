import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { loadConfig, type Config } from "./config";
import { CONTEXT_PATH } from "./config";
import { createApp } from "./server";
import { makeRootDispatch } from "./domjudge/proxy";
import { adminAuthHeaders } from "./admin/auth";
import { ManagerStore } from "./managers/store";
import { LoginHistoryStore } from "./admin/loginHistory";
import { DjClient } from "./domjudge/client";
import { BalloonService } from "./balloon/service";
import type { BalloonTask } from "./balloon/service";
import { PrintLog } from "./print/forward";
import { JsonStore } from "./store/store";
import { SecretBox, ensureKeyFile } from "./store/secretbox";
import { AccountDirectory, accountKey } from "./directory/accounts";
import { TeamCodeStore } from "./directory/codes";
import { OrgDirectory } from "./directory/orgs";
import { TeamDirectory, type TeamRecord } from "./directory/teams";
import { SseBus } from "./sse/bus";
import { verifyTeamToken } from "./auth/token";
import { LoginRequestStore } from "./auth/loginRequests";
import { ConfigStore } from "./store/configStore";

const loadConfigWithSecret = () => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "test-secret", ttlSeconds: 3600 },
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

type LoginTeamSpec = { teamId: string; code?: string; seat?: string | null; orgId?: string | null };

/**
 * Directory world used by the verify routes (Task 6): a code per team, one
 * team-role account per team. Returns the injected stores plus the minted codes.
 */
function makeLoginDeps(dataDir: string, specs: LoginTeamSpec[]) {
  const codes = new TeamCodeStore(join(dataDir, "team-codes.json"));
  const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
  const accountsDir = new AccountDirectory(
    join(dataDir, "directory-accounts.json"),
    new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
  );
  const orgsDir = new OrgDirectory(join(dataDir, "organizations.json"));
  const records: TeamRecord[] = specs.map((s) => ({
    id: s.teamId,
    icpcId: null,
    name: `队伍 ${s.teamId}`,
    displayName: null,
    orgId: s.orgId ?? null,
    groupIds: [],
    seat: s.seat ?? null,
    contestIds: [],
    members: [],
  }));
  teamsDir.replace(records);
  accountsDir.replace(
    Object.fromEntries(
      specs.map((s) => [
        accountKey(s.teamId, `dj-${s.teamId}`),
        {
          username: `dj-${s.teamId}`,
          userId: `u-${s.teamId}`,
          roles: ["team"],
          enabled: true,
          passwordEnc: null,
        },
      ]),
    ),
  );
  const codeOf: Record<string, string> = {};
  for (const s of specs) codeOf[s.teamId] = codes.set(s.teamId, s.code);
  return { codes, teamsDir, accountsDir, orgsDir, codeOf };
}

describe("createApp", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "server-test-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("GET /health returns 200 and {\"ok\":true}", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  // ack is async (domjudge balloon sync); an unknown id must still 404, not 200 {}.
  test("balloon ack for unknown id returns 404", async () => {
    const cfg = loadConfigWithSecret();
    const bus = new SseBus();
    const balloonService = new BalloonService({
      client: {} as DjClient,
      store: new JsonStore(join(dataDir, "balloon-tasks-404.json"), []),
      bus,
      contestId: "C1",
      pollIntervalSeconds: 30,
      schedule: () => {},
    });
    const app = createApp(cfg, { dataDir, balloonService });

    const res = await app.request("/manage/api/v2/balloon-tasks/unknown/ack", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authHeaders(cfg, dataDir)) },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
  });

  // An id that exists in the store but is not in the last balloon poll (a
  // legacy/manual row) must 404 with the balloon-not-found body, and get no POST.
  test("balloon ack for an id the last poll did not return returns 404 and POSTs nothing", async () => {
    const cfg = loadConfigWithSecret();
    const posted: string[] = [];
    const client = {
      getBalloons: async () => [],
      markBalloonDone: async (_cid: string, id: string) => {
        posted.push(id);
        return null;
      },
    } as unknown as DjClient;
    const store = new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks-stale.json"), []);
    store.save([
      {
        id: "legacy-9",
        contestId: "C1",
        problemLabel: "A",
        teamName: "Team X",
        location: null,
        status: "pending",
        createdAt: "x",
        // Current schema: an id the last poll never returned, not an old row
        // (old rows are discarded at construction, see discardForeignRows).
        balloonId: null,
      },
    ]);
    const balloonService = new BalloonService({
      client,
      store,
      bus: new SseBus(),
      contestId: "C1",
      pollIntervalSeconds: 30,
      schedule: () => {},
    });
    const app = createApp(cfg, { dataDir, balloonService });

    const res = await app.request("/manage/api/v2/balloon-tasks/legacy-9/ack", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authHeaders(cfg, dataDir)) },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "balloon not found" });
    expect(posted).toEqual([]);
    expect(store.load()[0].status).toBe("pending");
  });

  test("GET /manage/api/v2/balloon-tasks?status=stale returns only stale rows", async () => {
    const cfg = loadConfigWithSecret();
    const balloonService = new BalloonService({
      client: {} as DjClient,
      store: new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks-stale-list.json"), []),
      bus: new SseBus(),
      contestId: "C1",
      pollIntervalSeconds: 30,
      schedule: () => {},
    });
    const app = createApp(cfg, { dataDir, balloonService });
    const res = await app.request("/manage/api/v2/balloon-tasks?status=stale", {
      headers: await authHeaders(cfg, dataDir),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });
});

describe("login approval flow (outside the login window)", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "server-approval-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  // end in the past → the window is permanently closed for these tests.
  const makeCfg = () => ({
    ...loadConfigWithSecret(),
    teamLogin: { start: "", end: "2000-01-01T00:00:00Z" },
  });

  const setup = () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }]);
    const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
    const bus = new SseBus();
    const app = createApp(makeCfg(), {
      dataDir,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
      loginRequests,
      bus,
    });
    return { app, teamCode: login.codeOf.icpc1, loginRequests, bus };
  };

  test("correct code outside the window returns the waiting page and creates one pending request", async () => {
    const { app, teamCode, loginRequests } = setup();
    const res = await app.request(`/public/verify?code=${teamCode}`, { redirect: "manual" });
    expect(res.status).toBe(200);
    const pending = loginRequests.listPending();
    expect(pending.length).toBe(1);
    expect(pending[0].teamId).toBe("icpc1");
    expect(await res.text()).toContain(pending[0].id);
    // resubmitting the same team code reuses the existing pending request
    await app.request(`/public/verify?code=${teamCode}`);
    expect(loginRequests.listAll().length).toBe(1);
  });

  test("approved request claims a token exactly once; a replayed claim is 403", async () => {
    const { app, teamCode, loginRequests } = setup();
    await app.request(`/public/verify?code=${teamCode}`, { redirect: "manual" });
    const id = loginRequests.listPending()[0].id;

    const statusRes = await app.request(`/public/verify/status?req=${id}`);
    expect(await statusRes.json()).toEqual({ status: "pending" });
    expect(loginRequests.decide(id, "approved")?.status).toBe("approved");

    const claim = await app.request(`/public/verify/claim?req=${id}`, { redirect: "manual" });
    expect(claim.status).toBe(302);
    expect(claim.headers.get("location")).toBe("/");
    const setCookie = claim.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("cxtool-token=");
    expect(setCookie).toContain("Path=/; HttpOnly; SameSite=Lax");
    const token = /cxtool-token=([^;]+)/.exec(setCookie)?.[1] ?? "";
    expect((await verifyTeamToken("test-secret", token))?.sub).toBe("icpc1");

    const again = await app.request(`/public/verify/claim?req=${id}`, { redirect: "manual" });
    expect(again.status).toBe(403);
    expect(await again.text()).toContain("队伍登录");
  });

  test("a rejected request cannot claim and the status poll reports it", async () => {
    const { app, teamCode, loginRequests } = setup();
    await app.request(`/public/verify?code=${teamCode}`, { redirect: "manual" });
    const id = loginRequests.listPending()[0].id;
    loginRequests.decide(id, "rejected");

    const statusRes = await app.request(`/public/verify/status?req=${id}`);
    expect(await statusRes.json()).toEqual({ status: "rejected" });
    const claim = await app.request(`/public/verify/claim?req=${id}`, { redirect: "manual" });
    expect(claim.status).toBe(403);
    expect(claim.headers.get("set-cookie")).toBeNull();
  });

  test("waiting page keeps a deep-link next value in the poll JS and claim honors it", async () => {
    const { app, teamCode, loginRequests } = setup();
    // encodeURIComponent escapes every ? & = / here — the JS literal must hold
    // the encoded form as-is (HTML entities would corrupt the claim URL).
    const next = "/scoreboard?tab=full&x=1";
    const res = await app.request(
      `/public/verify?code=${teamCode}&next=${encodeURIComponent(next)}`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("&next=%2Fscoreboard%3Ftab%3Dfull%26x%3D1");
    expect(html).not.toContain("&amp;next=");
    const id = loginRequests.listPending()[0].id;
    loginRequests.decide(id, "approved");
    const claim = await app.request(
      `/public/verify/claim?req=${id}&next=${encodeURIComponent(next)}`,
      { redirect: "manual" },
    );
    expect(claim.status).toBe(302);
    expect(claim.headers.get("location")).toBe(next);
  });

  test("wrong code outside the window still returns the 403 miss page and creates no request", async () => {
    const { app, loginRequests } = setup();
    const res = await app.request("/public/verify?code=zzzzzzzzzzzz");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("队伍码不正确");
    expect(loginRequests.listAll().length).toBe(0);
  });

  test("inside the login window no approval request is ever created", async () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }]);
    const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
    const cfg = { ...loadConfigWithSecret(), teamLogin: { start: "", end: "" } };
    const app = createApp(cfg, {
      dataDir,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
      loginRequests,
    });

    const res = await app.request(`/public/verify?code=${login.codeOf.icpc1}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(loginRequests.listAll().length).toBe(0);
  });
});

describe("settings hot reload", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "server-hot-reload-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a PUT that closes the login window takes effect on the same app instance", async () => {
    const store = new ConfigStore({ ...loadConfigWithSecret(), teamLogin: { start: "", end: "" } });
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }]);
    const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
    const app = createApp(store, {
      dataDir,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
      loginRequests,
    });

    // Window open: the valid code logs in directly.
    const open = await app.request(`/public/verify?code=${login.codeOf.icpc1}`, { redirect: "manual" });
    expect(open.status).toBe(302);
    expect(loginRequests.listAll().length).toBe(0);

    // Close the window in the past through the admin API (same instance).
    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ teamLogin: { start: "", end: "2000-01-01T00:00:00Z" } }),
    });
    expect(put.status).toBe(200);
    expect((await put.json() as { note?: string }).note).toBe("已保存，立即生效");

    const closed = await app.request(`/public/verify?code=${login.codeOf.icpc1}`, { redirect: "manual" });
    expect(closed.status).toBe(200);
    expect(await closed.text()).toContain("等待管理员审批");
    expect(loginRequests.listPending().length).toBe(1);

    // GET reflects the live values too.
    const view = await (await app.request("/manage/api/v2/settings", { headers: await authHeaders(store.current, dataDir) })).json();
    expect((view as { teamLogin: unknown }).teamLogin).toEqual({ start: "", end: "2000-01-01T00:00:00Z" });
  });

  test("a ConfigStore passed to createApp is updated in place by a PUT", async () => {
    const store = new ConfigStore({ ...loadConfigWithSecret(), teamLogin: { start: "", end: "" } });
    const app = createApp(store, { dataDir });
    const changes: string[] = [];
    store.onChange((next) => changes.push(next.teamLogin.end));

    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ teamLogin: { end: "2001-01-01T00:00:00Z" } }),
    });
    expect(put.status).toBe(200);
    expect(store.current.teamLogin.end).toBe("2001-01-01T00:00:00Z");
    expect(changes).toEqual(["2001-01-01T00:00:00Z"]);
  });

  test("a PUT that sets a new contest id auto-syncs teams once in the background", async () => {
    const store = new ConfigStore({ ...loadConfigWithSecret(), balloon: { contestId: "", pollIntervalSeconds: 30 } });
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    const contestIds: string[] = [];
    const client = {
      getOrganizations: async () => [],
      getAllTeams: async () => [{ id: "1", icpc_id: "t1", name: "Team One" }],
      getContests: async () => [{ id: "C1", name: "比赛一" }],
      getGroups: async () => [],
      getUsers: async () => [],
      getTeams: async (cid: string) => {
        contestIds.push(cid);
        return [{ id: "1", icpc_id: "t1", name: "Team One" }];
      },
    } as unknown as DjClient;
    const app = createApp(store, { dataDir, djClient: client, teamsDir });

    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ balloon: { contestId: "C1" } }),
    });
    expect(put.status).toBe(200);

    // The sync runs in the background; poll until the team table lands.
    const deadline = Date.now() + 2000;
    while (teamsDir.load().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(contestIds).toEqual(["C1"]);
    expect(teamsDir.load()[0]).toMatchObject({ name: "Team One" });

    // A second PUT with the same id must not trigger another sync.
    const again = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ balloon: { contestId: "C1" } }),
    });
    expect(again.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(contestIds).toEqual(["C1"]);
  });

  test("a PUT that only changes the poll interval does not sync teams", async () => {
    const store = new ConfigStore({ ...loadConfigWithSecret(), balloon: { contestId: "C1", pollIntervalSeconds: 30 } });
    const contestIds: string[] = [];
    const client = {
      getTeams: async (cid: string) => {
        contestIds.push(cid);
        return [];
      },
    } as unknown as DjClient;
    const app = createApp(store, { dataDir, djClient: client });

    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ balloon: { pollIntervalSeconds: 60 } }),
    });
    expect(put.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(contestIds).toEqual([]);
  });

  test("replacing print.token hot-reloads the print callback auth", async () => {
    const store = new ConfigStore({ ...loadConfigWithSecret(), print: { token: "old-token", forwardUrl: "" } });
    const app = createApp(store, { dataDir });

    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: await authHeaders(store.current, dataDir),
      body: JSON.stringify({ print: { token: "new-token" } }),
    });
    expect(put.status).toBe(200);

    const form = () => {
      const fd = new FormData();
      fd.set("file", new File([Buffer.from("int main() { return 0; }")], "main.cpp"));
      fd.set("original", "main.cpp");
      return fd;
    };
    const stale = await app.request("/print", { method: "POST", headers: { "org.domjudge.print-token": "old-token" }, body: form() });
    expect(stale.status).toBe(403);
    const fresh = await app.request("/print", { method: "POST", headers: { "org.domjudge.print-token": "new-token" }, body: form() });
    expect(fresh.status).toBe(200);
  });
});

describe("admin login-request review API", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "server-login-req-api-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const makeCfg = () => ({
    ...loadConfigWithSecret(),
    teamLogin: { start: "", end: "2000-01-01T00:00:00Z" },
  });

  /** Two teams so the "recent" ordering (requestedAt desc) is meaningful. */
  const setup = () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }, { teamId: "icpc2" }]);
    const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
    const bus = new SseBus();
    const cfg = makeCfg();
    const app = createApp(cfg, {
      dataDir,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
      loginRequests,
      bus,
    });
    const teamLogin = (code: string) => app.request(`/public/verify?code=${code}`, { redirect: "manual" });
    const auth = () => authHeaders(cfg, dataDir);
    const decide = async (id: string, decision: unknown) =>
      app.request(`/manage/api/v2/login-requests/${id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(await auth()) },
        body: JSON.stringify({ decision }),
      });
    return {
      app,
      cfg,
      login,
      loginRequests,
      bus,
      code1: login.codeOf.icpc1,
      code2: login.codeOf.icpc2,
      teamLogin,
      auth,
      decide,
    };
  };

  test("both endpoints reject unauthenticated requests with 401", async () => {
    const { app } = setup();
    const list = await app.request("/manage/api/v2/login-requests");
    expect(list.status).toBe(401);
    const post = await app.request("/manage/api/v2/login-requests/any/decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(post.status).toBe(401);
  });

  test("GET returns pending and recent lists; decisions move requests to recent, newest first", async () => {
    const { app, teamLogin, auth, decide, code1, code2, loginRequests } = setup();
    await teamLogin(code1);
    await teamLogin(code2);
    const [r2, r1] = loginRequests.listPending(); // store prepends: newest first
    expect(r1.teamId).toBe("icpc1");
    expect(r2.teamId).toBe("icpc2");

    const initial = await (await app.request("/manage/api/v2/login-requests", { headers: await auth() })).json();
    expect(initial.pending.map((r: { teamId: string }) => r.teamId).sort()).toEqual(["icpc1", "icpc2"]);
    expect(initial.recent).toEqual([]);

    const approvedRes = await decide(r1.id, "approved");
    expect(approvedRes.status).toBe(200);
    const approved = await approvedRes.json();
    expect(approved.id).toBe(r1.id);
    expect(approved.status).toBe("approved");
    expect(typeof approved.decidedAt).toBe("string");
    await decide(r2.id, "rejected");

    const after = await (await app.request("/manage/api/v2/login-requests", { headers: await auth() })).json();
    expect(after.pending).toEqual([]);
    // both are stamped "now", so ordering is decided by requestedAt desc; r2 was created last.
    expect(after.recent.map((r: { teamId: string }) => r.teamId)).toEqual(["icpc2", "icpc1"]);
    const times = after.recent.map((r: { requestedAt: string }) => Date.parse(r.requestedAt));
    expect(times[0]).toBeGreaterThanOrEqual(times[1]);
  });

  test("recent is capped at 50 and holds every decided request, claimed included", async () => {
    const { app, auth, loginRequests } = setup();
    // 55 decided + 1 still pending; seeding the store directly keeps this fast.
    for (let i = 0; i < 55; i++) {
      const r = loginRequests.create({ teamId: `icpc${i}`, teamCode: `code${i}`, teamName: `Team ${i}`, ip: null });
      loginRequests.decide(r.id, i % 2 === 0 ? "approved" : "rejected");
    }
    loginRequests.create({ teamId: "pending-team", teamCode: "pending-code", teamName: "Pending", ip: null });
    // A claimed (already consumed) request stays in history: it is decided, not pending.
    const claimed = loginRequests.create({ teamId: "claimed-team", teamCode: "claimed-code", teamName: "Claimed", ip: null });
    loginRequests.decide(claimed.id, "approved");
    loginRequests.consume(claimed.id);

    const body = await (await app.request("/manage/api/v2/login-requests", { headers: await auth() })).json();
    expect(body.pending.length).toBe(1);
    expect(body.pending[0].teamId).toBe("pending-team");
    // 56 decided entries, newest (the claimed one) first, capped at 50.
    expect(body.recent.length).toBe(50);
    expect(body.recent[0]).toMatchObject({ teamId: "claimed-team", status: "claimed" });
    expect(body.recent.every((r: { status: string }) => r.status !== "pending")).toBe(true);
  });

  test("decision on an unknown id is 404 and a bad decision value is 400", async () => {
    const { teamLogin, decide, code1, loginRequests } = setup();
    await teamLogin(code1);
    const id = loginRequests.listPending()[0].id;

    expect((await decide("no-such-request", "approved")).status).toBe(404);
    for (const bad of ["pending", "claimed", "", 42, null]) {
      const res = await decide(id, bad);
      expect(res.status).toBe(400);
    }
    // no bad decision leaked through: the request is still pending
    expect(loginRequests.get(id)?.status).toBe("pending");

    const okRes = await decide(id, "rejected");
    expect((await okRes.json()).status).toBe("rejected");
    // already decided: the store only mutates pending requests, so the
    // request is unchanged and there is no pending request left to decide
    expect((await decide(id, "approved")).status).toBe(404);
    expect(loginRequests.get(id)?.status).toBe("rejected");
  });

  test("a new approval request publishes a login-request event on the admin channel", async () => {
    const { app, bus, teamLogin, code1, code2, loginRequests } = setup();
    const events: Array<{ event: string; data: unknown }> = [];
    const off = bus.subscribe("admin", (e) => events.push(e));

    await teamLogin(code1);
    expect(events.length).toBe(1);
    expect(events[0].event).toBe("login-request");
    expect(events[0].data).toMatchObject({ teamId: "icpc1", status: "pending" });

    // re-submitting the same code reuses the pending request → no second event
    await teamLogin(code1);
    expect(events.length).toBe(1);
    // …but another team's request does publish
    await teamLogin(code2);
    expect(events.length).toBe(2);

    // wrong codes never reach the approval store
    await teamLogin("zzzzzzzzzzzz");
    expect(events.length).toBe(2);
    expect(loginRequests.listAll().length).toBe(2);
    off();
  });

  test("the admin SSE stream carries the login-request event", async () => {
    const { app, cfg, teamLogin, code1 } = setup();
    const token = (await authHeaders(cfg, dataDir)).authorization.slice("Bearer ".length);
    const controller = new AbortController();
    const res = await app.request(`/manage/api/v2/events?token=${encodeURIComponent(token)}`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);

    await teamLogin(code1);
    const reader = res.body!.getReader();
    let text = "";
    // The ping frame is written first, so the login-request frame follows it.
    while (!text.includes("login-request")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(text).toContain("event: login-request");
    expect(text).toContain(`"teamId":"icpc1"`);
  });
});

const TEAMS_JSON = [
  { id: "t1", icpc_id: "icpc1", name: "Team X", location: { description: "A-101" } },
];
const PROBLEMS_JSON = [{ id: "p1", label: "A", name: "Alpha" }];
const BALLOONS_JSON = [
  { balloonid: 1, time: "2026-01-01T00:00:00Z", problem: "p1", contestproblem: { id: "p1", label: "A" }, teamid: "t1", done: false },
];
const CONTEST_API: Record<string, unknown> = {
  // The contest-independent directory sync (organizations → teams → contests →
  // each contest's teams → groups → users) reads these too.
  "/api/v4/organizations": [{ id: "o1", name: "组织一" }],
  "/api/v4/teams": TEAMS_JSON,
  "/api/v4/contests": [{ id: "C1", name: "比赛一" }],
  "/api/v4/contests/C1/groups": [{ id: "1", name: "正式组" }],
  "/api/v4/users": [],
  "/api/v4/contests/C1/teams": TEAMS_JSON,
  "/api/v4/contests/C1/problems": PROBLEMS_JSON,
  // Balloon tasks come from this endpoint only (Task 4); the judgements /
  // submissions entries stay so any accidental synthesis would still show.
  "/api/v4/contests/C1/balloons": BALLOONS_JSON,
  "/api/v4/contests/C1/judgements": [
    { id: "j1", submission: "s1", judgement_type_id: "correct" },
  ],
  "/api/v4/contests/C1/judgement-types": [{ id: "correct", sorting_key: "correct" }],
  "/api/v4/contests/C1/submissions": [
    { id: "s1", problem: "p1", language: "cpp", team: "t1", time: "2026-01-01T00:00:00Z" },
  ],
};

const upstreamRequests: Array<{ method: string; path: string; login?: string | null }> = [];
const upstream = Bun.serve({
  port: 0,
  fetch: (req) => {
    const path = new URL(req.url).pathname;
    upstreamRequests.push({ method: req.method, path, login: req.headers.get("x-domjudge-login") });
    const data = CONTEST_API[path];
    if (data !== undefined) return Response.json(data);
    return new Response("upstream-ok", { status: 200 });
  },
});
afterAll(() => upstream.stop(true));

describe("DoD: full verify → proxy → print → admin chain", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "server-dod-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const makeCfg = () => ({
    ...loadConfigWithSecret(),
    jwt: { secret: "dod-test-secret", ttlSeconds: 3600 },
    domjudge: {
      baseUrl: `http://127.0.0.1:${upstream.port}`,
      adminUser: "admin",
      adminPassword: "pw",
      timeoutSeconds: 10,
    },
    teamLogin: { start: "", end: "" },
    print: { token: "print-tok", forwardUrl: "" },
  });

  test("verify → cookie → proxy hit → print count share one app instance", async () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }]);
    // The proxy injects the password this tool set for the signed account.
    login.accountsDir.setPassword("icpc1", "dj-icpc1", "team-pw");
    const teamCode = login.codeOf.icpc1;
    const printLog = new PrintLog(join(dataDir, "print-log.json"));
    const app = createApp(makeCfg(), {
      dataDir,
      printLog,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
    });

    // 1. verify issues the team-token cookie carrying the team id and account
    const verifyRes = await app.request(`/public/verify?code=${teamCode}`, { redirect: "manual" });
    expect(verifyRes.status).toBe(302);
    const setCookie = verifyRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("cxtool-token=");
    const token = /cxtool-token=([^;]+)/.exec(setCookie)?.[1] ?? "";
    const payload = await verifyTeamToken("dod-test-secret", token);
    expect(payload?.sub).toBe("icpc1");
    expect(payload?.account).toBe("dj-icpc1");

    // 2. the cookie lets the root DOMjudge proxy reach the mock upstream, and
    // the account claim drives the passwordless login at /login
    const serving = new Hono().route(CONTEXT_PATH, app);
    const dispatch = makeRootDispatch(serving, makeCfg(), login.accountsDir);
    const proxied = await dispatch(
      new Request("http://s.test/login", { headers: { cookie: `cxtool-token=${token}` } }),
    );
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toBe("upstream-ok");
    expect(upstreamRequests).toContainEqual({ method: "GET", path: "/login", login: "dj-icpc1" });

    // 3. a print submission is counted (no PDF, no print queue)
    const form = new FormData();
    form.set("file", new File(["int main() { return 0; }"], "main.cpp"));
    form.set("original", "main.cpp");
    form.set("location", "A-101");
    form.set("teamname", "Team X");
    form.set("teamid", "t1");
    const printRes = await app.request("/print", {
      method: "POST",
      headers: { "org.domjudge.print-token": "print-tok" },
      body: form,
    });
    expect(printRes.status).toBe(200);
    expect(await printRes.json()).toEqual({ ok: true });
    const rows = printLog.list();
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      teamId: "t1",
      orgId: null,
      teamName: "Team X",
      seat: null,
      filename: "main.cpp",
      forwarded: false,
    });

    // 4. the retired print-task admin routes are gone, not a dead route table
    const removed = await app.request("/manage/api/v2/print-tasks", {
      headers: await authHeaders(makeCfg(), dataDir),
    });
    expect(removed.status).toBe(404);
  });

  test("a print forwards to the covering manager's own URL, not the global fallback", async () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "t1", orgId: "o1" }]);
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    const created = managers.create({
      username: "org1",
      password: "org1-pass",
      role: "org",
      orgIds: ["o1"],
    });
    if (!created.ok) throw new Error(`manager create failed: ${created.reason}`);
    managers.update("org1", { printForwardUrl: "http://college.test/print/route" });

    const printLog = new PrintLog(join(dataDir, "print-log.json"));
    // The global address is configured too: the owner must still win.
    const cfg = makeCfg();
    cfg.print = { token: "print-tok", forwardUrl: "http://global.test/print/fallback" };
    const app = createApp(cfg, {
      dataDir,
      managers,
      printLog,
      teamsDir: login.teamsDir,
    });

    const calls: string[] = [];
    const globals = globalThis as unknown as { fetch: typeof fetch };
    const saved = globals.fetch;
    globals.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("The code has been submitted. Code Print ID: t1#1");
    }) as typeof fetch;
    try {
      const form = new FormData();
      form.set("file", new File(["int main() { return 0; }"], "main.cpp"));
      form.set("original", "main.cpp");
      form.set("location", "A-101");
      form.set("teamname", "Team One");
      form.set("teamid", "t1");
      const res = await app.request("/print", {
        method: "POST",
        headers: { "org.domjudge.print-token": "print-tok" },
        body: form,
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Code Print ID: t1#1");
    } finally {
      globals.fetch = saved;
    }

    expect(calls).toEqual(["http://college.test/print/route"]);
    expect(printLog.list()[0]).toMatchObject({
      teamId: "t1",
      orgId: "o1",
      forwarded: true,
      route: "manager",
      manager: "org1",
    });
  });

  test("verify → proxy chain works through the fixed /wxt mount", async () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc2" }]);
    const teamCode = login.codeOf.icpc2;
    const cfg = makeCfg();
    const serving = new Hono().route(
      CONTEXT_PATH,
      createApp(cfg, {
        dataDir,
        codes: login.codes,
        teamsDir: login.teamsDir,
        accountsDir: login.accountsDir,
        orgsDir: login.orgsDir,
      }),
    );
    const dispatch = makeRootDispatch(serving, cfg, login.accountsDir);

    const verifyRes = await dispatch(
      new Request(`http://s.test${CONTEXT_PATH}/public/verify?code=${teamCode}`, { redirect: "manual" }),
    );
    expect(verifyRes.status).toBe(302);
    expect(verifyRes.headers.get("location")).toBe("/");
    const setCookie = verifyRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("Path=/");
    const token = /cxtool-token=([^;]+)/.exec(setCookie)?.[1] ?? "";

    // DOMjudge lives at the site root now; the mounted /wxt app is not involved.
    const proxied = await dispatch(
      new Request("http://s.test/anything", {
        headers: { cookie: `cxtool-token=${token}; DOMjudgeSID=keep` },
      }),
    );
    expect(proxied.status).toBe(200);
    expect(await proxied.text()).toBe("upstream-ok");
    expect(upstreamRequests).toContainEqual({ method: "GET", path: "/anything", login: null });
  });

  test("every successful verify appends a login-history entry, newest first", async () => {
    const login = makeLoginDeps(dataDir, [{ teamId: "icpc1" }, { teamId: "icpc2" }]);
    const code1 = login.codeOf.icpc1;
    const code2 = login.codeOf.icpc2;
    const history = new LoginHistoryStore(join(dataDir, "hist.json"));
    const app = createApp(makeCfg(), {
      dataDir,
      loginHistory: history,
      codes: login.codes,
      teamsDir: login.teamsDir,
      accountsDir: login.accountsDir,
      orgsDir: login.orgsDir,
    });

    await app.request(`/public/verify?code=${code1}`, { redirect: "manual" });
    await app.request(`/public/verify?code=${code2}`, { redirect: "manual" });

    const res = await app.request("/manage/api/v2/login-history", {
      headers: await authHeaders(makeCfg(), dataDir),
    });
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ teamId: string; teamCode: string; at: string; ip: string | null }>;
    expect(rows.map((r) => r.teamId)).toEqual(["icpc2", "icpc1"]);
    expect(rows[0].teamCode).toBe(code2);
    expect(rows.every((r) => typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)))).toBe(true);
  });

  test("wrong team code never issues a cookie", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const res = await app.request("/public/verify?code=zzzzzzzzzzzz");
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  /** Waits for the background directory sync a settings PUT kicks off. */
  async function waitForTeams(teamsDir: TeamDirectory, deadlineMs = 2000): Promise<TeamRecord[]> {
    const deadline = Date.now() + deadlineMs;
    while (teamsDir.load().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    return teamsDir.load();
  }

  test("a settings sync refreshes the balloon service team lookups", async () => {
    const cfg = makeCfg();
    const client = new DjClient(cfg.domjudge);
    const bus = new SseBus();
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    const balloonService = new BalloonService({
      client,
      store: new JsonStore(join(dataDir, "balloon-tasks.json"), []),
      bus,
      contestId: "C1",
      pollIntervalSeconds: 30,
      schedule: () => {}, // no background polling in tests
    });
    const app = createApp(cfg, { dataDir, djClient: client, teamsDir, balloonService });

    // Task 12 removed /teams/sync; setting the contest id is the remaining sync
    // trigger (Task 14 replaces it with /settings/sync).
    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authHeaders(cfg, dataDir)) },
      body: JSON.stringify({ balloon: { contestId: "C1" } }),
    });
    expect(put.status).toBe(200);
    const synced = await waitForTeams(teamsDir);
    expect(synced[0]).toMatchObject({ id: "t1", name: "Team X", seat: "A-101" });

    // pollOnce reads the balloons API and resolves team name/location plus the
    // contestproblem label from the local team table.
    const created = await balloonService.pollOnce();
    expect(created).toBe(1);
    const tasks = await (await app.request("/manage/api/v2/balloon-tasks", { headers: await authHeaders(cfg, dataDir) })).json();
    expect(tasks.length).toBe(1);
    expect(tasks[0]).toMatchObject({
      id: "1",
      teamName: "Team X",
      problemLabel: "A",
      location: "A-101",
      status: "pending",
    });
    expect(tasks[0].createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  // Old behaviour synthesized tasks from AC judgements; Task 4 reads DOMjudge's
  // balloons API instead, so a problems-endpoint failure cannot affect them
  // (there is no label mapping left to silently skip) and the failed endpoint
  // is simply never called.
  test("a settings sync tolerates a problems endpoint failure without touching balloon tasks", async () => {
    const cfg = makeCfg();
    let problemsCalled = 0;
    const client = {
      getOrganizations: async () => [],
      getAllTeams: async () => TEAMS_JSON,
      getContests: async () => [{ id: "C1", name: "比赛一" }],
      getGroups: async () => [],
      getUsers: async () => [],
      getTeams: async () => TEAMS_JSON,
      getProblems: async () => {
        problemsCalled++;
        throw new Error("problems endpoint down");
      },
      getBalloons: async () => BALLOONS_JSON,
      getJudgements: async () => {
        throw new Error("balloon tasks must not be synthesized from judgements");
      },
      getSubmissions: async () => {
        throw new Error("balloon tasks must not be synthesized from submissions");
      },
    } as unknown as DjClient;
    const bus = new SseBus();
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    const balloonService = new BalloonService({
      client,
      store: new JsonStore(join(dataDir, "balloon-tasks-fail.json"), []),
      bus,
      contestId: "C1",
      pollIntervalSeconds: 30,
      schedule: () => {},
    });
    const app = createApp(cfg, { dataDir, djClient: client, teamsDir, balloonService });

    const put = await app.request("/manage/api/v2/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authHeaders(cfg, dataDir)) },
      body: JSON.stringify({ balloon: { contestId: "C1" } }),
    });
    expect(put.status).toBe(200);
    await waitForTeams(teamsDir);
    expect(problemsCalled).toBe(0);

    const created = await balloonService.pollOnce();
    expect(created).toBe(1);
    expect(balloonService.list()[0]).toMatchObject({ id: "1", problemLabel: "A", teamName: "Team X" });
  });
});

describe("admin root, assets and retired paths", () => {
  let dataDir: string;
  const makeCfg = () => ({
    ...loadConfig("/nonexistent/settings.json"),
    jwt: { secret: "test-secret", ttlSeconds: 3600 },
  });
  const makeApp = () => new Hono().route("/wxt", createApp(makeCfg(), { dataDir }));

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "root-route-data-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("bare /wxt redirects to the console", async () => {
    const res = await makeApp().request("/wxt", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage");
  });

  test("/wxt/ with a trailing slash redirects too", async () => {
    const res = await makeApp().request("/wxt/", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage");
  });

  test("a retired /dj path answers 404 instead of the console", async () => {
    const app = makeApp();
    for (const path of ["/wxt/dj", "/wxt/dj/", "/wxt/dj/verify", "/wxt/dj/print"]) {
      expect((await app.request(path)).status).toBe(404);
    }
  });

  test("the root proxy still sends a human at /dj to the verify page", async () => {
    const dispatch = makeRootDispatch(makeApp(), makeCfg());
    const res = await dispatch(new Request("http://s.test/dj/verify", { redirect: "manual" }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/wxt/public/verify?next=");
  });

  test("serves the vendored element-plus stylesheet", async () => {
    const res = await makeApp().request("/wxt/manage/assets/element-plus/index.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(await res.text()).toContain(".el-button");
  });

  test("serves the vue global build with a javascript content type", async () => {
    const res = await makeApp().request("/wxt/manage/assets/vue/vue.global.prod.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect((await res.text()).length).toBeGreaterThan(100_000);
  });

  test.each([
    ["/wxt/manage/assets/element-plus/nope.js", 404],
    // ".." (and its %2e%2e spelling) collapses during URL parsing, so these
    // arrive as /wxt/etc/passwd: two arbitrary segments, i.e. a gateway URL,
    // which refuses an unknown manager with 401. Either way no file is served.
    ["/wxt/manage/assets/%2e%2e/%2e%2e/etc/passwd", 401],
    ["/wxt/manage/assets/../../etc/passwd", 401],
    // An encoded separator is not split by the URL parser, so this one keeps its
    // single asset segment and reaches the whitelist with a name that decodes to
    // "../../etc/passwd": a plain 404, and no file bytes.
    ["/wxt/manage/assets/..%2f..%2fetc/passwd", 404],
  ])("GET %s is not served", async (path, status) => {
    const res = await makeApp().request(path);
    expect(res.status).toBe(status);
    expect(await res.text()).not.toContain("root:");
  });

  test("team verify page is served, not swallowed by a fallback", async () => {
    const res = await makeApp().request("/wxt/public/verify");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("请输入屏幕上显示的队伍码开始登录");
  });

  test("POST /wxt/print is reachable (no token → PROXY 403)", async () => {
    const res = await makeApp().request("/wxt/print", { method: "POST" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "invalid print token" });
  });

  test("an unknown manage API route is still gated as JSON, not html", async () => {
    const res = await makeApp().request("/wxt/manage/api/v2/no-such-route");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  test.each([
    "/wxt/manage/api/teams",
    "/wxt/manage/api/v1/teams",
    "/wxt/manage/api/v3/teams",
    "/wxt/manage/api/V2/teams",
  ])("the un-versioned or wrong-version API path %s is 404 (no alias, no fallback)", async (path) => {
    const res = await makeApp().request(path);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("<!doctype");
  });
});
