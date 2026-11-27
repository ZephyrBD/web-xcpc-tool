import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TeamCodeStore } from "./codes";

describe("TeamCodeStore", () => {
  let baseDir: string;
  let filePath: string;
  let codes: TeamCodeStore;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "team-codes-"));
    filePath = join(baseDir, "team-codes.json");
    codes = new TeamCodeStore(filePath);
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("get answers null until a code is assigned", () => {
    expect(codes.get("t1")).toBeNull();
    expect(codes.all()).toEqual({});
  });

  test("set generates a 12-char code without ambiguous characters", () => {
    const code = codes.set("t1");
    expect(code).toHaveLength(12);
    expect(code).not.toMatch(/[0O1lI]/);
    expect(codes.get("t1")).toBe(code);
  });

  test("an explicitly provided code is stored as-is and replaces the previous one", () => {
    const first = codes.set("t1", "myteamcode12");
    expect(first).toBe("myteamcode12");
    expect(codes.get("t1")).toBe("myteamcode12");
    const second = codes.set("t1", "anothercode1");
    expect(second).toBe("anothercode1");
    expect(codes.get("t1")).toBe("anothercode1");
    expect(codes.findByCode("myteamcode12")).toBeNull();
  });

  test("re-setting a team without a code mints a different code", () => {
    const first = codes.set("t1");
    const second = codes.set("t1");
    expect(second).not.toBe(first);
    expect(codes.findByCode(first)).toBeNull();
  });

  test("a code generated twice for different teams is unique", () => {
    const generated = new Set<string>();
    for (let i = 0; i < 500; i++) generated.add(codes.set(`t${i}`));
    expect(generated.size).toBe(500);
  });

  test("codes are looked up case-insensitively", () => {
    codes.set("t1", "ABCDEF234567");
    expect(codes.findByCode("abcdef234567")).toEqual({ teamId: "t1", code: "ABCDEF234567" });
  });

  test("findByCode trims the query, and an unknown or blank code misses", () => {
    codes.set("t1", "abcdef234567");
    expect(codes.findByCode("  abcdef234567  ")!.teamId).toBe("t1");
    expect(codes.findByCode("no-such-code")).toBeNull();
    expect(codes.findByCode("")).toBeNull();
    expect(codes.findByCode("   ")).toBeNull();
  });

  test("findByCode trims a stored code, so a padded value stays findable", () => {
    // `get` returns the stored string exactly as written; only lookup normalises.
    codes.set("t1", " abc ");
    expect(codes.get("t1")).toBe(" abc ");
    expect(codes.findByCode("abc")).toEqual({ teamId: "t1", code: " abc " });
    expect(codes.findByCode("ABC")).toEqual({ teamId: "t1", code: " abc " });
  });

  test("clear empties the store and writes an empty object", () => {
    codes.set("t1");
    codes.set("t2");
    codes.clear();
    expect(codes.all()).toEqual({});
    expect(codes.get("t1")).toBeNull();
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({});
  });

  test("codes persist keyed by team id and survive a reopen", () => {
    codes.set("t1", "abcdef234567");
    codes.set("t2", "ghjkmn234567");
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({
      t1: "abcdef234567",
      t2: "ghjkmn234567",
    });
    const reopened = new TeamCodeStore(filePath);
    expect(reopened.findByCode("ABCDEF234567")).toEqual({ teamId: "t1", code: "abcdef234567" });
  });

  test("reads come from memory until the next write", () => {
    codes.set("t1", "abcdef234567");
    // The team page looks a code up once per row; the whole map stays in memory.
    writeFileSync(filePath, JSON.stringify({ t1: "changed23456" }));
    expect(codes.get("t1")).toBe("abcdef234567");
    expect(codes.all()).toEqual({ t1: "abcdef234567" });

    // A write re-reads the file (read-modify-write), so that is when an
    // external edit joins the snapshot.
    codes.set("t2", "newcode23456");
    expect(codes.get("t1")).toBe("changed23456");
    expect(codes.all()).toEqual({ t1: "changed23456", t2: "newcode23456" });
  });

  test("clear resets the in-memory copy too", () => {
    codes.set("t1");
    codes.clear();
    expect(codes.get("t1")).toBeNull();
    expect(codes.all()).toEqual({});
  });
});