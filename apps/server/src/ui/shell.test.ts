import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadConfig, type Config } from "../config";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "../admin/auth";
import { ManagerStore, type Manager } from "../managers/store";
import { AccountDirectory, accountKey, type TeamAccount } from "../directory/accounts";
import { ContestDirectory } from "../directory/contests";
import { TeamDirectory } from "../directory/teams";
import { SecretBox, ensureKeyFile } from "../store/secretbox";
import { createApp } from "../server";
import { renderShell, changeOwnPassword } from "./shell";

/** A stored manager shape; the shell only reads username/role/mustChangePassword. */
function managerOf(username: string, role: Manager["role"], mustChangePassword = false): Manager {
  return {
    username,
    passwordHash: "$2a$10$not-a-real-hash",
    role,
    orgIds: [],
    enabled: true,
    mustChangePassword,
    tokenSha256: "0".repeat(64),
    createdAt: new Date(0).toISOString(),
    printForwardUrl: "",
  };
}

const superAdmin = () => managerOf("admin", "super");
const orgAdmin = () => managerOf("orgman", "org");

const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "shell-test-secret", ttlSeconds: 3600 },
});

const login = (app: ReturnType<typeof createApp>, username: string, password: string) =>
  app.request(`${MANAGE_API_PREFIX}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });

describe("renderShell", () => {
  test("a super admin sees all five nav items", async () => {
    const html = await renderShell({ page: "overview", title: "总览", manager: superAdmin(), data: {} }).text();
    for (const label of ["总览", "队伍管理", "管理员管理", "比赛连接与设置", "我的"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('data-page="overview"');
  });

  test("an org admin sees no 管理员管理 and no 比赛连接与设置", async () => {
    const html = await renderShell({ page: "teams", title: "队伍管理", manager: orgAdmin(), data: {} }).text();
    expect(html).toContain("总览");
    expect(html).toContain("队伍管理");
    expect(html).toContain("我的");
    expect(html).not.toContain("管理员管理");
    expect(html).not.toContain("比赛连接与设置");
  });

  test("the anonymous login page renders no admin nav at all", async () => {
    const html = await renderShell({ page: "login", title: "登录", manager: null, data: {} }).text();
    for (const label of ["队伍管理", "管理员管理", "比赛连接与设置"]) {
      expect(html).not.toContain(label);
    }
    expect(html).toContain('data-page="login"');
  });

  test("the shell links the vendored assets and embeds data as JSON", async () => {
    const html = await renderShell({
      page: "me",
      title: "我的",
      manager: superAdmin(),
      data: { username: "admin", role: "super" },
    }).text();
    expect(html).toContain("/wxt/manage/assets/element-plus/index.css");
    expect(html).toContain("/wxt/manage/assets/vue/vue.global.prod.js");
    expect(html).toContain("/wxt/manage/assets/element-plus/index.full.min.js");
    expect(html).toContain("/wxt/manage/assets/element-plus/zh-cn.min.js");
    expect(html).toContain("/wxt/manage/assets/islands/me.js");
    expect(html).toContain('id="page-data"');
    expect(html).toContain('"username":"admin"');
  });

  test("embedded JSON cannot break out of the script tag", async () => {
    const payload = { note: "</script><script>x" };
    const html = await renderShell({ page: "overview", title: "总览", manager: superAdmin(), data: payload }).text();
    expect(html).not.toContain("</script><script>x");
    expect(html).toContain("\\u003c/script>");
  });

  test("the page title is html-escaped and never injects markup", async () => {
    const html = await renderShell({
      page: "overview",
      title: "<b>总览</b>",
      manager: superAdmin(),
      data: {},
    }).text();
    expect(html).toContain("&lt;b&gt;总览&lt;/b&gt;");
    expect(html).not.toContain("<title>Web XCPC Tool - <b>");
  });
});

describe("changeOwnPassword", () => {
  let dataDir: string;
  let managers: ManagerStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "shell-password-"));
    managers = new ManagerStore(join(dataDir, "managers.json"));
    const created = managers.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    if (!created.ok) throw new Error("create failed");
    // The flag is the bootstrap state here, not what create() assigns.
    managers.update("mod", { mustChangePassword: true });
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("rejects a wrong current password without touching the stored hash", async () => {
    const before = managers.get("mod")!.passwordHash;
    expect(await changeOwnPassword(managers, "mod", "wrong", "newpass")).toEqual({
      ok: false,
      reason: "bad-current",
    });
    expect(managers.get("mod")!.passwordHash).toBe(before);
    expect(managers.get("mod")!.mustChangePassword).toBe(true);
  });

  test("rejects a new password shorter than the minimum", async () => {
    expect(await changeOwnPassword(managers, "mod", "abcdef", "abc")).toEqual({
      ok: false,
      reason: "weak-password",
    });
    expect(managers.get("mod")!.mustChangePassword).toBe(true);
  });

  test("rejects reusing the current password", async () => {
    expect(await changeOwnPassword(managers, "mod", "abcdef", "abcdef")).toEqual({
      ok: false,
      reason: "same",
    });
    expect(managers.get("mod")!.mustChangePassword).toBe(true);
  });

  test("a successful change stores the new password and clears the flag", async () => {
    expect(await changeOwnPassword(managers, "mod", "abcdef", "newpass")).toEqual({ ok: true });
    const reread = new ManagerStore(join(dataDir, "managers.json")).get("mod")!;
    expect(reread.mustChangePassword).toBe(false);
    expect(await changeOwnPassword(managers, "mod", "abcdef", "another")).toEqual({
      ok: false,
      reason: "bad-current",
    });
    expect(await changeOwnPassword(managers, "mod", "newpass", "another")).toEqual({ ok: true });
  });

  test("an unknown manager reports bad-current instead of throwing", async () => {
    expect(await changeOwnPassword(managers, "nobody", "abcdef", "newpass")).toEqual({
      ok: false,
      reason: "bad-current",
    });
  });
});

describe("console page routes", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "shell-pages-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Cookie header a browser would replay, from a real login response. */
  const loginCookie = async (app: ReturnType<typeof createApp>, username: string, password: string) => {
    const res = await login(app, username, password);
    expect(res.status).toBe(200);
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };

  test("an anonymous visitor gets the login document, not a 401 JSON body", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const res = await app.request("/manage/login");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain('data-page="login"');
    expect(html).toContain("/wxt/manage/assets/islands/login.js");
    expect(html).not.toContain("队伍管理");
  });

  test("a valid cookie on /manage/login goes to the console, or to /password while flagged", async () => {
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    // Bootstrap admin still carries the flag.
    const flagged = await loginCookie(app, "admin", "admin");
    const toPassword = await app.request("/manage/login", { headers: { cookie: flagged } });
    expect(toPassword.status).toBe(302);
    expect(toPassword.headers.get("location")).toBe("/wxt/manage/password");

    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
    const normal = await loginCookie(app, "tester", "tester-pass");
    const toConsole = await app.request("/manage/login", { headers: { cookie: normal } });
    expect(toConsole.status).toBe(302);
    expect(toConsole.headers.get("location")).toBe("/wxt/manage");
  });

  test("a stale or unknown cookie is treated as anonymous", async () => {
    const app = createApp(makeCfg(), { dataDir });
    for (const cookie of ["cxtool-admin=bogus", "cxtool-admin="]) {
      const res = await app.request("/manage/login", { headers: { cookie } });
      expect(res.status).toBe(200);
    }
  });

  test("/manage/password, /manage/me, /manage/teams, /manage/managers and /manage/settings redirect an anonymous visitor to login", async () => {
    const app = createApp(makeCfg(), { dataDir });
    for (const path of [
      "/manage/password",
      "/manage/me",
      "/manage/teams",
      "/manage/managers",
      "/manage/settings",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/wxt/manage/login");
    }
  });

  test("/manage/me sends a flagged manager to the password page", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const cookie = await loginCookie(app, "admin", "admin");
    const res = await app.request("/manage/me", { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("/manage/me renders the account page for a manager without the flag", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "org", orgIds: [] });
    const app = createApp(cfg, { dataDir, managers });
    const cookie = await loginCookie(app, "tester", "tester-pass");

    const me = await app.request("/manage/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    const html = await me.text();
    expect(html).toContain('data-page="me"');
    expect(html).toContain("/wxt/manage/assets/islands/me.js");
    expect(html).toContain('"username":"tester"');
    expect(html).not.toContain("管理员管理");

    // The password page is for the forced change only; self-service change
    // lives on「我的」, so an unflagged manager is redirected there.
    const password = await app.request("/manage/password", { headers: { cookie } });
    expect(password.status).toBe(302);
    expect(password.headers.get("location")).toBe("/wxt/manage/me");
  });

  test("the password page is only rendered for a manager still on the bootstrap password", async () => {
    const app = createApp(makeCfg(), { dataDir });
    const flagged = await loginCookie(app, "admin", "admin");
    const page = await app.request("/manage/password", { headers: { cookie: flagged } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-page="password"');
    expect(html).toContain("/wxt/manage/assets/islands/password.js");

    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "org", orgIds: [] });
    const open = createApp(makeCfg(), { dataDir, managers });
    const cookie = await loginCookie(open, "tester", "tester-pass");
    const redirected = await open.request("/manage/password", { headers: { cookie } });
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe("/wxt/manage/me");
  });

  /**
   * The teams page embeds the same row shape GET /teams answers (never a
   * password) so the table paints with the document; the island still owns the
   * authoritative list after any mutation.
   */
  test("/manage/teams renders the scoped team rows and sends a flagged manager to the password page", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
    const teamsDir = new TeamDirectory(join(dataDir, "teams.json"));
    teamsDir.replace([
      {
        id: "t1",
        icpcId: "icpc1",
        name: "队伍一",
        displayName: "Team One",
        orgId: null,
        groupIds: [],
        seat: "A-101",
        contestIds: ["c1"],
        members: ["甲", "乙"],
      },
      {
        id: "t2",
        icpcId: "icpc2",
        name: "队伍二",
        displayName: "Team Two",
        orgId: null,
        groupIds: [],
        seat: "B-202",
        // A contest the directory does not know: the row falls back to the id.
        contestIds: ["c9"],
        members: [],
      },
    ]);
    // The contest names come from the directory, never from the team record.
    const contestsDir = new ContestDirectory(join(dataDir, "contests.json"));
    contestsDir.replace([{ id: "c1", name: "比赛一" }]);
    const accountsDir = new AccountDirectory(
      join(dataDir, "directory-accounts.json"),
      new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))),
    );
    const accounts: Record<string, TeamAccount> = {
      [accountKey("t1", "team101")]: {
        username: "team101",
        userId: "u1",
        roles: ["team"],
        enabled: true,
        passwordEnc: null,
      },
    };
    accountsDir.replace(accounts);
    const app = createApp(cfg, { dataDir, managers, teamsDir, accountsDir, contestsDir });
    const cookie = await loginCookie(app, "tester", "tester-pass");

    // Both spellings reach the one handler (the router treats them as two paths).
    for (const path of ["/manage/teams", "/manage/teams/"]) {
      const res = await app.request(path, { headers: { cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-page="teams"');
      expect(html).toContain("/wxt/manage/assets/islands/teams.js");
      expect(html).toContain('"name":"Team One"');
      // Contest names come from contests.json; an unknown id falls back to itself.
      expect(html).toContain('"contests":[{"id":"c1","name":"比赛一"}]');
      expect(html).toContain('"contests":[{"id":"c9","name":"c9"}]');
      // The old id-only field is gone from the contract, not merely unused.
      expect(html).not.toContain("contestIds");
      expect(html).toContain('"username":"team101"');
      expect(html).toContain('"hasPassword":false');
      // No password material of any kind reaches the browser.
      expect(html).not.toContain("passwordEnc");
      expect(html).not.toContain("passwordHash");
    }

    const flagged = new ManagerStore(join(dataDir, "managers.json"));
    flagged.create({ username: "flagged", password: "flagged-pass", role: "super", orgIds: [] });
    flagged.update("flagged", { mustChangePassword: true });
    const flaggedApp = createApp(makeCfg(), { dataDir, managers: flagged });
    const flaggedCookie = await loginCookie(flaggedApp, "flagged", "flagged-pass");
    const blocked = await flaggedApp.request("/manage/teams", { headers: { cookie: flaggedCookie } });
    expect(blocked.status).toBe(302);
    expect(blocked.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("/manage/managers renders for a super admin, and a non-super is redirected instead of 403", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
    managers.create({ username: "orgman", password: "org-pass", role: "org", orgIds: [] });
    managers.create({ username: "flagged", password: "flagged-pass", role: "super", orgIds: [] });
    managers.update("flagged", { mustChangePassword: true });
    const app = createApp(cfg, { dataDir, managers });

    const superCookie = await loginCookie(app, "tester", "tester-pass");
    for (const path of ["/manage/managers", "/manage/managers/"]) {
      const res = await app.request(path, { headers: { cookie: superCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-page="managers"');
      expect(html).toContain("/wxt/manage/assets/islands/managers.js");
      expect(html).toContain('"username":"tester"');
      // The page data carries only the signed-in name: no secret of any kind,
      // and the manager list itself comes from the API on load.
      expect(html).not.toContain("tokenSha256");
      expect(html).not.toContain("passwordHash");
      // No token field of any kind is embedded: the list (and every hasToken
      // flag) comes from the API, and a plaintext token only ever exists in the
      // create/reset response.
      expect(html).not.toContain('"token"');
    }

    // An org-role manager must not walk into a dead-end 403 page.
    const orgCookie = await loginCookie(app, "orgman", "org-pass");
    const org = await app.request("/manage/managers", { headers: { cookie: orgCookie } });
    expect(org.status).toBe(302);
    expect(org.headers.get("location")).toBe("/wxt/manage");

    const flaggedCookie = await loginCookie(app, "flagged", "flagged-pass");
    const flagged = await app.request("/manage/managers", { headers: { cookie: flaggedCookie } });
    expect(flagged.status).toBe(302);
    expect(flagged.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("/manage/settings renders for a super admin, and a non-super is redirected instead of 403", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
    managers.create({ username: "orgman", password: "org-pass", role: "org", orgIds: [] });
    managers.create({ username: "flagged", password: "flagged-pass", role: "super", orgIds: [] });
    managers.update("flagged", { mustChangePassword: true });
    const app = createApp(cfg, { dataDir, managers });

    const superCookie = await loginCookie(app, "tester", "tester-pass");
    for (const path of ["/manage/settings", "/manage/settings/"]) {
      const res = await app.request(path, { headers: { cookie: superCookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-page="settings"');
      expect(html).toContain("/wxt/manage/assets/islands/settings.js");
      // The page embeds no settings snapshot and no secret: the island reads
      // GET /settings (masked token, no password) on load.
      expect(html).not.toContain("adminPassword");
      expect(html).not.toContain("tokenMasked");
      expect(html).not.toContain("passwordHash");
      expect(html).not.toContain('"token"');
    }

    const orgCookie = await loginCookie(app, "orgman", "org-pass");
    const org = await app.request("/manage/settings", { headers: { cookie: orgCookie } });
    expect(org.status).toBe(302);
    expect(org.headers.get("location")).toBe("/wxt/manage");

    const flaggedCookie = await loginCookie(app, "flagged", "flagged-pass");
    const flagged = await app.request("/manage/settings", { headers: { cookie: flaggedCookie } });
    expect(flagged.status).toBe(302);
    expect(flagged.headers.get("location")).toBe("/wxt/manage/password");
  });

  test("the page routes work under the production /wxt mount", async () => {
    const mounted = new Hono().route("/wxt", createApp(makeCfg(), { dataDir }));
    const res = await mounted.request("/wxt/manage/login");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("/wxt/manage/assets/islands/login.js");
    // The /manage/* 404 fallback must not swallow the page.
    expect((await mounted.request("/wxt/manage/nope")).status).toBe(404);
  });
});

describe("password API registration order (bootstrap deadlock)", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "shell-order-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a must-change-password admin can change it and only then reach /settings", async () => {
    const cfg = makeCfg();
    // Empty data dir: createApp bootstraps admin/admin with the flag set.
    const app = createApp(cfg, { dataDir });
    const loginRes = await login(app, "admin", "admin");
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    const blocked = await app.request(`${MANAGE_API_PREFIX}/settings`, { headers });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "must-change-password" });

    // /password sits above the app.use pair, otherwise this is a 403 too and
    // admin/admin is locked out of the console forever.
    const changed = await app.request(`${MANAGE_API_PREFIX}/password`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ current: "admin", next: "admin-new-secret" }),
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ ok: true });

    const allowed = await app.request(`${MANAGE_API_PREFIX}/settings`, { headers });
    expect(allowed.status).toBe(200);

    // The change is real: the old password no longer logs in.
    expect((await login(app, "admin", "admin")).status).toBe(401);
    expect((await login(app, "admin", "admin-new-secret")).status).toBe(200);
  });

  test("a wrong current password keeps the flag and stays 403", async () => {
    const cfg = makeCfg();
    const app = createApp(cfg, { dataDir });
    const { token } = (await (await login(app, "admin", "admin")).json()) as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    const changed = await app.request(`${MANAGE_API_PREFIX}/password`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ current: "wrong", next: "admin-new-secret" }),
    });
    expect(changed.status).toBe(400);
    expect((await changed.json()) as { reason: string }).toMatchObject({ reason: "bad-current" });
    expect((await app.request(`${MANAGE_API_PREFIX}/settings`, { headers })).status).toBe(403);
  });

  test("POST /me/token replaces the gateway token and returns it exactly once", async () => {
    const cfg = makeCfg();
    const managers = new ManagerStore(join(dataDir, "managers.json"));
    managers.bootstrapDefault();
    managers.update("admin", { mustChangePassword: false });
    const app = createApp(cfg, { dataDir, managers });
    const headers = await adminAuthHeaders(cfg, managers, "admin");

    const res = await app.request(`${MANAGE_API_PREFIX}/me/token`, { method: "POST", headers });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect(token).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{32}$/);
    expect(managers.findByToken(token)?.username).toBe("admin");
  });

  test("POST /me/token is gated like every other API route", async () => {
    const app = createApp(makeCfg(), { dataDir });
    expect((await app.request(`${MANAGE_API_PREFIX}/me/token`, { method: "POST" })).status).toBe(401);
  });
});
