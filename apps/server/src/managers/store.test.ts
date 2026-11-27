import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareSync } from "bcryptjs";
import {
  generateToken,
  hashToken,
  isValidManagerName,
  ManagerStore,
} from "./store";

let dataDir: string;
let filePath: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "managers-test-"));
  filePath = join(dataDir, "managers.json");
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("generateToken / hashToken", () => {
  test("generateToken returns 32 unambiguous chars and never repeats", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const token = generateToken();
      expect(token).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{32}$/);
      expect(seen.has(token)).toBe(false);
      seen.add(token);
    }
  });

  test("hashToken is the stable sha256 hex of the plaintext", () => {
    const digest = hashToken("hello");
    expect(digest).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    expect(hashToken("hello")).toBe(digest);
    expect(hashToken("hello ")).not.toBe(digest);
    expect(digest).toHaveLength(64);
  });
});

describe("isValidManagerName", () => {
  test("accepts lowercase names with digits, dashes and underscores", () => {
    for (const name of ["ad", "admin", "org-1", "a_b", "z9", "a".repeat(32)]) {
      expect(isValidManagerName(name)).toBe(true);
    }
  });

  test("rejects short, uppercase, leading-punctuation and overlong names", () => {
    for (const name of ["a", "", "Admin", "a/b", "-ab", "_ab", "a b", "a".repeat(33)]) {
      expect(isValidManagerName(name)).toBe(false);
    }
  });

  test("rejects the reserved route names", () => {
    for (const name of ["public", "manage", "print", "health"]) {
      expect(isValidManagerName(name)).toBe(false);
    }
  });
});

describe("bootstrapDefault", () => {
  test("creates admin/admin as a super admin who must change the password", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    const m = s.get("admin")!;
    expect(m).toBeTruthy();
    expect(m.username).toBe("admin");
    expect(m.role).toBe("super");
    expect(m.orgIds).toEqual([]);
    expect(m.mustChangePassword).toBe(true);
    expect(m.enabled).toBe(true);
    expect(compareSync("admin", m.passwordHash)).toBe(true);
    expect(m.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.createdAt).toBe(new Date(m.createdAt).toISOString());
    expect(s.hasSuper()).toBe(true);
  });

  test("is idempotent and keeps the generated token hash", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    const token = s.get("admin")!.tokenSha256;
    s.bootstrapDefault();
    expect(s.list()).toHaveLength(1);
    expect(s.get("admin")!.tokenSha256).toBe(token);
  });

  test("stores only the token hash, never a plaintext token field", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    const raw = readFileSync(filePath, "utf8");
    expect(raw).not.toContain("\"token\":");
    expect(raw).toContain("\"tokenSha256\":");
    expect(raw).toContain(s.get("admin")!.tokenSha256);
  });

  test("does nothing when a manager already exists", () => {
    const s = new ManagerStore(filePath);
    expect(s.create({ username: "mod", password: "abcdef", role: "org", orgIds: ["o1"] }).ok).toBe(true);
    s.bootstrapDefault();
    expect(s.get("admin")).toBeNull();
    expect(s.list()).toHaveLength(1);
  });
});

