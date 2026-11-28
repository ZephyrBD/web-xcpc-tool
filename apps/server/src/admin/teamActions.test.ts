import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../config";
import { createApp } from "../server";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "./auth";
import { ManagerStore } from "../managers/store";
import { AccountDirectory, accountKey, type TeamAccount } from "../directory/accounts";
import { planBulk, type BulkPlan } from "../directory/bulk";
import { TeamCodeStore } from "../directory/codes";
import { ContestDirectory } from "../directory/contests";
import { GroupDirectory, OrgDirectory } from "../directory/orgs";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { SecretBox, ensureKeyFile } from "../store/secretbox";
import { initLogger } from "../log/logger";
import type { DjClient, DjUser } from "../domjudge/client";
import { resetTeamPassword, runBulk } from "./teamActions";

const cfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "team-actions-secret", ttlSeconds: 3600 },
});

function record(
  id: string,
  name: string,
  orgId: string | null,
  extra: Partial<TeamRecord> = {},
): TeamRecord {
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
    ...extra,
  };
}

const TEAMS: TeamRecord[] = [
  record("t1", "队伍一", "o1", {
    icpcId: "icpc1",
    displayName: "Team One",
    groupIds: ["1"],
    seat: "A-101",
    contestIds: ["c1", "c2"],
  }),
  record("t2", "队伍二", "o2", { icpcId: "icpc2", seat: "B-202", contestIds: ["c1"] }),
  record("t3", "队伍三", null, { groupIds: ["2"], contestIds: ["c1"] }),
  record("t4", "队伍四", "o2", { icpcId: "icpc4" }),
];

/** t4 has only a jury account: it can never enter a `full` plan. */
const ACCOUNTS: Array<{ teamId: string; username: string; roles: string[]; enabled?: boolean }> = [
  { teamId: "t1", username: "team101", roles: ["team"] },
  { teamId: "t1", username: "team101b", roles: ["team"] },
  { teamId: "t1", username: "teamadmin101", roles: ["team", "admin"] },
  { teamId: "t1", username: "jury101", roles: ["jury"] },
  { teamId: "t2", username: "team102", roles: ["team"] },
  { teamId: "t3", username: "team103", roles: ["team"] },
  { teamId: "t4", username: "jury104", roles: ["jury"] },
];

type WorldOptions = {
  teams?: TeamRecord[];
  accounts?: typeof ACCOUNTS;
  /** Default true; false leaves `deps.djClient` unset (503 paths). */
  withClient?: boolean;
};

type World = {
  dataDir: string;
  cfg: Config;
  managers: ManagerStore;
  teamsDir: TeamDirectory;
  accountsDir: AccountDirectory;
  orgsDir: OrgDirectory;
  groupsDir: GroupDirectory;
  contestsDir: ContestDirectory;
  codes: TeamCodeStore;
  client: DjClient;
  /** Every upstream password PUT that succeeded, in call order. */
  puts: Array<{ username: string; password: string }>;
  /** Usernames whose upstream PUT fails. */
  failPutFor: Set<string>;
  app: ReturnType<typeof createApp>;
  root: Record<string, string>;
  org1: Record<string, string>;
};

