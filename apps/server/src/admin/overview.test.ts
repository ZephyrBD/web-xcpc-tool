import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadConfig, type Config } from "../config";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "./auth";
import { createApp } from "../server";
import { ManagerStore } from "../managers/store";
import { BalloonService, type BalloonTask } from "../balloon/service";
import { DjClient, type DjBalloon } from "../domjudge/client";
import { PrintLog } from "../print/forward";
import { LoginRequestStore } from "../auth/loginRequests";
import { JsonStore } from "../store/store";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { SseBus } from "../sse/bus";

const CONTEST = "c1";

/** The middle segment of the fake DOMjudge origin: must never reach a response. */
const DJ_ADMIN_PASSWORD = "dj-admin-secret";
const DJ_BASE_URL = "https://dj.internal.example";

const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "overview-test-secret", ttlSeconds: 3600 },
  domjudge: { baseUrl: DJ_BASE_URL, adminUser: "djadmin", adminPassword: DJ_ADMIN_PASSWORD, timeoutSeconds: 5 },
  balloon: { contestId: CONTEST, pollIntervalSeconds: 30 },
});

function teamRecord(id: string, name: string, orgId: string | null): TeamRecord {
  return {
    id,
    icpcId: null,
    name,
    displayName: null,
    orgId,
    groupIds: [],
    seat: null,
    contestIds: [],
    members: [],
  };
}

type OverviewBody = {
  downstream: { server: string; yaml: string };
  loginRequests: Array<{ id: string; teamId: string; orgId: string | null; status: string }>;
  balloons: { delivered: number; pending: number };
  prints: { total: number; recent: Array<{ teamId: string; orgId: string | null }> };
  teams: { total: number; withoutOrg: number };
};

