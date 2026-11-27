import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../config";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "./auth";
import { createApp } from "../server";
import { ManagerStore } from "../managers/store";
import { BalloonService, type BalloonTask } from "../balloon/service";
import { DjClient } from "../domjudge/client";
import { LoginRequestStore } from "../auth/loginRequests";
import { LoginHistoryStore } from "./loginHistory";
import { JsonStore } from "../store/store";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { SseBus } from "../sse/bus";

const CONTEST = "c1";

const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "scope-routes-secret", ttlSeconds: 3600 },
  domjudge: {
    baseUrl: "https://dj.internal.example",
    adminUser: "djadmin",
    adminPassword: "dj-admin-secret",
    timeoutSeconds: 5,
  },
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

function balloonRow(row: Partial<BalloonTask> & Pick<BalloonTask, "id" | "status">): BalloonTask {
  return {
    contestId: CONTEST,
    problemLabel: "A",
    teamName: "队伍一",
    location: null,
    createdAt: "2026-11-27T09:00:00.000Z",
    balloonId: null,
    ...row,
  };
}

/**
 * The same two-org world the overview test builds, one row per source:
 * `t1`→`o1`, `t2`→`o2`, `t3`→no org. Each source also holds a row with no
 * organisation at all (a null-org login request, a login for a team that is no
 * longer in the directory, a balloon row written before `teamId` existed), so
 * "never a null-org row for an org admin" is provable, not implied.
 */
