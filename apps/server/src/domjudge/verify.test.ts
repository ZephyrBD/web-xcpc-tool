import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { loadConfig, type Config } from "../config";
import { verifyTeamToken, type TeamTokenPayload } from "../auth/token";
import { inLoginWindow, verifyTeamCode } from "./verify";
import { createApp } from "../server";
import { SecretBox } from "../store/secretbox";
import { TeamCodeStore } from "../directory/codes";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import { AccountDirectory, accountKey, type TeamAccount } from "../directory/accounts";
import { OrgDirectory } from "../directory/orgs";
import { LoginRequestStore } from "../auth/loginRequests";
import { LoginHistoryStore } from "../admin/loginHistory";

const SECRET = "test-secret";
const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const OPEN_NOW = new Date("2026-01-01T09:00:00Z");
const CLOSED_WINDOW = { start: "2026-01-01T00:00:00Z", end: "2026-01-01T08:00:00Z" };
const CLOSED_NOW = new Date("2026-01-01T09:00:00Z");

const TEMP_DIRS: string[] = [];
afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function testCfg(teamLogin: { start: string; end: string } = { start: "", end: "" }): Config {
  return {
    ...loadConfig("/nonexistent/settings.json"),
    jwt: { secret: SECRET, ttlSeconds: 600 },
    domjudge: { baseUrl: "http://test.local", adminUser: "", adminPassword: "", timeoutSeconds: 10 },
    teamLogin,
  };
}

function makeAccount(teamId: string, username: string, roles: string[] = ["team"]): TeamAccount {
  return { username, userId: `u-${username}`, roles, enabled: true, passwordEnc: null };
}

type TeamSpec = {
  teamId: string;
  icpcId?: string | null;
  name?: string;
  displayName?: string | null;
  orgId?: string | null;
  seat?: string | null;
};

function toRecord(spec: TeamSpec): TeamRecord {
  return {
    id: spec.teamId,
    icpcId: spec.icpcId === undefined ? null : spec.icpcId,
    name: spec.name ?? `队伍 ${spec.teamId}`,
    displayName: spec.displayName === undefined ? null : spec.displayName,
    orgId: spec.orgId === undefined ? null : spec.orgId,
    groupIds: [],
    seat: spec.seat === undefined ? null : spec.seat,
    contestIds: [],
    members: [],
  };
}

const DEFAULT_TEAM: TeamSpec = { teamId: "t1", icpcId: "icpc1", orgId: "o1", seat: "A-101" };

type WorldOptions = {
  code?: string;
  team?: TeamSpec;
  accounts?: TeamAccount[];
  orgs?: Array<{ id: string; name: string }>;
  teamLogin?: { start: string; end: string };
  requests?: LoginRequestStore;
};

/** A self-contained directory world: one team, its code, its accounts and its org. */
function world(opts: WorldOptions = {}) {
  const dir = tempDir("verify-store-");
  const cfg = testCfg(opts.teamLogin);
  const codes = new TeamCodeStore(join(dir, "team-codes.json"));
  const teams = new TeamDirectory(join(dir, "teams.json"));
  const orgs = new OrgDirectory(join(dir, "organizations.json"));
  const accounts = new AccountDirectory(join(dir, "directory-accounts.json"), new SecretBox(KEY));
  const spec = opts.team ?? DEFAULT_TEAM;
  const code = codes.set(spec.teamId, opts.code ?? "abcdefgh2345");
  teams.replace([toRecord(spec)]);
  orgs.replace(opts.orgs ?? [{ id: "o1", name: "清华大学" }]);
  const rows = opts.accounts ?? [makeAccount(spec.teamId, "team1")];
  accounts.replace(Object.fromEntries(rows.map((a) => [accountKey(spec.teamId, a.username), a])));
  const deps = {
    codes,
    teams,
    accounts,
    orgs,
    cfg,
    requests: opts.requests,
  };
  return { dir, cfg, codes, teams, orgs, accounts, spec, code, deps };
}

