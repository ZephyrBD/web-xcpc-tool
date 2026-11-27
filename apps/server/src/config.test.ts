import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTEXT_PATH,
  ensureJwtSecret,
  loadConfig,
  normalizeContextPathFile,
  parseConfig,
  resetContextPathNotice,
  writeDefaultConfig,
} from "./config";
import { initLogger } from "./log/logger";

describe("loadConfig", () => {
  test("returns defaults when file does not exist", () => {
    const path = join(tmpdir(), "nonexistent-config-" + Date.now() + ".json");
    const cfg = loadConfig(path);
    expect(cfg.port).toBe(8080);
    expect(cfg.contextPath).toBe(CONTEXT_PATH);
    expect(cfg.teamLogin).toEqual({ start: "", end: "" });
  });

  test("forces a stale contextPath back to the fixed /wxt", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ contextPath: "/cxtool" }));
    expect(loadConfig(path).contextPath).toBe(CONTEXT_PATH);
  });

  test("normalizeContextPathFile rewrites a stale value on disk and keeps other fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ port: 9999, contextPath: "/old" }));
    expect(normalizeContextPathFile(path)).toBe(true);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    expect(saved.contextPath).toBe(CONTEXT_PATH);
    expect(saved.port).toBe(9999);
    // Second run is a no-op, so startup logging stays one line per real change.
    expect(normalizeContextPathFile(path)).toBe(false);
  });

  test("normalizeContextPathFile leaves a missing or unparseable file alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    expect(normalizeContextPathFile(join(dir, "absent.json"))).toBe(false);
    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{not json");
    expect(normalizeContextPathFile(broken)).toBe(false);
    expect(readFileSync(broken, "utf8")).toBe("{not json");
  });

  test("normalizeContextPathFile writes atomically through a tmp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ contextPath: "/old" }));
    expect(normalizeContextPathFile(path)).toBe(true);
    // rename() replaces the target, so no .tmp may survive a successful write.
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain(CONTEXT_PATH);
  });

  test("the stale contextPath notice is emitted once, not on every re-parse", () => {
    const chunks: string[] = [];
    const stream = {
      isTTY: false,
      write: (s: string) => {
        chunks.push(String(s));
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    // settings PUTs re-parse the file on every save; a stale value on disk
    // must not produce one INFO line per request.
    initLogger({ logFilePath: false, stream, color: false });
    try {
      resetContextPathNotice();
      parseConfig({ contextPath: "/wxt" });
      parseConfig({ contextPath: "/wxt" });
      parseConfig({ contextPath: "/wxt" });
      expect(chunks.join("").match(/contextPath/g)?.length ?? 0).toBe(0);

      parseConfig({ contextPath: "/stale" });
      parseConfig({ contextPath: "/stale" });
      parseConfig({ contextPath: "/stale" });
      expect(chunks.join("").match(/contextPath/g)?.length).toBe(1);
      expect(chunks.join("")).toContain("is no longer supported");
    } finally {
      resetContextPathNotice();
      initLogger({});
    }
  });

  test("a non-string contextPath is a schema error, not silently coerced", () => {
    // Behaviour is unchanged from before: a wrong type fails loudly at load.
    expect(() => parseConfig({ contextPath: 42 })).toThrow();
  });

  test("loads values from an existing JSON file", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ port: 9999 }));
    expect(loadConfig(path).port).toBe(9999);
  });

  test("parses provided domjudge.timeoutSeconds", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ domjudge: { timeoutSeconds: 65 } }));
    expect(loadConfig(path).domjudge.timeoutSeconds).toBe(65);
  });

  test("throws zod error on invalid field types", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ port: "x" }));
    expect(() => loadConfig(path)).toThrow();
  });
});

describe("writeDefaultConfig", () => {
  test("writes a JSON file containing all defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeDefaultConfig(path);
    const cfg = loadConfig(path);
    expect(cfg.port).toBe(8080);
    expect(cfg.contextPath).toBe(CONTEXT_PATH);
    expect(cfg.domjudge).toEqual({ baseUrl: "", adminUser: "", adminPassword: "", timeoutSeconds: 10 });
    expect(cfg.jwt.ttlSeconds).toBeGreaterThan(0);
    expect(cfg.teamLogin).toEqual({ start: "", end: "" });
    // There is no admin account in settings.json any more: accounts live in
    // managers.json (see ManagerStore.bootstrapDefault).
    expect(Object.hasOwn(cfg, "admin")).toBe(false);
    expect(cfg.print).toEqual({ token: "", forwardUrl: "" });
  });

  test("parseConfig({}) carries no admin block and defaults print.forwardUrl to empty", () => {
    const cfg = parseConfig({});
    expect(Object.hasOwn(cfg, "admin")).toBe(false);
    expect(cfg.print.forwardUrl).toBe("");
    expect(cfg.print.token).toBe("");
  });

  test("a legacy settings.json admin block is dropped instead of failing to parse", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ admin: { username: "chief", passwordHash: "$2b$10$x" } }));
    const cfg = loadConfig(path);
    expect(Object.hasOwn(cfg, "admin")).toBe(false);
  });
});

describe("teamLogin config", () => {
  test("both bounds empty = no restriction", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({}));
    expect(loadConfig(path).teamLogin).toEqual({ start: "", end: "" });
  });

  test("accepts ISO datetime bounds", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({ teamLogin: { start: "2026-01-01T08:00:00Z", end: "2026-01-01T12:00:00Z" } }),
    );
    expect(loadConfig(path).teamLogin.start).toBe("2026-01-01T08:00:00Z");
  });

  test("start after end is rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({ teamLogin: { start: "2026-01-02T08:00:00Z", end: "2026-01-01T12:00:00Z" } }),
    );
    expect(() => loadConfig(path)).toThrow();
  });

  test("non-ISO bound is rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ teamLogin: { start: "not-a-date" } }));
    expect(() => loadConfig(path)).toThrow();
  });
});

describe("ensureJwtSecret", () => {
  test("writes a non-empty secret into an empty-secret config file", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "settings.json");
    writeDefaultConfig(path);
    const cfg = loadConfig(path);
    expect(cfg.jwt.secret).toBe("");

    const secret = ensureJwtSecret(cfg, path);
    expect(secret.length).toBeGreaterThan(0);
    expect(existsSync(path)).toBe(true);
    const onDisk = loadConfig(path);
    expect(onDisk.jwt.secret).toBe(secret);
  });

  test("merges into the existing file, preserving other fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ port: 9999, jwt: { secret: "", ttlSeconds: 60 } }));
    const secret = ensureJwtSecret(loadConfig(path), path);
    const raw = JSON.parse(readFileSync(path, "utf8"));
    expect(raw.port).toBe(9999);
    expect(raw.jwt.secret).toBe(secret);
    expect(raw.jwt.ttlSeconds).toBe(60);
  });

  test("returns the existing secret unchanged when already set", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-test-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ jwt: { secret: "abc", ttlSeconds: 60 } }));
    expect(ensureJwtSecret(loadConfig(path), path)).toBe("abc");
    expect(JSON.parse(readFileSync(path, "utf8")).jwt.secret).toBe("abc");
  });
});