const login = (app: ReturnType<typeof createApp>, username: string, password: string) =>
  app.request(`${MANAGE_API_PREFIX}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });

const cookieOf = async (app: ReturnType<typeof createApp>, username: string, password: string) => {
  const res = await login(app, username, password);
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
};

/**
 * Two teams in different orgs, one team with no org, one login request and one
 * print row per team, two live balloons (one per org) and one legacy balloon
 * row that has no teamId at all. Every data source therefore has a row that an
 * org admin must not see.
 */
describe("GET /manage/api/v2/overview", () => {
  let dataDir: string;
  let cfg: Config;
  let managers: ManagerStore;
  let app: ReturnType<typeof createApp>;
  let superHeaders: Record<string, string>;
  let orgHeaders: Record<string, string>;
  let requestIds: Record<string, string>;
  let posted: string[];
  let balloonStore: JsonStore<BalloonTask[]>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "overview-api-"));
    cfg = makeCfg();

    managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "super1", password: "super-pass", role: "super", orgIds: [] });
    managers.create({ username: "org1", password: "org-pass", role: "org", orgIds: ["o1"] });

    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    teamsDir.replace([
      teamRecord("t1", "队伍一", "o1"),
      teamRecord("t2", "队伍二", "o2"),
      teamRecord("t3", "队伍三", null),
    ]);

    const loginRequests = new LoginRequestStore(join(dataDir, "login-requests.json"));
    const r1 = loginRequests.create({ teamId: "t1", teamCode: "c-t1", teamName: "队伍一", orgId: "o1", orgName: "组织一", ip: null });
    const r2 = loginRequests.create({ teamId: "t2", teamCode: "c-t2", teamName: "队伍二", orgId: "o2", orgName: "组织二", ip: null });
    loginRequests.create({ teamId: "t3", teamCode: "c-t3", teamName: "队伍三", orgId: null, orgName: null, ip: null });
    requestIds = { o1: r1.id, o2: r2.id };

    const printLog = new PrintLog(join(dataDir, "print-log.json"));
    const print = (teamId: string, orgId: string | null, at: string) =>
      printLog.append({
        teamId,
        orgId,
        teamName: `team ${teamId}`,
        seat: null,
        filename: `${teamId}.cpp`,
        at,
        ip: null,
        forwarded: false,
      });
    print("t1", "o1", "2026-11-27T09:00:00.000Z");
    print("t2", "o2", "2026-11-27T09:05:00.000Z");
    print("gone", null, "2026-11-27T09:10:00.000Z");

    // A row written before BalloonTask carried teamId: it must stay super-only
    // rather than be attributed by team name.
    balloonStore = new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks.json"), []);
    balloonStore.save([
      {
        id: "legacy-7",
        contestId: CONTEST,
        problemLabel: "C",
        teamName: "队伍一",
        location: null,
        status: "pending",
        createdAt: "2026-01-01T00:00:00.000Z",
        balloonId: null,
      },
    ]);
    const balloons: DjBalloon[] = [
      { balloonid: 101, teamid: "t1", contestproblem: { label: "A" }, done: false },
      { balloonid: 102, teamid: "t2", contestproblem: { label: "B" }, done: true },
    ];
    posted = [];
    const djClient = {
      getBalloons: async () => balloons,
      markBalloonDone: async (_contestId: string, id: string) => {
        posted.push(id);
        return null;
      },
    } as unknown as DjClient;
    const balloonService = new BalloonService({
      client: djClient,
      store: balloonStore,
      bus: new SseBus(),
      contestId: CONTEST,
      pollIntervalSeconds: 30,
      teams: [{ id: "t1", name: "队伍一" }, { id: "t2", name: "队伍二" }],
      schedule: () => {},
    });
    // Fill in the two live rows (with teamId) and leave the legacy row stale.
    await balloonService.pollOnce();

    app = createApp(cfg, { dataDir, managers, teamsDir, loginRequests, printLog, balloonService, balloonTasks: balloonStore });
    superHeaders = await adminAuthHeaders(cfg, managers, "super1");
    orgHeaders = await adminAuthHeaders(cfg, managers, "org1");
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const overview = async (headers: Record<string, string>, init?: RequestInit) => {
    const res = await app.request(`${MANAGE_API_PREFIX}/overview`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    expect(res.status).toBe(200);
    return (await res.json()) as OverviewBody;
  };

  test("the overview is gated like every other API route", async () => {
    const res = await app.request(`${MANAGE_API_PREFIX}/overview`);
    expect(res.status).toBe(401);
  });

  test("a super admin sees every org's rows and totals", async () => {
    const body = await overview(superHeaders);
    expect(body.loginRequests).toHaveLength(3);
    expect(body.loginRequests.map((r) => r.orgId).sort()).toEqual([null, "o1", "o2"]);
    // 101 is the only live pending balloon; the legacy row is stale (DOMjudge
    // stopped listing it), so it is neither pending nor delivered; 102 is
    // delivered.
    expect(body.balloons).toEqual({ delivered: 1, pending: 1 });
    expect(body.prints.total).toBe(3);
    // newest first
    expect(body.prints.recent.map((r) => r.teamId)).toEqual(["gone", "t2", "t1"]);
    expect(body.teams).toEqual({ total: 3, withoutOrg: 1 });
    expect(body.downstream.server).toBe("http://localhost/wxt/super1/");
  });

  test("overview counts are scoped to the caller's orgs", async () => {
    const body = await overview(orgHeaders);
    expect(body.loginRequests.map((r) => r.orgId)).toEqual(["o1"]);
    expect(body.prints.total).toBe(1);
    expect(body.prints.recent.map((r) => r.teamId)).toEqual(["t1"]);
    expect(body.teams).toEqual({ total: 1, withoutOrg: 0 });
    expect(body.downstream.server).toBe("http://localhost/wxt/org1/");
  });

  test("balloon counts are scoped by the new teamId, and legacy rows without one are super-only", async () => {
    // org admin o1: only t1's balloon, never t2's (o2) and never the legacy row
    // whose row has no teamId (its teamName is "队伍一" and must not be trusted).
    const org = await overview(orgHeaders);
    expect(org.balloons).toEqual({ delivered: 0, pending: 1 });

    // The super admin sees the stale legacy row in the row list, but it is
    // counted in neither bucket: it is gone from DOMjudge, so it is not a
    // balloon waiting to be handed out (and it was never delivered).
    const superBody = await overview(superHeaders);
    expect(superBody.balloons).toEqual({ delivered: 1, pending: 1 });
  });

  test("balloon counts ignore rows belonging to another contest", async () => {
    balloonStore.save([
      ...balloonStore.load(),
      {
        id: "999",
        contestId: "other-contest",
        problemLabel: "D",
        teamName: "外队",
        teamId: "t1",
        location: null,
        status: "pending",
        createdAt: "2026-01-02T00:00:00.000Z",
        balloonId: 999,
      },
    ]);

    const body = await overview(superHeaders);
    expect(body.balloons).toEqual({ delivered: 1, pending: 1 });
  });

  test("balloon counts ignore another contest's rows even without a balloon service", async () => {
    // No poller in the deps: the overview reads the raw store, and must still
    // count only the configured contest's rows — never whatever an older
    // contest left in the file.
    balloonStore.save([
      { id: "11", contestId: CONTEST, problemLabel: "A", teamName: "队伍一", teamId: "t1", location: null, status: "pending", createdAt: "x", balloonId: 11 },
      { id: "12", contestId: "old-contest", problemLabel: "B", teamName: "队伍二", teamId: "t2", location: null, status: "pending", createdAt: "x", balloonId: 12 },
    ]);
    const readOnly = createApp(cfg, { dataDir, managers, balloonTasks: balloonStore });
    const headers = await adminAuthHeaders(cfg, managers, "super1");
    const res = await readOnly.request(`${MANAGE_API_PREFIX}/overview`, { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as OverviewBody;
    expect(body.balloons).toEqual({ delivered: 0, pending: 1 });
  });

  test("the downstream template uses the caller's forwarded origin", async () => {
    const body = await overview(superHeaders, {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "contest.example.com" },
    });
    expect(body.downstream.server).toBe("https://contest.example.com/wxt/super1/");
    expect(body.downstream.yaml).toContain("server: https://contest.example.com/wxt/super1/<识别Token>/");
    expect(body.downstream.yaml).toContain("contestId: c1");
  });

  test("the overview JSON never contains a DOMjudge password", async () => {
    for (const headers of [superHeaders, orgHeaders]) {
      const res = await app.request(`${MANAGE_API_PREFIX}/overview`, { headers });
      expect(res.status).toBe(200);
      const text = JSON.stringify((await res.json()) as unknown);
      expect(text).not.toContain(DJ_ADMIN_PASSWORD);
      expect(text).not.toContain("adminPassword");
      // The upstream address is operator-only too: the downstream URL is ours.
      expect(text).not.toContain(DJ_BASE_URL);
      expect(text).not.toContain("djadmin");
    }
  });

  test("an org admin cannot decide another org's login request", async () => {
    const denied = await app.request(`${MANAGE_API_PREFIX}/login-requests/${requestIds.o2}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({ decision: "approved" }),
    });
    // 403, not 404: the row exists, it is simply outside this admin's orgs.
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "forbidden" });

    // A rejected request is a silent no-op, so prove nothing was written.
    const rows = await app.request(`${MANAGE_API_PREFIX}/overview`, { headers: superHeaders });
    const body = (await rows.json()) as OverviewBody;
    expect(body.loginRequests.find((r) => r.id === requestIds.o2)?.status).toBe("pending");

    const allowed = await app.request(`${MANAGE_API_PREFIX}/login-requests/${requestIds.o1}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(allowed.status).toBe(200);

    const bySuper = await app.request(`${MANAGE_API_PREFIX}/login-requests/${requestIds.o2}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...superHeaders },
      body: JSON.stringify({ decision: "rejected" }),
    });
    expect(bySuper.status).toBe(200);
    expect(((await bySuper.json()) as { status: string }).status).toBe("rejected");
  });

  test("an unknown login request is still a 404 for an org admin", async () => {
    const res = await app.request(`${MANAGE_API_PREFIX}/login-requests/nope/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(res.status).toBe(404);
  });

  test("an org admin cannot ack another org's balloon", async () => {
    const denied = await app.request(`${MANAGE_API_PREFIX}/balloon-tasks/102/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(403);
    expect(posted).toEqual([]);

    // The caller's own balloon still works…
    const own = await app.request(`${MANAGE_API_PREFIX}/balloon-tasks/101/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({}),
    });
    expect(own.status).toBe(200);
    expect(posted).toEqual(["101"]);

    // …and the super admin keeps working, including on the other org's row.
    const bySuper = await app.request(`${MANAGE_API_PREFIX}/balloon-tasks/102/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", ...superHeaders },
      body: JSON.stringify({}),
    });
    expect(bySuper.status).toBe(200);
    expect(posted).toEqual(["101", "102"]);
  });

  test("a legacy balloon row with no teamId is not ackable by an org admin", async () => {
    const res = await app.request(`${MANAGE_API_PREFIX}/balloon-tasks/legacy-7/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", ...orgHeaders },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(posted).toEqual([]);

    // The super admin reaches the row, but ack() still refuses a stale balloon.
    const bySuper = await app.request(`${MANAGE_API_PREFIX}/balloon-tasks/legacy-7/ack`, {
      method: "POST",
      headers: { "content-type": "application/json", ...superHeaders },
      body: JSON.stringify({}),
    });
    expect(bySuper.status).toBe(404);
  });
});

describe("GET /manage (overview page)", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "overview-page-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("an anonymous visitor is sent to the login page", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const res = await app.request("/manage");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage/login");
  });

  test("a manager still on the bootstrap password is sent to the password form", async () => {
    const flagged = new ManagerStore(join(dataDir, "flagged-managers.json"));
    flagged.bootstrapDefault();
    const app = createApp(makeCfg(), { dataDir, managers: flagged });

    // The login island navigates here right after a successful login, so this
    // redirect is what keeps a flagged account out of the console.
    const cookie = await cookieOf(app, "admin", "admin");
    const res = await app.request("/manage", { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("a signed-in org admin gets the overview document with no super-only nav", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "org1", password: "org-pass", role: "org", orgIds: ["o1"] });
    const app = createApp(cfg, { dataDir, managers });
    const cookie = await cookieOf(app, "org1", "org-pass");

    const res = await app.request("/manage", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain('data-page="overview"');
    expect(html).toContain("/wxt/manage/assets/islands/overview.js");
    expect(html).toContain("总览");
    expect(html).not.toContain("管理员管理");
    expect(html).not.toContain("比赛连接与设置");
  });

  test("a trailing slash reaches the same page instead of the 404 fallback", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "org1", password: "org-pass", role: "org", orgIds: ["o1"] });
    const app = createApp(cfg, { dataDir, managers });
    const cookie = await cookieOf(app, "org1", "org-pass");

    const page = await app.request("/manage/", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-page="overview"');

    // The other console pages accept the slash spelling too, and the login page
    // also answers a signed-out visitor.
    expect((await app.request("/manage/me/", { headers: { cookie } })).status).toBe(200);
    // /manage/password/ reaches the same handler, which sends an unflagged
    // manager to /manage/me.
    const password = await app.request("/manage/password/", { headers: { cookie } });
    expect(password.status).toBe(302);
    expect(password.headers.get("location")).toBe("/wxt/manage/me");
    expect((await app.request("/manage/login/")).status).toBe(200);
    // A mistyped path is still the 404 fallback.
    expect((await app.request("/manage/nope/", { headers: { cookie } })).status).toBe(404);
  });

  test("the page works under the production /wxt mount and the API stays gated", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "org1", password: "org-pass", role: "org", orgIds: ["o1"] });
    const mounted = new Hono().route("/wxt", createApp(cfg, { dataDir, managers }));
    const cookie = await cookieOf(createApp(cfg, { dataDir, managers }), "org1", "org-pass");

    const page = await mounted.request("/wxt/manage", { headers: { cookie } });
    expect(page.status).toBe(200);
    const api = await mounted.request("/wxt/manage/api/v2/overview", { headers: await adminAuthHeaders(cfg, managers, "org1") });
    expect(api.status).toBe(200);
    // The /manage/* 404 fallback must still answer a mistyped page.
    expect((await mounted.request("/wxt/manage/nope")).status).toBe(404);
  });
});
