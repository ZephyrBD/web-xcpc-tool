import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resetContextPathNotice, type Config } from "../config";
import { initLogger, log } from "../log/logger";
import { ManagerStore } from "../managers/store";
import { createApp } from "../server";
import type { DjClient } from "../domjudge/client";
import { GatewayAudit } from "../gateway/audit";
import { MANAGE_API_PREFIX, adminAuthHeaders } from "./auth";
import {
  applySettingsPatch,
  assertContestIdMutable,
  maskToken,
  safeSettingsView,
  settingsPatchSchema,
} from "./settings";

const loadConfigWithSecret = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "test-secret", ttlSeconds: 3600 },
});

/**
 * Settings API tests act as an ordinary super account: the bootstrapped
 * admin/admin still has `mustChangePassword` set, which the API gate rejects.
 */
async function authHeaders(cfg: Config, dataDir: string): Promise<Record<string, string>> {
  const managers = new ManagerStore(join(dataDir, "managers.json"));
  if (!managers.get("tester")) {
    managers.create({ username: "tester", password: "tester-pass", role: "super", orgIds: [] });
  }
  return adminAuthHeaders(cfg, managers, "tester");
}

describe("settings routes", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "settings-test-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("GET masks secrets and never returns passwords or an admin block", async () => {
    const cfg = {
      ...loadConfigWithSecret(),
      print: { token: "super-secret-token-1234", forwardUrl: "" },
      domjudge: {
        baseUrl: "http://dj.example.com",
        adminUser: "djadmin",
        adminPassword: "dj-pass",
        timeoutSeconds: 10,
      },
    };
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      headers: await authHeaders(cfg, dataDir),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect((body.domjudge as Record<string, unknown>).baseUrl).toBe("http://dj.example.com");
    expect((body.domjudge as Record<string, unknown>).adminUser).toBe("djadmin");
    expect((body.print as Record<string, unknown>).tokenMasked).toBe(maskToken("super-secret-token-1234"));
    expect(Object.hasOwn(body, "admin")).toBe(false);
    const text = JSON.stringify(body);
    expect(text).not.toContain("dj-pass");
    expect(text).not.toContain("super-secret-token-1234");
    expect(text).not.toContain("adminPassword");
    expect(text).not.toContain("passwordHash");
  });

  test("GET exposes version info for the footer", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      headers: await authHeaders(cfg, dataDir),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version?: { hash: string; year: number } };
    expect(body.version).toBeDefined();
    expect(body.version?.hash).toMatch(/^(dev|[0-9a-f]{7,})$/);
    expect(body.version?.year).toBe(new Date().getFullYear());
  });

  test("GET requires admin auth", async () => {
    const app = createApp(loadConfigWithSecret(), { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`);
    expect(res.status).toBe(401);
  });

  test("PUT merges provided fields and leaves adminPassword intact on empty string", async () => {
    const cfg = loadConfigWithSecret();
    const settingsPath = join(dataDir, "settings.json");
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    // Seed settings.json with an existing password via a first PUT.
    const seed = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        domjudge: { baseUrl: "http://dj.old", adminUser: "djadmin", adminPassword: "real-pass" },
      }),
    });
    expect(seed.status).toBe(200);

    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ domjudge: { baseUrl: "http://dj.new", adminPassword: "" } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.note).toBe("已保存，立即生效");
    const text = JSON.stringify(body);
    expect(text).not.toContain("real-pass");

    const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(saved.domjudge.baseUrl).toBe("http://dj.new");
    expect(saved.domjudge.adminUser).toBe("djadmin");
    expect(saved.domjudge.adminPassword).toBe("real-pass");
  });

  test("PUT writes a settings.json the config schema accepts, without an admin block", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const settingsPath = join(dataDir, "settings.json");
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers: await authHeaders(cfg, dataDir),
      body: JSON.stringify({
        domjudge: { baseUrl: "https://domjudge.example.com" },
        balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
        print: { token: "print-token-xyz" },
      }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(settingsPath)).toBe(true);
    const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(saved.balloon.contestId).toBe("contest-1");
    expect(saved.balloon.pollIntervalSeconds).toBe(45);
    expect(saved.print.token).toBe("print-token-xyz");
    expect(Object.hasOwn(saved, "admin")).toBe(false);
    // Re-parse through loadConfig to prove the file is schema-valid.
    const reparsed = loadConfig(settingsPath);
    expect(reparsed.balloon.pollIntervalSeconds).toBe(45);
  });

  test("PUT rejects the retired admin block with 400 and writes nothing", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    for (const patch of [
      { admin: { password: "brand-new-pass" } },
      { admin: { username: "chief" } },
      { admin: { passwordHash: "$2b$10$evil" } },
    ]) {
      const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
        method: "PUT",
        headers: await authHeaders(cfg, dataDir),
        body: JSON.stringify(patch),
      });
      expect(res.status).toBe(400);
    }
    expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
  });

  test("PUT leaves print.token unchanged when token is an empty string", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ print: { token: "keep-me" } }),
    });
    await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ print: { token: "" } }),
    });
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.print.token).toBe("keep-me");
  });

  test("forwardUrl is echoed and an empty string clears it, while an absent field does not", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    const settingsPath = join(dataDir, "settings.json");
    const put = (print: Record<string, unknown>) =>
      app.request(`${MANAGE_API_PREFIX}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ print }),
      });

    const set = await put({ token: "keep-me", forwardUrl: "http://print.local/submit" });
    expect(set.status).toBe(200);
    const setView = (await set.json()) as { print: { tokenMasked: string; forwardUrl: string } };
    expect(setView.print.forwardUrl).toBe("http://print.local/submit");
    expect(setView.print.tokenMasked).toBe(maskToken("keep-me"));
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).print.forwardUrl).toBe("http://print.local/submit");

    // Absent means "leave unchanged": the form's other saves must not clear it.
    expect((await put({ token: "" })).status).toBe(200);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).print.forwardUrl).toBe("http://print.local/submit");

    // Present and empty is the documented "only count" switch.
    const cleared = await put({ forwardUrl: "" });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { print: { forwardUrl: string } }).print.forwardUrl).toBe("");
    const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(saved.print.forwardUrl).toBe("");
    expect(saved.print.token).toBe("keep-me");
  });

  test("PUT accepts teamLogin window bounds and the view echoes them", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ teamLogin: { start: "2026-01-01T08:00:00Z", end: "2026-01-01T12:00:00Z" } }),
    });
    expect(res.status).toBe(200);
    const view = (await res.json()) as Record<string, Record<string, unknown>>;
    expect(view.teamLogin).toEqual({ start: "2026-01-01T08:00:00Z", end: "2026-01-01T12:00:00Z" });
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.teamLogin.start).toBe("2026-01-01T08:00:00Z");
    expect(saved.teamLogin.end).toBe("2026-01-01T12:00:00Z");
    // The saved file must re-parse through the full config schema.
    expect(loadConfig(join(dataDir, "settings.json")).teamLogin.end).toBe("2026-01-01T12:00:00Z");
  });

  test("PUT clears the teamLogin window when start/end are empty (留空 = 不限制)", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    // Set a window first so there is something to clear.
    await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ teamLogin: { start: "2026-01-01T08:00:00Z", end: "2026-01-01T12:00:00Z" } }),
    });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ teamLogin: { start: "", end: "" } }),
    });
    expect(res.status).toBe(200);
    const view = (await res.json()) as Record<string, Record<string, unknown>>;
    expect(view.teamLogin).toEqual({ start: "", end: "" });
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.teamLogin.start).toBe("");
    expect(saved.teamLogin.end).toBe("");
  });

  test("PUT rejects a non-ISO teamLogin bound with 400", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers: await authHeaders(cfg, dataDir),
      body: JSON.stringify({ teamLogin: { start: "next-tuesday" } }),
    });
    expect(res.status).toBe(400);
    expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
  });

  test("PUT rejects malformed payloads with 400", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers: await authHeaders(cfg, dataDir),
      body: JSON.stringify({ balloon: { pollIntervalSeconds: 0 } }),
    });
    expect(res.status).toBe(400);
  });

  test("a typo'd key inside any of the four sections is a 400, not a silent 已保存", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    // Each patch is the one-character typo that used to strip to {} and answer
    // 200 while writing nothing (worst for print's forwardUrl clearing).
    const patches = [
      { domjudge: { baseUr: "http://typo.example" } },
      { balloon: { contestID: "c1" } },
      { print: { forwardUr: "http://print.local/submit" } },
      { teamLogin: { stat: "2026-01-01T08:00:00Z" } },
    ];
    for (const patch of patches) {
      const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify(patch),
      });
      expect(res.status).toBe(400);
    }
    // Not one byte was written by the four refusals.
    expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
  });

  test("the four sections still apply a valid patch after the strictness change", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers: await authHeaders(cfg, dataDir),
      body: JSON.stringify({
        domjudge: { baseUrl: "https://dj.strict.example", adminUser: "djadmin", adminPassword: "p" },
        balloon: { contestId: "c1", pollIntervalSeconds: 45 },
        print: { token: "t", forwardUrl: "http://print.example/submit" },
        teamLogin: { start: "", end: "" },
      }),
    });
    expect(res.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.domjudge.baseUrl).toBe("https://dj.strict.example");
    expect(saved.balloon.contestId).toBe("c1");
    expect(saved.print.forwardUrl).toBe("http://print.example/submit");
    expect(saved.teamLogin).toEqual({ start: "", end: "" });
  });

  test("a first-contestId background sync skipped by the lock is reported as skipped", async () => {
    const cfg = loadConfigWithSecret();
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
    const app = createApp(cfg, { dataDir, djClient: client });
    const headers = await authHeaders(cfg, dataDir);

    // A manual sync with no contest id takes the lock and hangs upstream.
    const manual = app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers });
    for (let i = 0; i < 50 && calls === 0; i++) await new Promise((done) => setTimeout(done, 5));
    expect(calls).toBe(1);

    // Landing the first contest id now cannot start its background pull: the
    // response must say the tables are stale instead of "已保存，立即生效".
    const put = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "c1" } }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as { note: string; backgroundSync?: string };
    expect(body.backgroundSync).toBe("skipped");
    expect(body.note).toBe("设置已保存，但数据表未刷新，请点「立即同步」");
    // The save itself did land.
    expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).balloon.contestId).toBe("c1");

    // Release the manual run; the lock frees and a retry can sync.
    release();
    expect((await manual).status).toBe(200);
    expect((await app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers })).status).toBe(200);
  });
});