async function makeWorld(options: WorldOptions = {}): Promise<World> {
  const withClient = options.withClient ?? true;
  const teams = options.teams ?? TEAMS;
  const accounts = options.accounts ?? ACCOUNTS;
  const dataDir = mkdtempSync(join(tmpdir(), "team-actions-"));
  const config = cfg();

  const managers = new ManagerStore(join(dataDir, "managers.json"));
  managers.create({ username: "root", password: "root-pass", role: "super", orgIds: [] });
  managers.create({ username: "org1admin", password: "org1-pass", role: "org", orgIds: ["o1"] });

  const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
  teamsDir.replace(teams);
  const accountsDir = new AccountDirectory(
    join(dataDir, "directory-accounts.json"),
    new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
  );
  const accountMap: Record<string, TeamAccount> = {};
  for (const a of accounts) {
    accountMap[accountKey(a.teamId, a.username)] = {
      username: a.username,
      userId: `u-${a.username}`,
      roles: a.roles,
      enabled: a.enabled ?? true,
      passwordEnc: null,
    };
  }
  accountsDir.replace(accountMap);
  const orgsDir = new OrgDirectory(join(dataDir, "organizations.json"));
  orgsDir.replace([
    { id: "o1", name: "组织一" },
    { id: "o2", name: "组织二" },
  ]);
  const groupsDir = new GroupDirectory(join(dataDir, "contest-groups.json"));
  groupsDir.replace([
    { id: "1", name: "正式组" },
    { id: "2", name: "测试组" },
  ]);
  // c2 is deliberately absent: its row name must fall back to the id.
  const contestsDir = new ContestDirectory(join(dataDir, "contests.json"));
  contestsDir.replace([{ id: "c1", name: "比赛一" }]);
  const codes = new TeamCodeStore(join(dataDir, "team-codes.json"));

  const puts: World["puts"] = [];
  const failPutFor = new Set<string>();
  const djUsers: DjUser[] = accounts.map((a, i) => ({
    id: `dj-${i}`,
    username: a.username,
    team_id: a.teamId,
    roles: a.roles,
    enabled: a.enabled ?? true,
  }));
  const client = {
    getUsers: async () => djUsers,
    findTeamUser: async (teamId: string) => djUsers.find((u) => u.team_id === teamId) ?? null,
    putUserPassword: async (user: DjUser, password: string) => {
      if (failPutFor.has(user.username)) throw new Error("upstream PUT failed");
      puts.push({ username: user.username, password });
      return {};
    },
  } as unknown as DjClient;

  const app = createApp(config, {
    dataDir,
    managers,
    teamsDir,
    accountsDir,
    orgsDir,
    groupsDir,
    contestsDir,
    codes,
    djClient: withClient ? client : undefined,
  });
  return {
    dataDir,
    cfg: config,
    managers,
    teamsDir,
    accountsDir,
    orgsDir,
    groupsDir,
    contestsDir,
    codes,
    client,
    puts,
    failPutFor,
    app,
    root: await adminAuthHeaders(config, managers, "root"),
    org1: await adminAuthHeaders(config, managers, "org1admin"),
  };
}

const jsonHeaders = (headers: Record<string, string>) => ({
  "content-type": "application/json",
  ...headers,
});

const post = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(`${MANAGE_API_PREFIX}${path}`, {
    method: "POST",
    headers: jsonHeaders(headers),
    body: JSON.stringify(body ?? {}),
  });

let world: World | null = null;

beforeEach(() => {
  world = null;
});

afterEach(() => {
  if (world) rmSync(world.dataDir, { recursive: true, force: true });
  world = null;
});

describe("resetTeamPassword", () => {
  test("refuses an account whose roles are not exactly ['team']", async () => {
    world = await makeWorld();
    const result = await resetTeamPassword(
      { accounts: world.accountsDir, client: world.client },
      "t1",
      "jury101",
    );
    expect(result).toEqual({ ok: false, reason: "not-team-role" });
    expect(world.puts).toEqual([]);

    const mixed = await resetTeamPassword(
      { accounts: world.accountsDir, client: world.client },
      "t1",
      "teamadmin101",
    );
    expect(mixed).toEqual({ ok: false, reason: "not-team-role" });
    expect(world.puts).toEqual([]);

    const missing = await resetTeamPassword(
      { accounts: world.accountsDir, client: world.client },
      "t1",
      "team101b2",
    );
    expect(missing).toEqual({ ok: false, reason: "no-such-account" });
    expect(world.puts).toEqual([]);
  });

  test("stores the new password encrypted for reveal", async () => {
    world = await makeWorld();
    const result = await resetTeamPassword(
      { accounts: world.accountsDir, client: world.client },
      "t1",
      "team101",
    );
    expect(result).toEqual({ ok: true });

    const stored = world.accountsDir.passwordOf("t1", "team101");
    expect(stored).not.toBeNull();
    expect(stored).toBe(world.puts[0].password);
    // The file keeps only the SecretBox payload, never the plaintext.
    const raw = readFileSync(join(world.dataDir, "directory-accounts.json"), "utf8");
    expect(raw).not.toContain(stored!);
    expect(raw).toContain("passwordEnc");
  });
});