function createTestApp(w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) {
  return createApp(w.cfg, {
    dataDir: w.dir,
    codes: w.codes,
    teamsDir: w.teams,
    accountsDir: w.accounts,
    orgsDir: w.orgs,
    ...extra,
  });
}

async function tokenOf(res: Response): Promise<TeamTokenPayload | null> {
  const cookie = res.headers.get("set-cookie") ?? "";
  const raw = /cxtool-token=([^;]+)/.exec(cookie)?.[1] ?? "";
  return verifyTeamToken(SECRET, raw);
}

describe("inLoginWindow", () => {
  const base = new Date("2026-01-01T10:00:00Z");

  test("both empty = always allowed", () => {
    const w = { start: "", end: "" };
    expect(inLoginWindow(new Date("2000-01-01T00:00:00Z"), w)).toBe(true);
    expect(inLoginWindow(base, w)).toBe(true);
  });

  test("inside the window is allowed", () => {
    const w = { start: "2026-01-01T09:00:00Z", end: "2026-01-01T11:00:00Z" };
    expect(inLoginWindow(base, w)).toBe(true);
  });

  test("before start is rejected", () => {
    const w = { start: "2026-01-01T10:00:01Z", end: "" };
    expect(inLoginWindow(base, w)).toBe(false);
  });

  test("after end is rejected", () => {
    const w = { start: "", end: "2026-01-01T09:59:59Z" };
    expect(inLoginWindow(base, w)).toBe(false);
  });

  test("boundary instants are inclusive", () => {
    expect(inLoginWindow(base, { start: "2026-01-01T10:00:00Z", end: "" })).toBe(true);
    expect(inLoginWindow(base, { start: "", end: "2026-01-01T10:00:00Z" })).toBe(true);
  });

  test("only-end set = allowed from the beginning until end", () => {
    const w = { start: "", end: "2026-01-01T12:00:00Z" };
    expect(inLoginWindow(new Date("2020-01-01T00:00:00Z"), w)).toBe(true);
    expect(inLoginWindow(new Date("2027-01-01T00:00:00Z"), w)).toBe(false);
  });

  test("only-start set = allowed from start until forever", () => {
    const w = { start: "2026-01-01T12:00:00Z", end: "" };
    expect(inLoginWindow(new Date("2020-01-01T00:00:00Z"), w)).toBe(false);
    expect(inLoginWindow(new Date("2027-01-01T00:00:00Z"), w)).toBe(true);
  });
});