describe("create", () => {
  test("returns the manager plus the one-time plaintext token", () => {
    const s = new ManagerStore(filePath);
    const result = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: ["o1", "o2"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.token).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{32}$/);
    expect(result.manager.username).toBe("mod");
    expect(result.manager.role).toBe("org");
    expect(result.manager.orgIds).toEqual(["o1", "o2"]);
    expect(result.manager.enabled).toBe(true);
    expect(result.manager.mustChangePassword).toBe(false);
    expect(result.manager.tokenSha256).toBe(hashToken(result.token));
    expect(compareSync("abcdef", result.manager.passwordHash)).toBe(true);
    // The plaintext token exists only in the return value.
    expect(readFileSync(filePath, "utf8")).not.toContain(result.token);
  });

  test("dedupes orgIds while preserving order", () => {
    const s = new ManagerStore(filePath);
    const result = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: ["b", "a", "b", "c", "a"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manager.orgIds).toEqual(["b", "a", "c"]);
    expect(s.get("mod")!.orgIds).toEqual(["b", "a", "c"]);
  });

  test("rejects duplicate names and reserved route names", () => {
    const s = new ManagerStore(filePath);
    s.create({ username: "admin", password: "abcdef", role: "super", orgIds: [] });
    expect(s.create({ username: "public", password: "abcdef", role: "org", orgIds: [] }))
      .toEqual({ ok: false, reason: "bad-name" });
    expect(s.create({ username: "a/b", password: "abcdef", role: "org", orgIds: [] }))
      .toEqual({ ok: false, reason: "bad-name" });
    // exists wins over bad-name: the duplicate is reported as such.
    expect(s.create({ username: "admin", password: "abcdef", role: "org", orgIds: [] }))
      .toEqual({ ok: false, reason: "exists" });
    expect(s.create({ username: "mod", password: "ab", role: "org", orgIds: [] }))
      .toEqual({ ok: false, reason: "weak-password" });
  });
});

describe("get / list", () => {
  test("get is case-sensitive on the exact username", () => {
    const s = new ManagerStore(filePath);
    s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    expect(s.get("mod")).toBeTruthy();
    expect(s.get("MOD")).toBeNull();
    expect(s.get("nobody")).toBeNull();
  });

  test("list keeps a stable order across reloads", () => {
    const s = new ManagerStore(filePath);
    s.create({ username: "zeta", password: "abcdef", role: "org", orgIds: [] });
    s.create({ username: "alpha", password: "abcdef", role: "org", orgIds: [] });
    s.create({ username: "mid", password: "abcdef", role: "org", orgIds: [] });
    const before = s.list().map((m) => m.username);
    expect(new ManagerStore(filePath).list().map((m) => m.username)).toEqual(before);
  });

  test("list returns an empty array for a missing file", () => {
    const s = new ManagerStore(filePath);
    expect(s.list()).toEqual([]);
    expect(s.hasSuper()).toBe(false);
  });
});