describe("runBulk", () => {
  test("incremental bulk only touches planned teams and reports the count", async () => {
    world = await makeWorld();
    // t1 is complete, t3 only lacks its password, t2 lacks both.
    world.codes.set("t1", "code-t1");
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    world.codes.set("t3", "code-t3");
    const t1Code = world.codes.get("t1");

    const result = await runBulk("incremental", {
      teams: world.teamsDir,
      codes: world.codes,
      accounts: world.accountsDir,
      client: world.client,
    });

    expect(result).toEqual({ ok: true, affected: 3, skipped: 0 });
    expect(world.puts.map((p) => p.username)).toEqual(["team102", "team103"]);
    // Not planned: an untouched team keeps its code and never reaches DOMjudge.
    expect(world.codes.get("t1")).toBe(t1Code);
    // Planned without a code: one is minted; planned for password only: the code stays.
    expect(world.codes.get("t2")).not.toBeNull();
    expect(world.codes.get("t3")).toBe("code-t3");
    // t4 has no team-role account: incremental still gives it a code (the frozen
    // planBulk contract), it just has nothing upstream to reset.
    expect(world.codes.get("t4")).not.toBeNull();
    expect(world.accountsDir.passwordOf("t2", "team102")).not.toBeNull();
    expect(world.accountsDir.passwordOf("t3", "team103")).not.toBeNull();
  });

  test("full bulk leaves affected + skipped === plan size, with an upstream PUT failure counted as skipped", async () => {
    world = await makeWorld();
    const plan: BulkPlan = planBulk("full", world.teamsDir.load(), world.codes, world.accountsDir);
    // t4 has no team-role account, so it is not in the plan at all.
    expect(plan.teamIds).toEqual(["t1", "t2", "t3"]);
    expect(plan.codes).toBe(plan.teamIds.length);
    expect(plan.passwords).toBe(plan.teamIds.length);

    world.failPutFor.add("team102");
    const result = await runBulk("full", {
      teams: world.teamsDir,
      codes: world.codes,
      accounts: world.accountsDir,
      client: world.client,
    });

    expect(result).toEqual({ ok: true, affected: 2, skipped: 1 });
    if (result.ok) expect(result.affected + result.skipped).toBe(plan.teamIds.length);
    // The code is local and harmless: it is written before the failing reset.
    expect(world.codes.get("t2")).not.toBeNull();
    expect(world.accountsDir.passwordOf("t2", "team102")).toBeNull();

    // A later run without the upstream failure resets everything (full ignores
    // what already exists) and the arithmetic still holds.
    world.failPutFor.clear();
    const again = await runBulk("full", {
      teams: world.teamsDir,
      codes: world.codes,
      accounts: world.accountsDir,
      client: world.client,
    });
    expect(again).toEqual({ ok: true, affected: 3, skipped: 0 });
    if (again.ok) expect(again.affected + again.skipped).toBe(plan.teamIds.length);
  });

  test("a full-scope bulk run over an empty directory answers no-teams instead of writing", async () => {
    world = await makeWorld({ teams: [], accounts: [] });
    const res = await post(world.app, "/teams/bulk", world.root, { mode: "full" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, reason: "no-teams" });
    expect(existsSync(join(world.dataDir, "team-codes.json"))).toBe(false);
    expect(world.puts).toEqual([]);
  });

  test("without a domjudge client bulk and password reset answer 503 and write nothing", async () => {
    world = await makeWorld({ withClient: false });

    const bulk = await post(world.app, "/teams/bulk", world.root, { mode: "incremental" });
    expect(bulk.status).toBe(503);
    expect(await bulk.json()).toEqual({ error: "domjudge client unavailable" });
    // Refused before the plan ran: no code was minted and no file was created.
    expect(world.codes.all()).toEqual({});
    expect(existsSync(join(world.dataDir, "team-codes.json"))).toBe(false);

    const accountsFile = join(world.dataDir, "directory-accounts.json");
    const before = readFileSync(accountsFile, "utf8");
    const reset = await post(world.app, "/teams/t1/password", world.root, { username: "team101" });
    expect(reset.status).toBe(503);
    expect(await reset.json()).toEqual({ error: "domjudge client unavailable" });
    expect(readFileSync(accountsFile, "utf8")).toBe(before);
    expect(world.puts).toEqual([]);
  });
});