describe("verifyTeamCode account selection", () => {
  test("single team-role account signs a token carrying that account", async () => {
    const w = world();
    const r = await verifyTeamCode(w.code, { ...w.deps, now: OPEN_NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.account).toBe("team1");
    expect(await verifyTeamToken(SECRET, r.token)).toEqual({
      role: "team",
      sub: "t1",
      account: "team1",
    });
  });

  test("two team-role accounts ask the caller to pick, and picking signs the chosen one", async () => {
    const w = world({
      accounts: [makeAccount("t1", "team2a"), makeAccount("t1", "team2b")],
    });
    const first = await verifyTeamCode(w.code, { ...w.deps, now: OPEN_NOW });
    expect(first).toMatchObject({ ok: false, reason: "choose-account", teamId: "t1" });
    if (first.ok || first.reason !== "choose-account") throw new Error("expected choose-account");
    expect(first.accounts.map((a) => a.username)).toEqual(["team2a", "team2b"]);
    // the labels are display text, not a second copy of the pick key
    expect(first.accounts[0].label).toContain("team2a");
    expect(first.accounts[0].label).not.toBe(first.accounts[0].username);

    const second = await verifyTeamCode(w.code, { ...w.deps, now: OPEN_NOW, account: "team2b" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(await verifyTeamToken(SECRET, second.token)).toEqual({
      role: "team",
      sub: "t1",
      account: "team2b",
    });
  });

  test("a jury account is never choosable and never injected", async () => {
    // One team account + one jury account: the team account is used directly.
    const solo = world({
      accounts: [makeAccount("t1", "team1"), makeAccount("t1", "jury1", ["jury"])],
    });
    const direct = await verifyTeamCode(solo.code, { ...solo.deps, now: OPEN_NOW });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.account).toBe("team1");

    // Two team accounts + one jury account: the picker offers only the team ones.
    const multi = world({
      accounts: [
        makeAccount("t1", "team1"),
        makeAccount("t1", "team2b"),
        makeAccount("t1", "jury1", ["jury"]),
      ],
    });
    const pick = await verifyTeamCode(multi.code, { ...multi.deps, now: OPEN_NOW });
    if (pick.ok || pick.reason !== "choose-account") throw new Error("expected choose-account");
    expect(pick.accounts.map((a) => a.username)).toEqual(["team1", "team2b"]);

    // Naming a jury account explicitly is refused, not honoured.
    expect(await verifyTeamCode(multi.code, { ...multi.deps, now: OPEN_NOW, account: "jury1" })).toEqual({
      ok: false,
      reason: "bad-code",
    });
  });

  test("a pick outside the offered set is refused as bad-code", async () => {
    const w = world({
      accounts: [makeAccount("t1", "team1"), makeAccount("t1", "team2b")],
    });
    expect(await verifyTeamCode(w.code, { ...w.deps, now: OPEN_NOW, account: "nope" })).toEqual({
      ok: false,
      reason: "bad-code",
    });
  });

  test("a team with no team-role account cannot log in", async () => {
    const w = world({ accounts: [makeAccount("t1", "jury1", ["jury"])] });
    expect(await verifyTeamCode(w.code, { ...w.deps, now: OPEN_NOW })).toEqual({
      ok: false,
      reason: "bad-code",
    });
  });

  test("a disabled team account is never offered, signed or picked", async () => {
    // A team whose accounts DOMjudge has all disabled: the flag is the
    // operator's mid-contest block, so no token may be signed for them even
    // though the tool still holds their passwords.
    const allDisabled = world({
      accounts: [
        { ...makeAccount("t1", "team1"), enabled: false },
        { ...makeAccount("t1", "team2b"), enabled: false },
      ],
    });
    expect(await verifyTeamCode(allDisabled.code, { ...allDisabled.deps, now: OPEN_NOW })).toEqual({
      ok: false,
      reason: "bad-code",
    });

    // One enabled + one disabled: the picker offers only the enabled one, and
    // the disabled one is refused even when named explicitly.
    const mixed = world({
      accounts: [
        makeAccount("t1", "team1"),
        { ...makeAccount("t1", "team2b"), enabled: false },
      ],
    });
    const r = await verifyTeamCode(mixed.code, { ...mixed.deps, now: OPEN_NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.account).toBe("team1");
    expect(await verifyTeamCode(mixed.code, { ...mixed.deps, now: OPEN_NOW, account: "team2b" })).toEqual({
      ok: false,
      reason: "bad-code",
    });
  });

  test("wrong code reports bad-code", async () => {
    const w = world();
    expect(await verifyTeamCode("zzzzzzzzzzzz", { ...w.deps, now: OPEN_NOW })).toEqual({
      ok: false,
      reason: "bad-code",
    });
  });

  test("code matching is case-insensitive and trimmed", async () => {
    const w = world();
    const r = await verifyTeamCode(`  ${w.code.toUpperCase()} `, { ...w.deps, now: OPEN_NOW });
    expect(r.ok).toBe(true);
  });
});

describe("verifyTeamCode approval requests", () => {
  test("the approval request records team id, org, org name and seat", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    const r = await verifyTeamCode(w.code, { ...w.deps, now: CLOSED_NOW });
    expect(r.ok).toBe(false);
    if (r.ok || r.reason !== "waiting") throw new Error("expected waiting");
    expect(r.request).toMatchObject({
      teamId: "t1",
      teamCode: "abcdefgh2345",
      teamName: "队伍 t1",
      orgId: "o1",
      orgName: "清华大学",
      seat: "A-101",
      accountUsername: null,
    });
  });

  test("the context can override the display name, org name and ip", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    const r = await verifyTeamCode(w.code, {
      ...w.deps,
      now: CLOSED_NOW,
      context: {
        ip: "10.0.0.7",
        teamNameOf: () => "显示名",
        orgNameOf: () => "显示组织",
      },
    });
    if (r.ok || r.reason !== "waiting") throw new Error("expected waiting");
    expect(r.request).toMatchObject({ teamName: "显示名", orgName: "显示组织", ip: "10.0.0.7" });
  });

  test("a pending request is reused by teamId even after the team code changes", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests, code: "abcdefgh2345" });
    const first = await verifyTeamCode(w.code, { ...w.deps, now: CLOSED_NOW });
    if (first.ok || first.reason !== "waiting") throw new Error("expected waiting");
    const original = first.request;

    const newCode = w.codes.set("t1");
    expect(newCode).not.toBe(w.code);
    const second = await verifyTeamCode(newCode, { ...w.deps, now: CLOSED_NOW });
    if (second.ok || second.reason !== "waiting") throw new Error("expected waiting");
    expect(second.request.id).toBe(original.id);
    expect(requests.listPending()).toHaveLength(1);
  });

  test("onRequestCreated fires for a new request only, not for a reused one", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    const seen: string[] = [];
    const context = { onRequestCreated: (r: { id: string }) => seen.push(r.id) };
    await verifyTeamCode(w.code, { ...w.deps, now: CLOSED_NOW, context });
    await verifyTeamCode(w.code, { ...w.deps, now: CLOSED_NOW, context });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(requests.listPending()[0].id);
  });

  test("wrong code while the window is closed reports outside-window and creates nothing", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    expect(await verifyTeamCode("zzzzzzzzzzzz", { ...w.deps, now: CLOSED_NOW })).toEqual({
      ok: false,
      reason: "outside-window",
    });
    expect(requests.listAll()).toHaveLength(0);
  });

  test("a valid code while the window is closed reports outside-window without a request store", async () => {
    const w = world({ teamLogin: CLOSED_WINDOW });
    expect(await verifyTeamCode(w.code, { ...w.deps, now: CLOSED_NOW })).toEqual({
      ok: false,
      reason: "outside-window",
    });
  });
});

