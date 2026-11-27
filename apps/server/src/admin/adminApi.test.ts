import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadConfig, type Config } from "../config";
import { createApp } from "../server";
import { adminAuthHeaders } from "./auth";
import { ManagerStore } from "../managers/store";
import { LoginHistoryStore } from "./loginHistory";
import { SecretBox, ensureKeyFile } from "../store/secretbox";
import { AccountDirectory, accountKey } from "../directory/accounts";
import { TeamCodeStore } from "../directory/codes";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { handleRootDjProxy } from "../domjudge/proxy";

const cfg = () => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "admin-api-test-secret", ttlSeconds: 3600 },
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

describe("verify and proxy read the directory", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "admin-api-directory-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("verify with its code signs a token whose sub is the team id", async () => {
    const { verifyTeamToken } = await import("../auth/token");
    // The new verify reads the directory, not the legacy team store.
    const codes = new TeamCodeStore(join(dataDir, "team-codes.json"));
    const code = codes.set("djteam9");
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    const record: TeamRecord = {
      id: "djteam9",
      icpcId: null,
      name: "DOMjudge",
      displayName: "Demo Team",
      orgId: null,
      groupIds: [],
      seat: null,
      contestIds: [],
      members: [],
    };
    teamsDir.replace([record]);
    const accountsDir = new AccountDirectory(
      join(dataDir, "directory-accounts.json"),
      new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
    );
    accountsDir.replace({
      [accountKey("djteam9", "team9")]: {
        username: "team9",
        userId: "u9",
        roles: ["team"],
        enabled: true,
        passwordEnc: null,
      },
    });
    const verifyApp = createApp(cfg(), { dataDir, codes, teamsDir, accountsDir });
    const res = await verifyApp.request(`/public/verify?code=${code}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const token = /cxtool-token=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const payload = await verifyTeamToken("admin-api-test-secret", token);
    expect(payload?.sub).toBe("djteam9");
    expect(payload?.account).toBe("team9");
  });

  test("proxy /login injects x-domjudge-login with the token's account claim", async () => {
    const { signTeamToken } = await import("../auth/token");
    const injected: { login: string | null; pass: string | null } = { login: null, pass: null };
    const upstream = Bun.serve({
      port: 0,
      fetch: (req) => {
        injected.login = req.headers.get("x-domjudge-login");
        injected.pass = req.headers.get("x-domjudge-pass");
        return new Response("login-ok");
      },
    });
    try {
      const cfgForDj = {
        ...cfg(),
        domjudge: { baseUrl: `http://127.0.0.1:${upstream.port}`, adminUser: "", adminPassword: "", timeoutSeconds: 5 },
      };
      // The proxy reads the account directory, not the legacy team store: the
      // claim must name a team-role account with a password this tool set.
      const accountsDir = new AccountDirectory(
        join(dataDir, "directory-accounts.json"),
        new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
      );
      accountsDir.replace({
        [accountKey("djteam9", "teamdjteam9")]: {
          username: "teamdjteam9",
          userId: "u9",
          roles: ["team"],
          enabled: true,
          passwordEnc: null,
        },
      });
      accountsDir.setPassword("djteam9", "teamdjteam9", "dj-pw");
      const token = await signTeamToken("admin-api-test-secret", 3600, "djteam9", "teamdjteam9");
      const res = await handleRootDjProxy(
        new Request("http://dj.test/login", { headers: { cookie: `cxtool-token=${token}` } }),
        cfgForDj,
        accountsDir,
      );
      expect(res.status).toBe(200);
      expect(injected.login).toBe("teamdjteam9");
      expect(injected.pass).toBe(Buffer.from("dj-pw", "utf8").toString("base64"));
    } finally {
      upstream.stop(true);
    }
  });
});

describe("GET /manage/api/v2/login-history", () => {
  let dataDir: string;
  let app: ReturnType<typeof createApp>;
  let headers: Record<string, string>;
  let history: LoginHistoryStore;
  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "login-history-api-"));
    history = new LoginHistoryStore(join(dataDir, "login-history.json"));
    history.append({ teamId: "t1", teamCode: "codeA", at: "2026-01-01T08:00:00.000Z", ip: null });
    history.append({ teamId: "t2", teamCode: "codeB", at: "2026-01-01T09:00:00.000Z", ip: "10.0.0.2" });
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    teamsDir.replace([
      { id: "t1", icpcId: "icpc1", name: "队伍一", displayName: null, orgId: null, groupIds: [], seat: null, contestIds: [], members: [] },
      { id: "t2", icpcId: "icpc2", name: "队伍二", displayName: "Team Two", orgId: null, groupIds: [], seat: null, contestIds: [], members: [] },
    ]);
    const accountsDir = new AccountDirectory(
      join(dataDir, "directory-accounts.json"),
      new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
    );
    accountsDir.replace({
      [accountKey("t1", "team1095218")]: {
        username: "team1095218",
        userId: "u1",
        roles: ["team"],
        enabled: true,
        passwordEnc: null,
      },
    });
    app = createApp(cfg(), {
      dataDir,
      loginHistory: history,
      teamsDir,
      accountsDir,
    });
    headers = await authHeaders(cfg(), dataDir);
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("returns entries newest first, enriched with teamName and djUsername", async () => {
    const res = await app.request("/manage/api/v2/login-history", { headers });
    const rows = (await res.json()) as Array<{
      teamId: string; teamCode: string; at: string; ip: string | null; teamName: string | null; djUsername: string | null;
    }>;
    expect(rows.map((r) => r.teamId)).toEqual(["t2", "t1"]);
    expect(rows[0]).toEqual({
      teamId: "t2", teamCode: "codeB", at: "2026-01-01T09:00:00.000Z", ip: "10.0.0.2",
      teamName: "Team Two", djUsername: null,
    });
    expect(rows[1]).toEqual({
      teamId: "t1", teamCode: "codeA", at: "2026-01-01T08:00:00.000Z", ip: null,
      teamName: "队伍一", djUsername: "team1095218",
    });
  });

  test("unknown teams (deleted from the directory) get null name and username", async () => {
    history.append({ teamId: "gone", teamCode: "codeG", at: "2026-01-01T10:00:00.000Z", ip: null });
    const res = await app.request("/manage/api/v2/login-history", { headers });
    const rows = (await res.json()) as Array<{ teamId: string; teamName: string | null; djUsername: string | null }>;
    const gone = rows.find((r) => r.teamId === "gone")!;
    expect(gone.teamName).toBeNull();
    expect(gone.djUsername).toBeNull();
  });

  test("limit is respected (default 100, capped at 500)", async () => {
    const res = await app.request("/manage/api/v2/login-history?limit=1", { headers });
    expect(((await res.json()) as unknown[]).length).toBe(1);
    const bad = await app.request("/manage/api/v2/login-history?limit=0", { headers });
    expect(bad.status).toBe(400);
    const badText = await app.request("/manage/api/v2/login-history?limit=abc", { headers });
    expect(badText.status).toBe(400);
  });
});