describe("GET /manage/api/v2/teams", () => {
  test("a team row carries code, accounts and contest list", async () => {
    world = await makeWorld();
    world.codes.set("t1", "code-t1");
    world.accountsDir.setPassword("t1", "team101", "pw-t1");

    const res = await world.app.request(`${MANAGE_API_PREFIX}/teams`, { headers: world.root });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { teams: Array<Record<string, unknown>> };
    const row = body.teams.find((t) => t.id === "t1");
    expect(row).toEqual({
      id: "t1",
      name: "Team One",
      organization: "组织一",
      orgId: "o1",
      groups: ["正式组"],
      seat: "A-101",
      // Names come from contests.json; c2 has no entry, so it falls back to id.
      contests: [
        { id: "c1", name: "比赛一" },
        { id: "c2", name: "c2" },
      ],
      code: "code-t1",
      accounts: [
        { username: "team101", roles: ["team"], enabled: true, hasPassword: true },
        { username: "team101b", roles: ["team"], enabled: true, hasPassword: false },
        { username: "teamadmin101", roles: ["team", "admin"], enabled: true, hasPassword: false },
        { username: "jury101", roles: ["jury"], enabled: true, hasPassword: false },
      ],
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain("pw-t1");
    expect(text).not.toContain("passwordEnc");
  });

  test("an org admin gets only its org's teams, and teams without org are super-only", async () => {
    world = await makeWorld();
    const ids = async (headers: Record<string, string>) => {
      const res = await world!.app.request(`${MANAGE_API_PREFIX}/teams`, { headers });
      const body = (await res.json()) as { teams: Array<{ id: string; orgId: string | null }> };
      return body.teams;
    };

    const orgRows = await ids(world.org1);
    expect(orgRows.map((t) => t.id)).toEqual(["t1"]);
    expect(orgRows[0].orgId).toBe("o1");

    const superRows = await ids(world.root);
    expect(superRows.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(superRows.find((t) => t.id === "t3")!.orgId).toBeNull();
  });
});

describe("reachability of a team outside the caller's scope", () => {
  test("code, password and reveal all answer 403 and write nothing", async () => {
    world = await makeWorld();
    world.codes.set("t2", "code-t2");
    const before = readFileSync(join(world.dataDir, "team-codes.json"), "utf8");

    const code = await post(world.app, "/teams/t2/code", world.org1, { code: "hijack123456" });
    expect(code.status).toBe(403);
    const reset = await post(world.app, "/teams/t2/password", world.org1, { username: "team102" });
    expect(reset.status).toBe(403);
    const reveal = await post(world.app, "/teams/t2/reveal", world.org1, {
      password: "org1-pass",
      username: "team102",
    });
    expect(reveal.status).toBe(403);

    expect(world.codes.get("t2")).toBe("code-t2");
    expect(readFileSync(join(world.dataDir, "team-codes.json"), "utf8")).toBe(before);
    expect(world.puts).toEqual([]);
  });
});

describe("POST /manage/api/v2/teams/:id/reveal", () => {
  test("rejects a wrong admin password and returns 403", async () => {
    world = await makeWorld();
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    const before = readFileSync(join(world.dataDir, "directory-accounts.json"), "utf8");

    const res = await post(world.app, "/teams/t1/reveal", world.org1, {
      password: "wrong",
      username: "team101",
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ reason: "bad-password" });
    expect(JSON.stringify(body)).not.toContain("pw-t1");
    // The account store is untouched: no decryption, no rewrite.
    expect(readFileSync(join(world.dataDir, "directory-accounts.json"), "utf8")).toBe(before);
  });

  test("returns the plaintext only on success and never writes it to the log", async () => {
    world = await makeWorld();
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    const logPath = join(world.dataDir, "logs", "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      const res = await post(world.app, "/teams/t1/reveal", world.org1, {
        password: "org1-pass",
        username: "team101",
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ password: "pw-t1" });

      // An account this tool never set a password for is reported as unknown,
      // not as a wrong admin password.
      const unknown = await post(world.app, "/teams/t1/reveal", world.org1, {
        password: "org1-pass",
        username: "team101b",
      });
      expect(unknown.status).toBe(200);
      expect(await unknown.json()).toEqual({ password: null });

      expect(readFileSync(logPath, "utf8")).not.toContain("pw-t1");
    } finally {
      initLogger({ logFilePath: false, console: false });
    }
  });
});

describe("GET /manage/api/v2/teams/export", () => {
  test("export CSV requires no reveal but omits passwords", async () => {
    world = await makeWorld();
    world.codes.set("t1", "code-t1");
    world.accountsDir.setPassword("t1", "team101", "pw-t1");

    const res = await world.app.request(`${MANAGE_API_PREFIX}/teams/export`, { headers: world.org1 });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-disposition")).toMatch(/filename="?teams-\d{4}-\d{2}-\d{2}\.csv"?/);
    const text = await res.text();
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("队伍名,组织,组别,座位,识别码,账号");
    expect(text).toContain("Team One,组织一,正式组,A-101,code-t1,team101、team101b、teamadmin101、jury101");
    // No reveal needed for the code, and no password ever leaves the server.
    expect(text).not.toContain("pw-t1");
    expect(text).not.toContain("密码");
    // Org scoping applies to the export too.
    expect(text).not.toContain("队伍二");
    expect(text.split("\r\n").length).toBe(2);
  });
});

describe("POST /manage/api/v2/teams/export-with-passwords", () => {
  test("a wrong admin password is a 403 that leaks nothing and decrypts nothing", async () => {
    world = await makeWorld();
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    const before = readFileSync(join(world.dataDir, "directory-accounts.json"), "utf8");

    const res = await post(world.app, "/teams/export-with-passwords", world.org1, { password: "wrong" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: "管理员密码不正确", reason: "bad-password" });
    expect(JSON.stringify(body)).not.toContain("pw-t1");
    // The account store is untouched: no decryption, no rewrite.
    expect(readFileSync(join(world.dataDir, "directory-accounts.json"), "utf8")).toBe(before);
  });

  test("an empty or missing admin password is a 400", async () => {
    world = await makeWorld();
    world.accountsDir.setPassword("t1", "team101", "pw-t1");

    const empty = await post(world.app, "/teams/export-with-passwords", world.org1, { password: "" });
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: "密码不能为空" });

    const missing = await post(world.app, "/teams/export-with-passwords", world.org1, {});
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "密码不能为空" });
  });

  test("the right password yields one CSV row per account, with 未知 for an unset password", async () => {
    world = await makeWorld();
    world.codes.set("t1", "code-t1");
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    world.codes.set("t5", "code-t5");
    // A fifth team with no account at all must still keep one row.
    world.teamsDir.replace([...TEAMS, record("t5", "队伍五", "o1", { groupIds: ["2"] })]);

    const res = await post(world.app, "/teams/export-with-passwords", world.org1, { password: "org1-pass" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="teams-with-passwords-\d{4}-\d{2}-\d{2}\.csv"$/,
    );

    const text = await res.text();
    expect(text.startsWith("\uFEFF")).toBe(true);
    const lines = text.slice(1).split("\r\n");
    expect(lines[0]).toBe("队伍名,组织,组别,座位,识别码,账号用户名,密码");
    // t1 has four accounts: four rows, the team cells repeated, one password
    // known and the other three 未知.
    expect(lines.slice(1, 5)).toEqual([
      "Team One,组织一,正式组,A-101,code-t1,team101,pw-t1",
      "Team One,组织一,正式组,A-101,code-t1,team101b,未知",
      "Team One,组织一,正式组,A-101,code-t1,teamadmin101,未知",
      "Team One,组织一,正式组,A-101,code-t1,jury101,未知",
    ]);
    // t5 has no account: one row with both account cells empty.
    expect(lines[5]).toBe("队伍五,组织一,测试组,,code-t5,,");
    expect(lines.length).toBe(6);
    // Org scoping: another org's team is absent.
    expect(text).not.toContain("队伍二");
  });

  test("the exported plaintext never reaches the log file", async () => {
    world = await makeWorld();
    world.accountsDir.setPassword("t1", "team101", "pw-t1");
    const logPath = join(world.dataDir, "logs", "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      const res = await post(world.app, "/teams/export-with-passwords", world.org1, { password: "org1-pass" });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("pw-t1");

      const wrong = await post(world.app, "/teams/export-with-passwords", world.org1, { password: "wrong" });
      expect(wrong.status).toBe(403);

      expect(readFileSync(logPath, "utf8")).not.toContain("pw-t1");
    } finally {
      initLogger({ logFilePath: false, console: false });
    }
  });
});