describe("update / remove", () => {
  test("patches orgIds, enabled and password", () => {
    const s = new ManagerStore(filePath);
    const created = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: ["o1"] });
    expect(created.ok).toBe(true);
    const updated = s.update("mod", { orgIds: ["o2", "o2"], enabled: false, password: "newpass" });
    expect(updated).toBeTruthy();
    expect(updated!.orgIds).toEqual(["o2"]);
    expect(updated!.enabled).toBe(false);
    expect(compareSync("newpass", updated!.passwordHash)).toBe(true);
    // Untouched fields survive.
    expect(updated!.username).toBe("mod");
    expect(updated!.tokenSha256).not.toBe("");
    // Persisted, not just returned.
    const reread = new ManagerStore(filePath).get("mod")!;
    expect(reread.enabled).toBe(false);
    expect(reread.orgIds).toEqual(["o2"]);
    expect(compareSync("newpass", reread.passwordHash)).toBe(true);
  });

  test("patches mustChangePassword only when the caller asks for it", () => {
    const s = new ManagerStore(filePath);
    const created = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    if (!created.ok) throw new Error("create failed");
    expect(created.manager.mustChangePassword).toBe(false);
    expect(s.update("mod", { password: "newpass" })!.mustChangePassword).toBe(false);
    expect(s.update("mod", { mustChangePassword: true })!.mustChangePassword).toBe(true);
    // Persisted, not just returned.
    expect(new ManagerStore(filePath).get("mod")!.mustChangePassword).toBe(true);
    expect(s.update("mod", { orgIds: ["o1"] })!.mustChangePassword).toBe(true);
    expect(s.update("mod", { mustChangePassword: false })!.mustChangePassword).toBe(false);
  });

  test("ignores a too-short password instead of storing it", () => {
    const s = new ManagerStore(filePath);
    const created = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    if (!created.ok) throw new Error("create failed");
    const updated = s.update("mod", { password: "ab" });
    expect(updated!.passwordHash).toBe(created.manager.passwordHash);
    expect(compareSync("abcdef", s.get("mod")!.passwordHash)).toBe(true);
  });

  test("refuses to disable the last enabled super admin (anti-lockout)", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    s.create({ username: "chief", password: "abcdef", role: "super", orgIds: [] });

    // Two enabled supers: disabling one is allowed.
    expect(s.update("chief", { enabled: false })!.enabled).toBe(false);
    // The one enabled super left cannot be disabled at all: that would leave
    // zero accounts able to log in, recoverable only by hand-editing the file.
    expect(s.update("admin", { enabled: false })).toBeNull();
    expect(s.get("admin")!.enabled).toBe(true);
    // A broader patch is refused whole, not applied without the disable.
    expect(s.update("admin", { enabled: false, password: "newpass1" })).toBeNull();
    expect(compareSync("admin", s.get("admin")!.passwordHash)).toBe(true);
    // A disabled super can be re-enabled; with two enabled, disabling is legal.
    expect(s.update("chief", { enabled: true })!.enabled).toBe(true);
    expect(s.update("chief", { enabled: false })!.enabled).toBe(false);
  });

  test("returns null for an unknown manager", () => {
    const s = new ManagerStore(filePath);
    expect(s.update("nobody", { enabled: false })).toBeNull();
    expect(s.remove("nobody")).toBe(false);
  });

  test("remove refuses to delete the last super admin", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    expect(s.remove("admin")).toBe(false);
    expect(s.get("admin")).toBeTruthy();
    expect(s.remove("mod")).toBe(true);
    expect(s.get("mod")).toBeNull();
    expect(s.hasSuper()).toBe(true);
  });

  test("remove allows deleting a super admin when another one exists", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    s.create({ username: "chief", password: "abcdef", role: "super", orgIds: [] });
    expect(s.remove("admin")).toBe(true);
    expect(s.hasSuper()).toBe(true);
    expect(s.remove("chief")).toBe(false);
    expect(s.list()).toHaveLength(1);
  });
});

describe("tokens", () => {
  test("findByToken returns the enabled manager and null for a disabled one", () => {
    const s = new ManagerStore(filePath);
    const created = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    if (!created.ok) throw new Error("create failed");
    expect(s.findByToken(created.token)?.username).toBe("mod");
    expect(s.findByToken("nope")).toBeNull();
    expect(s.findByToken("")).toBeNull();
    s.update("mod", { enabled: false });
    expect(s.findByToken(created.token)).toBeNull();
  });

  test("findByToken matches a reset token but never the stored digest", () => {
    const s = new ManagerStore(filePath);
    s.bootstrapDefault();
    // The plaintext is not recoverable; a reset token stands in for the bootstrap one.
    const reset = s.resetToken("admin")!;
    expect(s.findByToken(reset.token)?.username).toBe("admin");
    expect(s.findByToken(reset.tokenSha256)).toBeNull();
  });

  test("resetToken invalidates the previous token immediately", () => {
    const s = new ManagerStore(filePath);
    const created = s.create({ username: "mod", password: "abcdef", role: "org", orgIds: [] });
    if (!created.ok) throw new Error("create failed");
    const reset = s.resetToken("mod")!;
    expect(reset.token).not.toBe(created.token);
    expect(reset.tokenSha256).toBe(hashToken(reset.token));
    expect(s.findByToken(created.token)).toBeNull();
    expect(s.findByToken(reset.token)?.username).toBe("mod");
    expect(s.get("mod")!.tokenSha256).toBe(reset.tokenSha256);
    expect(readFileSync(filePath, "utf8")).not.toContain(reset.token);
  });

  test("resetToken returns null for an unknown manager", () => {
    const s = new ManagerStore(filePath);
    expect(s.resetToken("nobody")).toBeNull();
  });
});