describe("settingsPatchSchema and safeSettingsView", () => {
  test("rejects any patch carrying the retired admin block", () => {
    for (const patch of [
      { admin: { password: "x" } },
      { admin: { username: "chief" } },
      { admin: { passwordHash: "$2b$10$evil" } },
    ]) {
      expect(settingsPatchSchema.safeParse(patch).success).toBe(false);
    }
    // ...and an unknown top-level key in general, now that the schema is strict.
    expect(settingsPatchSchema.safeParse({ nope: true }).success).toBe(false);
  });

  test("rejects an unknown key inside each of the four sections", () => {
    for (const patch of [
      { domjudge: { baseUr: "https://dj" } },
      { balloon: { contestID: "c1" } },
      { print: { forwardUr: "http://print.example/submit" } },
      { teamLogin: { stat: "2026-01-01T08:00:00Z" } },
    ]) {
      expect(settingsPatchSchema.safeParse(patch).success).toBe(false);
    }
  });

  test("accepts the documented sections", () => {
    const patch = settingsPatchSchema.parse({
      domjudge: { baseUrl: "https://dj", adminUser: "u", adminPassword: "p" },
      balloon: { contestId: "C1", pollIntervalSeconds: 45 },
      print: { token: "t", forwardUrl: "http://print.example/submit" },
      teamLogin: { start: "", end: "" },
    });
    expect(patch.balloon?.contestId).toBe("C1");
    expect(patch.print?.forwardUrl).toBe("http://print.example/submit");
  });

  test("safeSettingsView carries no admin block and no password or token value", () => {
    const cfg: Config = {
      ...loadConfigWithSecret(),
      domjudge: {
        baseUrl: "http://dj",
        adminUser: "djadmin",
        adminPassword: "dj-pass",
        timeoutSeconds: 10,
      },
      print: { token: "print-secret-token", forwardUrl: "http://print.example/submit" },
    };
    const view = safeSettingsView(cfg);
    expect(Object.hasOwn(view, "admin")).toBe(false);
    const text = JSON.stringify(view);
    expect(text).not.toContain("dj-pass");
    expect(text).not.toContain("print-secret-token");
    expect(text).not.toContain("adminPassword");
    expect(text).not.toContain("passwordHash");
    expect(view.print.tokenMasked).toBe(maskToken("print-secret-token"));
    // forwardUrl is not a secret, so it is echoed verbatim.
    expect(view.print.forwardUrl).toBe("http://print.example/submit");
  });
});