describe("team bulk preview and run", () => {
  test("bulk preview and bulk run apply the same org scope", async () => {
    world = await makeWorld();

    const preview = await world.app.request(`${MANAGE_API_PREFIX}/teams/bulk?mode=incremental`, {
      headers: world.org1,
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ teams: 1, codes: 1, passwords: 1 });

    const superPreview = await world.app.request(`${MANAGE_API_PREFIX}/teams/bulk?mode=incremental`, {
      headers: world.root,
    });
    expect(await superPreview.json()).toEqual({ teams: 4, codes: 4, passwords: 4 });
    const superFull = await world.app.request(`${MANAGE_API_PREFIX}/teams/bulk?mode=full`, {
      headers: world.root,
    });
    // Full excludes the jury-only team, exactly like planBulk.
    expect(await superFull.json()).toEqual({ teams: 3, codes: 3, passwords: 3 });

    const run = await post(world.app, "/teams/bulk", world.org1, { mode: "incremental" });
    expect(run.status).toBe(200);
    expect(await run.json()).toEqual({ ok: true, affected: 1, skipped: 0 });
    // Only the caller's own team was touched; the rest are still untouched.
    expect(world.codes.get("t1")).not.toBeNull();
    expect(world.accountsDir.passwordOf("t1", "team101")).not.toBeNull();
    for (const id of ["t2", "t3", "t4"]) {
      expect(world.codes.get(id)).toBeNull();
    }
    expect(world.puts.map((p) => p.username)).toEqual(["team101"]);
  });

  test("an invalid mode is a 400 on both routes", async () => {
    world = await makeWorld();
    const preview = await world.app.request(`${MANAGE_API_PREFIX}/teams/bulk?mode=all`, {
      headers: world.root,
    });
    expect(preview.status).toBe(400);
    const run = await post(world.app, "/teams/bulk", world.root, { mode: "all" });
    expect(run.status).toBe(400);
    expect(world.codes.all()).toEqual({});
  });
});