describe("org scoping on the legacy list routes", () => {
  let dataDir: string;
  let cfg: Config;
  let managers: ManagerStore;
  let app: ReturnType<typeof createApp>;
  let bus: SseBus;
  let superHeaders: Record<string, string>;
  let orgHeaders: Record<string, string>;
  let requestIds: Record<string, string>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "scope-routes-"));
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
    const r1 = loginRequests.create({ teamId: "t1", teamCode: "c-t1", teamName: "队伍一", orgId: "o1", orgName: "组织一", ip: "10.0.0.1" });
    const r2 = loginRequests.create({ teamId: "t2", teamCode: "c-t2", teamName: "队伍二", orgId: "o2", orgName: "组织二", ip: "10.0.0.2" });
    const r3 = loginRequests.create({ teamId: "t3", teamCode: "c-t3", teamName: "队伍三", orgId: null, orgName: null, ip: "10.0.0.3" });
    requestIds = { o1: r1.id, o2: r2.id, none: r3.id };

    // Newest first once read back: t1, then t2, then the team that is gone.
    const loginHistory = new LoginHistoryStore(join(dataDir, "login-history.json"));
    loginHistory.append({ teamId: "t1", teamCode: "c-t1", at: "2026-11-27T09:00:00.000Z", ip: "10.0.0.1" });
    loginHistory.append({ teamId: "t2", teamCode: "c-t2", at: "2026-11-27T09:05:00.000Z", ip: "10.0.0.2" });
    loginHistory.append({ teamId: "gone", teamCode: "c-gone", at: "2026-11-27T09:10:00.000Z", ip: "10.0.0.9" });

    const balloonStore = new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks.json"), []);
    balloonStore.save([
      balloonRow({ id: "101", teamId: "t1", teamName: "队伍一", status: "pending", balloonId: 101 }),
      balloonRow({ id: "102", teamId: "t2", teamName: "队伍二", status: "delivered", balloonId: 102 }),
      // Written before BalloonTask carried teamId: stays super-only.
      balloonRow({ id: "legacy-7", teamName: "队伍一", status: "pending" }),
    ]);
    bus = new SseBus();
    const balloonService = new BalloonService({
      client: { getBalloons: async () => [] } as unknown as DjClient,
      store: balloonStore,
      bus,
      contestId: CONTEST,
      pollIntervalSeconds: 30,
      schedule: () => {},
    });

    app = createApp(cfg, {
      dataDir,
      managers,
      teamsDir,
      loginRequests,
      loginHistory,
      balloonService,
      balloonTasks: balloonStore,
      bus,
    });
    superHeaders = await adminAuthHeaders(cfg, managers, "super1");
    orgHeaders = await adminAuthHeaders(cfg, managers, "org1");
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const getJson = async <T>(path: string, headers: Record<string, string>): Promise<T> => {
    const res = await app.request(`${MANAGE_API_PREFIX}${path}`, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };

  test("GET login-requests is scoped by orgId", async () => {
    type Body = { pending: Array<{ id: string; orgId: string | null }>; recent: Array<{ id: string; orgId: string | null }> };
    const org = await getJson<Body>("/login-requests", orgHeaders);
    const orgRows = [...org.pending, ...org.recent];
    expect(orgRows.map((r) => r.id)).toEqual([requestIds.o1]);
    expect(orgRows.every((r) => r.orgId === "o1")).toBe(true);
    expect(org.recent).toEqual([]);

    const superBody = await getJson<Body>("/login-requests", superHeaders);
    expect(superBody.pending.map((r) => r.id).sort()).toEqual(
      [requestIds.o1, requestIds.o2, requestIds.none].sort(),
    );
    // The null-org row is visible to the super admin only.
    expect(superBody.pending.map((r) => r.orgId).sort()).toEqual([null, "o1", "o2"]);
  });

  test("GET login-history resolves orgId through the team, and an unknown team is super-only", async () => {
    type Row = { teamId: string; ip: string | null };
    // The o1 admin sees its own login (and its IP) and nothing else; the row
    // whose team no longer exists has no org, so it stays super-only.
    const org = await getJson<Row[]>("/login-history", orgHeaders);
    expect(org.map((r) => r.teamId)).toEqual(["t1"]);
    expect(org.map((r) => r.ip)).toEqual(["10.0.0.1"]);

    const superRows = await getJson<Row[]>("/login-history", superHeaders);
    expect(superRows.map((r) => r.teamId)).toEqual(["gone", "t2", "t1"]);
  });

  test("GET login-history keeps the limit after scoping, not before", async () => {
    type Row = { teamId: string };
    // Newest row is another org's, so a limit applied before scoping would
    // return an empty page to this admin.
    const rows = await getJson<Row[]>("/login-history?limit=1", orgHeaders);
    expect(rows.map((r) => r.teamId)).toEqual(["t1"]);
  });

  test("GET balloon-tasks resolves orgId through teamId, and a row with no teamId is super-only", async () => {
    type Row = { id: string; teamName: string; teamId?: string | null };
    const org = await getJson<Row[]>("/balloon-tasks", orgHeaders);
    expect(org.map((r) => r.id)).toEqual(["101"]);
    // The legacy row's teamName is 队伍一 (an o1 team) on purpose: a name is
    // display data, never an identity, so it is absent despite the name match.
    expect(org.every((r) => r.teamId === "t1")).toBe(true);

    const superRows = await getJson<Row[]>("/balloon-tasks", superHeaders);
    expect(superRows.map((r) => r.id).sort()).toEqual(["101", "102", "legacy-7"]);
  });

  test("the admin SSE stream drops another org's frame and keeps the subscriber's own", async () => {
    const tokenOf = (headers: Record<string, string>) => headers.authorization.slice("Bearer ".length);
    const openStream = async (token: string) => {
      const controller = new AbortController();
      const res = await app.request(`${MANAGE_API_PREFIX}/events?token=${encodeURIComponent(token)}`, {
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      return { res, controller };
    };
    const readUntil = async (res: Response, done: (text: string) => boolean): Promise<string> => {
      const reader = res.body!.getReader();
      let text = "";
      try {
        while (!done(text)) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      return text;
    };

    const superStream = await openStream(tokenOf(superHeaders));
    const orgStream = await openStream(tokenOf(orgHeaders));

    const org2 = { id: requestIds.o2, teamId: "t2", teamName: "队伍二", orgId: "o2", ip: "10.0.0.2" };
    const org1 = { id: requestIds.o1, teamId: "t1", teamName: "队伍一", orgId: "o1", ip: "10.0.0.1" };
    // A frame's own org is what decides delivery, so the super stream must get
    // both; the trailing own-org frame is the org admin's end-of-stream marker.
    bus.publish("admin", "login-request", org2);
    bus.publish("admin", "login-request", org1);
    bus.publish("admin", "login-request", { ...org1, id: "marker-o1" });

    const superText = await readUntil(superStream.res, (text) => text.includes("marker-o1") && text.includes(org2.id));
    expect(superText).toContain(org2.id);
    expect(superText).toContain(org1.id);

    const orgText = await readUntil(orgStream.res, (text) => text.includes("marker-o1"));
    expect(orgText).toContain(org1.id);
    // The other org's frame (team name, code, IP) never reaches this stream.
    expect(orgText).not.toContain(org2.id);
    expect(orgText).not.toContain("队伍二");
    expect(orgText).not.toContain("10.0.0.2");

    superStream.controller.abort();
    orgStream.controller.abort();
  });
});