describe("assertContestIdMutable (contest id lock)", () => {
  const cfgWithContest = (contestId: string) => ({
    ...loadConfigWithSecret(),
    balloon: { contestId, pollIntervalSeconds: 30 },
  });

  test("an empty current contest id accepts any patch value", () => {
    expect(assertContestIdMutable(cfgWithContest(""), { balloon: { contestId: "c1" } })).toEqual({ ok: true });
  });

  test("a patch that repeats the locked id is accepted (idempotent form saves)", () => {
    expect(assertContestIdMutable(cfgWithContest("c1"), { balloon: { contestId: "c1" } })).toEqual({ ok: true });
  });

  test("a patch that changes the locked id is rejected", () => {
    const result = assertContestIdMutable(cfgWithContest("c1"), { balloon: { contestId: "c2" } });
    expect(result).toEqual({ ok: false, reason: "locked" });
  });

  test("a patch that clears the id is accepted (purge flow)", () => {
    expect(assertContestIdMutable(cfgWithContest("c1"), { balloon: { contestId: "" } })).toEqual({ ok: true });
  });

  test("a patch without a balloon.contestId is accepted", () => {
    expect(assertContestIdMutable(cfgWithContest("c1"), {})).toEqual({ ok: true });
    expect(assertContestIdMutable(cfgWithContest("c1"), { balloon: { pollIntervalSeconds: 60 } })).toEqual({ ok: true });
  });
});