describe("POST /manage/api/v2/teams/:id/code", () => {
  test("a manual code is stored exactly and returned", async () => {
    world = await makeWorld();
    const res = await post(world.app, "/teams/t1/code", world.root, { code: "  ManualCode-01  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ code: "ManualCode-01" });
    expect(world.codes.get("t1")).toBe("ManualCode-01");
    expect(JSON.parse(readFileSync(join(world.dataDir, "team-codes.json"), "utf8"))).toEqual({
      t1: "ManualCode-01",
    });
  });

  test("an absent, null or empty code mints a new one", async () => {
    world = await makeWorld();
    world.codes.set("t1", "old-code-1234");
    const generated = await post(world.app, "/teams/t1/code", world.root, {});
    expect(generated.status).toBe(200);
    const body = (await generated.json()) as { code: string };
    expect(body.code).toHaveLength(12);
    expect(body.code).not.toBe("old-code-1234");
    expect(world.codes.get("t1")).toBe(body.code);

    const nulled = await post(world.app, "/teams/t1/code", world.root, { code: null });
    expect(nulled.status).toBe(200);
    expect(world.codes.get("t1")).not.toBe(body.code);

    const empty = await post(world.app, "/teams/t1/code", world.root, { code: "" });
    expect(empty.status).toBe(200);
    expect(world.codes.get("t1")).toHaveLength(12);
  });

  test("an implausible manual code is rejected with 400 and writes nothing", async () => {
    world = await makeWorld();
    world.codes.set("t1", "code-t1");

    for (const bad of ["ab cd", "  ", "a".repeat(65), "识别码", "code@home"]) {
      const res = await post(world.app, "/teams/t1/code", world.root, { code: bad });
      expect(res.status).toBe(400);
    }
    expect(world.codes.get("t1")).toBe("code-t1");
  });

  test("a manual code shorter than 6 characters is a 400 and writes nothing", async () => {
    world = await makeWorld();
    world.codes.set("t1", "code-t1");

    // A two-character code space would let an org admin enumerate foreign
    // codes through the 409 "already used" answer, so the floor is six.
    const short = await post(world.app, "/teams/t1/code", world.root, { code: "abc" });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "识别码至少 6 个字符" });
    expect(world.codes.get("t1")).toBe("code-t1");

    const twoChars = await post(world.app, "/teams/t1/code", world.root, { code: "ab" });
    expect(twoChars.status).toBe(400);

    // Exactly six is the accepted minimum.
    const ok = await post(world.app, "/teams/t1/code", world.root, { code: "abcdef" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ code: "abcdef" });
    expect(world.codes.get("t1")).toBe("abcdef");
  });

  test("a code another team already holds is a 409, but re-setting its own is fine", async () => {
    world = await makeWorld();
    world.codes.set("t2", "shared-code12");
    const conflict = await post(world.app, "/teams/t1/code", world.root, { code: "shared-code12" });
    expect(conflict.status).toBe(409);
    expect(world.codes.get("t1")).toBeNull();
    expect(world.codes.get("t2")).toBe("shared-code12");

    const own = await post(world.app, "/teams/t2/code", world.root, { code: "shared-code12" });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ code: "shared-code12" });
  });

  test("an unknown team answers 404", async () => {
    world = await makeWorld();
    const res = await post(world.app, "/teams/nope/code", world.root, { code: "code12345678" });
    expect(res.status).toBe(404);
  });
});

describe("POST /manage/api/v2/teams/:id/password", () => {
  test("resets a team account and never returns the plaintext", async () => {
    world = await makeWorld();
    const res = await post(world.app, "/teams/t1/password", world.org1, { username: "team101" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
    const stored = world.accountsDir.passwordOf("t1", "team101");
    expect(stored).not.toBeNull();
    expect(JSON.stringify(body)).not.toContain(stored!);

    const refused = await post(world.app, "/teams/t1/password", world.org1, { username: "jury101" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ ok: false, reason: "not-team-role" });
    expect(world.puts).toHaveLength(1);
  });
});