describe("GET /public/verify route", () => {
  test("correct code redirects to / with a token carrying the team id and its account", async () => {
    const w = world();
    const history = new LoginHistoryStore(join(w.dir, "hist.json"));
    const app = createTestApp(w, { loginHistory: history });
    const res = await app.request(`/public/verify?code=${w.code}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("cxtool-token=");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team1" });
    expect(history.list()[0]).toMatchObject({ teamId: "t1", teamCode: w.code });
  });

  test("under /wxt mount, redirect lands on / and the cookie path is /", async () => {
    const w = world();
    const app = new Hono().route("/wxt", createTestApp(w));
    const res = await app.request(`/wxt/public/verify?code=${w.code}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).toContain("Path=/");
    expect((await tokenOf(res))?.sub).toBe("t1");
  });

  test("valid next query redirects there after verification", async () => {
    const w = world();
    const app = createTestApp(w);
    const res = await app.request(`/public/verify?code=${w.code}&next=%2Fscoreboard`, {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/scoreboard");
    expect(res.headers.get("set-cookie")).toContain("Path=/");
  });

  test("unsafe next values fall back to the default redirect", async () => {
    const w = world();
    const app = createTestApp(w);
    for (const next of ["//evil.com", "http://evil.com", "%2F%2Fevil.com", "%2F..%5Cevil", "/x?y=1%0d%0aSet-Cookie: x"]) {
      const res = await app.request(`/public/verify?code=${w.code}&next=${next}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
    }
  });

  test("the form page preserves next as a hidden field", async () => {
    const w = world();
    const app = createTestApp(w);
    const res = await app.request("/public/verify?next=%2Fscoreboard");
    const text = await res.text();
    expect(text).toContain('name="next"');
    expect(text).toContain('value="/scoreboard"');
  });

  test("wrong code returns 403 HTML page with the generic message", async () => {
    const w = world();
    const app = createTestApp(w);
    const res = await app.request("/public/verify?code=zzzzzzzzzzzz");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("队伍码不正确");
  });

  test("valid code outside the window returns the waiting page and records a request", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    const app = createTestApp(w, { loginRequests: requests });
    const res = await app.request(`/public/verify?code=${w.code}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("等待管理员审批");
    expect(text).toContain(requests.listPending()[0].id);
  });

  test("no restriction when the window is empty (default config)", async () => {
    const w = world();
    const app = createTestApp(w);
    expect((await app.request(`/public/verify?code=${w.code}`, { redirect: "manual" })).status).toBe(302);
  });

  test("GET /public/verify without code renders the type-in form page", async () => {
    const w = world();
    const app = createTestApp(w);
    const res = await app.request("/public/verify");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const text = await res.text();
    expect(text).toContain("请输入屏幕上显示的队伍码开始登录");
    expect(text).toContain('action="/wxt/public/verify"');
    expect(text).toContain('name="code"');
  });

  test("blank code re-renders the form with the empty hint", async () => {
    const w = world();
    const app = createTestApp(w);
    const res = await app.request("/public/verify?code=");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("队伍码不能为空");
  });

  test("whitespace-only code re-renders the form with the empty hint", async () => {
    const w = world();
    const app = createTestApp(w);
    expect(await (await app.request("/public/verify?code=%20%20")).text()).toContain(
      "队伍码不能为空",
    );
  });

  test("code is escaped on the miss page (XSS regression)", async () => {
    const w = world();
    const app = createTestApp(w);
    const text = await (await app.request("/public/verify?code=<script>alert(1)</script>")).text();
    expect(text).not.toContain("<script>alert(1)</script>");
  });

  test("waiting page renders under a /wxt mount", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({ teamLogin: CLOSED_WINDOW, requests });
    const app = new Hono().route("/wxt", createTestApp(w, { loginRequests: requests }));
    const res = await app.request(`/wxt/public/verify?code=${w.code}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("等待管理员审批");
  });
});

describe("account picker HTTP flow", () => {
  const twoAccounts = () =>
    world({ accounts: [makeAccount("t1", "team2a"), makeAccount("t1", "team2b")] });

  test("choose-account renders a POST form carrying code, teamId and next", async () => {
    const w = twoAccounts();
    const app = createTestApp(w);
    const res = await app.request(`/public/verify?code=${w.code}&next=%2Fscoreboard`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("选择登录账号");
    expect(html).toContain('method="post"');
    expect(html).toContain('action="/wxt/public/verify/pick"');
    expect(html).toContain('name="code"');
    expect(html).toContain(`value="${w.code}"`);
    expect(html).toContain('name="teamId"');
    expect(html).toContain('value="t1"');
    expect(html).toContain('value="team2a"');
    expect(html).toContain('value="team2b"');
    expect(html).toContain('name="next"');
    expect(html).toContain('value="/scoreboard"');
  });

  test("the choose-account page drops an unsafe next (open-redirect guard)", async () => {
    const w = twoAccounts();
    const app = createTestApp(w);
    for (const next of ["%2F%2Fevil.example", "https%3A%2F%2Fevil.example"]) {
      const html = await (await app.request(`/public/verify?code=${w.code}&next=${next}`)).text();
      expect(html).not.toContain("evil.example");
    }
  });

  test("picking an account re-verifies, signs its token and honors next", async () => {
    const w = twoAccounts();
    const history = new LoginHistoryStore(join(w.dir, "hist.json"));
    const app = createTestApp(w, { loginHistory: history });
    const res = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: w.code,
        teamId: "t1",
        account: "team2b",
        next: "/scoreboard",
      }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/scoreboard");
    expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team2b" });
    expect(history.list()[0]).toMatchObject({ teamId: "t1", teamCode: w.code });
  });

  test("picking an account that is not offered is refused", async () => {
    const w = twoAccounts();
    const app = createTestApp(w);
    const res = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: w.code, teamId: "t1", account: "jury1" }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("队伍码不正确");
  });

  test("picking a disabled account is refused and signs no token", async () => {
    const w = world({
      accounts: [
        makeAccount("t1", "team2a"),
        { ...makeAccount("t1", "team2b"), enabled: false },
      ],
    });
    const app = createTestApp(w);
    const res = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: w.code, teamId: "t1", account: "team2b" }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("队伍码不正确");
  });

  test("picking with an unsafe next falls back to /", async () => {
    const w = twoAccounts();
    const app = createTestApp(w);
    const res = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: w.code,
        teamId: "t1",
        account: "team2a",
        next: "//evil.example",
      }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  test("picking with a blank code re-renders the form page", async () => {
    const w = twoAccounts();
    const app = createTestApp(w);
    const res = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: "", teamId: "t1", account: "team2a" }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("队伍码不能为空");
  });
});

describe("GET /public/verify/claim", () => {
  test("claim signs the approved request with the first team-role account", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({
      teamLogin: CLOSED_WINDOW,
      requests,
      accounts: [makeAccount("t1", "team1"), makeAccount("t1", "team2b")],
    });
    const app = createTestApp(w, { loginRequests: requests });
    await app.request(`/public/verify?code=${w.code}`);
    const pending = requests.listPending()[0];
    expect(pending.accountUsername).toBeNull();
    requests.decide(pending.id, "approved");
    const res = await app.request(`/public/verify/claim?req=${pending.id}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team1" });
  });

  test("a pick posted outside the window is ignored: the claim signs the first team-role account", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({
      teamLogin: CLOSED_WINDOW,
      requests,
      accounts: [makeAccount("t1", "team1"), makeAccount("t1", "jury1", ["jury"])],
    });
    const app = createTestApp(w, { loginRequests: requests });
    // A closed-window submission of the picker form names another role's account.
    const pick = await app.request("/public/verify/pick", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: w.code, teamId: "t1", account: "jury1" }).toString(),
    });
    expect(pick.status).toBe(200);
    const pending = requests.listPending()[0];
    // Nothing validated that name, so the request must not remember it.
    expect(pending.accountUsername).toBeNull();
    requests.decide(pending.id, "approved");
    const res = await app.request(`/public/verify/claim?req=${pending.id}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team1" });
  });

  test("claim-time guard refuses a stored account outside the team-role set", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({
      requests,
      accounts: [
        makeAccount("t1", "team1"),
        makeAccount("t1", "jury1", ["jury"]),
        makeAccount("t1", "admin", ["admin"]),
      ],
    });
    const app = createTestApp(w, { loginRequests: requests });
    for (const forged of ["jury1", "admin", "no-such-account"]) {
      // Bypass the create path (which now always stores null) to simulate a
      // tampered/legacy row carrying an arbitrary name.
      const crafted = requests.create({
        teamId: "t1",
        teamCode: w.code,
        teamName: "队伍 t1",
        accountUsername: forged,
        ip: null,
      });
      requests.decide(crafted.id, "approved");
      const res = await app.request(`/public/verify/claim?req=${crafted.id}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team1" });
    }
  });

  test("claim-time guard keeps a genuinely picked second team-role account", async () => {
    const requests = new LoginRequestStore(join(tempDir("verify-req-"), "login-requests.json"));
    const w = world({
      requests,
      accounts: [makeAccount("t1", "team1"), makeAccount("t1", "team2b")],
    });
    const app = createTestApp(w, { loginRequests: requests });
    const crafted = requests.create({
      teamId: "t1",
      teamCode: w.code,
      teamName: "队伍 t1",
      accountUsername: "team2b",
      ip: null,
    });
    requests.decide(crafted.id, "approved");
    const res = await app.request(`/public/verify/claim?req=${crafted.id}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(await tokenOf(res)).toEqual({ role: "team", sub: "t1", account: "team2b" });
  });
});