describe("contest id lock on PUT settings", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "contest-lock-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function seed(app: ReturnType<typeof createApp>, headers: Record<string, string>, contestId: string) {
    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId } }),
    });
    expect(res.status).toBe(200);
  }

  test("setting the contest id once is allowed, changing it afterwards is 403 with a Chinese message", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    await seed(app, headers, "contest-1");

    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "contest-2" } }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("contest id locked");
    expect(body.message).toContain("比赛");

    // Nothing was written: disk still holds the original id.
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("contest-1");
  });

  test("re-saving the same contest id keeps working (idempotent settings form)", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    await seed(app, headers, "contest-1");

    const res = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        balloon: { contestId: "contest-1", pollIntervalSeconds: 45 },
        domjudge: { baseUrl: "https://dj.example.com" },
      }),
    });
    expect(res.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("contest-1");
    expect(saved.balloon.pollIntervalSeconds).toBe(45);
  });

  test("a padded contest id is trimmed before it is stored (and can still be re-saved)", async () => {
    // The field is write-once: storing "  C1  " verbatim would lock the real
    // "C1" out forever (a different string → 403), with no unlock but a purge.
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    await seed(app, headers, "  C1  ");

    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("C1");

    const again = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "C1", pollIntervalSeconds: 30 } }),
    });
    expect(again.status).toBe(200);
  });

  test("applySettingsPatch trims a contest id even for a caller that bypassed the schema", () => {
    const live = loadConfigWithSecret();
    const updated = applySettingsPatch(live, { balloon: { contestId: "  C9  " } }, join(dataDir, "settings.json"));
    expect(updated.balloon.contestId).toBe("C9");
    const saved = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
    expect(saved.balloon.contestId).toBe("C9");
  });

  test("a settings PUT registers the new secrets so the file log masks them", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "settings-secret-log-"));
    const logPath = join(logDir, "latest.log");
    initLogger({ logFilePath: logPath, console: false });
    try {
      const cfg = loadConfigWithSecret();
      const app = createApp(cfg, { dataDir });
      const headers = await authHeaders(cfg, dataDir);
      const printToken = "print-token-9271";
      const adminPassword = "dj-rotated-9271";
      const saved = await app.request(`${MANAGE_API_PREFIX}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          print: { token: printToken, forwardUrl: "" },
          domjudge: { adminPassword },
        }),
      });
      expect(saved.status).toBe(200);

      // Both secrets arrive as plaintext on this request; from now on the file
      // logger must mask them (createApp registers them, not index.ts alone).
      log.info("gateway", `print call with ${printToken} / domjudge ${adminPassword}`);
      const text = readFileSync(logPath, "utf8");
      expect(text).not.toContain(printToken);
      expect(text).not.toContain(adminPassword);
      expect(text).toContain("********");
    } finally {
      initLogger({ logFilePath: false });
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  test("GET exposes balloon.locked so the UI can render the field read-only", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await authHeaders(cfg, dataDir);
    const unlocked = (await (await app.request(`${MANAGE_API_PREFIX}/settings`, { headers })).json()) as {
      balloon: { locked?: boolean };
    };
    expect(unlocked.balloon.locked).toBe(false);

    await seed(app, headers, "contest-1");
    const locked = (await (await app.request(`${MANAGE_API_PREFIX}/settings`, { headers })).json()) as {
      balloon: { locked?: boolean };
    };
    expect(locked.balloon.locked).toBe(true);
  });
});

describe("applySettingsPatch disk-file behavior", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "settings-patch-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("repeated PUTs against a stale contextPath log the notice at most once", async () => {
    // A hand-edited file keeps `contextPath: "/old"` on disk: every PUT
    // re-parses it, and a per-parse INFO would spam the log on each save.
    const dir = mkdtempSync(join(tmpdir(), "settings-log-"));
    const logPath = join(dir, "latest.log");
    const chunks: string[] = [];
    const stream = {
      isTTY: false,
      write: (s: string) => {
        chunks.push(String(s));
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    initLogger({ logFilePath: logPath, stream, color: false });
    try {
      resetContextPathNotice();
      const settingsPath = join(dataDir, "settings.json");
      for (let i = 0; i < 3; i++) {
        writeFileSync(settingsPath, JSON.stringify({ port: 8080, contextPath: "/old", teamLogin: { start: "", end: "" } }));
        applySettingsPatch(loadConfigWithSecret(), { balloon: { contestId: "c9" } }, settingsPath);
      }
      expect(chunks.join("").match(/is no longer supported/g)?.length).toBe(1);
    } finally {
      resetContextPathNotice();
      initLogger({ logFilePath: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A super's headers plus an org-role account in the same data dir. */
async function orgHeaders(cfg: Config, dataDir: string): Promise<Record<string, string>> {
  const managers = new ManagerStore(join(dataDir, "managers.json"));
  if (!managers.get("orgman")) {
    managers.create({ username: "orgman", password: "org-pass", role: "org", orgIds: [] });
  }
  return adminAuthHeaders(cfg, managers, "orgman");
}

/** Minimal DOMjudge client for syncDirectory; overrides break one endpoint. */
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

describe("settings and gateway-audit are super-only", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "settings-super-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("an org admin cannot read or write settings", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir });
    const headers = await orgHeaders(cfg, dataDir);

    expect((await app.request(`${MANAGE_API_PREFIX}/settings`, { headers })).status).toBe(403);
    const put = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { pollIntervalSeconds: 45 } }),
    });
    expect(put.status).toBe(403);
    // The refused write must not have created the file.
    expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
  });
});

describe("POST settings/sync and GET gateway-audit", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "settings-sync-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("sync reports organizations, teams, accounts, contests and teamsWithoutOrg", async () => {
    const cfg = loadConfigWithSecret();
    const app = createApp(cfg, { dataDir, djClient: djStub() });
    const headers = await authHeaders(cfg, dataDir);

    const res = await app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organizations: 1,
      teams: 1,
      accounts: 1,
      contests: 1,
      teamsWithoutOrg: 0,
    });
    // The report came from a real directory sync, not a canned object.
    expect(JSON.parse(readFileSync(join(dataDir, "teams.json"), "utf8"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dataDir, "contests.json"), "utf8"))).toEqual([
      { id: "c1", name: "比赛一" },
    ]);
  });

  test("the manual sync shares the background sync's lock and answers 409, never a stale report", async () => {
    const cfg = loadConfigWithSecret();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let organizationsCalls = 0;
    const client = djStub({
      getOrganizations: async () => {
        organizationsCalls += 1;
        await gate;
        return [{ id: "o1", name: "组织一" }];
      },
    });
    const app = createApp(cfg, { dataDir, djClient: client });
    const headers = await authHeaders(cfg, dataDir);

    // First contest id: the PUT starts the background sync (same lock).
    const put = await app.request(`${MANAGE_API_PREFIX}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ balloon: { contestId: "c1" } }),
    });
    expect(put.status).toBe(200);
    expect(organizationsCalls).toBe(1);

    const blocked = await app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({
      error: "已有同步正在进行，请稍候再试",
      reason: "sync-in-flight",
    });

    // Once the background run finishes the lock frees and the call succeeds.
    release();
    let after: Response | null = null;
    for (let i = 0; i < 50; i++) {
      after = await app.request(`${MANAGE_API_PREFIX}/settings/sync`, { method: "POST", headers });
      if (after.status === 200) break;
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(after!.status).toBe(200);
    const report = (await after!.json()) as { teams: number; contests: number };
    expect(report.teams).toBe(1);
    expect(report.contests).toBe(1);
  });

  test("gateway-audit returns the latest 50 newest first and is super-only", async () => {
    const cfg = loadConfigWithSecret();
    const audit = new GatewayAudit(join(dataDir, "gateway-audit.json"));
    for (let i = 0; i < 55; i++) {
      audit.append({
        manager: "mod",
        method: "GET",
        path: `/p${i}`,
        status: 200,
        at: new Date(2026, 0, 1, 0, 0, i).toISOString(),
        ip: "10.0.0.1",
      });
    }
    const app = createApp(cfg, { dataDir, audit });

    const res = await app.request(`${MANAGE_API_PREFIX}/gateway-audit`, { headers: await authHeaders(cfg, dataDir) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { calls: Array<{ path: string; manager: string }> };
    expect(body.calls).toHaveLength(50);
    expect(body.calls[0]!.path).toBe("/p54");
    expect(body.calls[49]!.path).toBe("/p5");
    expect(JSON.stringify(body)).not.toContain("token");

    expect(
      (await app.request(`${MANAGE_API_PREFIX}/gateway-audit`, { headers: await orgHeaders(cfg, dataDir) })).status,
    ).toBe(403);
  });
});
