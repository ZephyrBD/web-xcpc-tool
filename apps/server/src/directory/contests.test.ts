import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContestDirectory } from "./contests";

describe("ContestDirectory", () => {
  let baseDir: string;
  let filePath: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "directory-contests-"));
    filePath = join(baseDir, "contests.json");
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("replace writes the rows and serves them from memory", () => {
    const contests = new ContestDirectory(filePath);
    const rows = [
      { id: "c1", name: "比赛一" },
      { id: "c2", name: "比赛二" },
    ];

    contests.replace(rows);

    expect(contests.load()).toEqual(rows);
    expect(contests.get("c1")).toEqual({ id: "c1", name: "比赛一" });
    expect(contests.get("nope")).toBeNull();
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(rows);
  });

  test("a read served from the cache ignores an external edit until the next replace", () => {
    const contests = new ContestDirectory(filePath);
    contests.replace([{ id: "c1", name: "比赛一" }]);

    // Someone edits the file behind the directory's back (hand edit/old build).
    writeFileSync(
      filePath,
      JSON.stringify([
        { id: "c1", name: "外部改名" },
        { id: "c9", name: "外部新增" },
      ]),
    );

    // The cached copy still answers; replace is the only refresh path.
    expect(contests.load()).toEqual([{ id: "c1", name: "比赛一" }]);
    expect(contests.get("c1")!.name).toBe("比赛一");
    expect(contests.get("c9")).toBeNull();

    contests.replace([{ id: "c1", name: "再次同步" }]);

    expect(contests.load()).toEqual([{ id: "c1", name: "再次同步" }]);
    expect(contests.get("c1")!.name).toBe("再次同步");
  });

  test("a file of foreign rows loads as empty, not as field-misaligned rows", () => {
    writeFileSync(
      filePath,
      JSON.stringify([
        // A raw DOMjudge row with a numeric id, a row with no name, a string.
        { id: 7, name: "数字 id" },
        { id: "c1" },
        "c1",
        null,
      ]),
    );

    expect(new ContestDirectory(filePath).load()).toEqual([]);
  });

  test("a valid row next to a foreign one keeps only the valid row", () => {
    writeFileSync(
      filePath,
      JSON.stringify([
        { id: "c1", name: "比赛一" },
        { id: 2, name: 3 },
      ]),
    );

    expect(new ContestDirectory(filePath).load()).toEqual([{ id: "c1", name: "比赛一" }]);
  });

  test("a wrong-shape top-level value loads as empty", () => {
    writeFileSync(filePath, JSON.stringify({ id: "c1", name: "比赛一" }));

    expect(new ContestDirectory(filePath).load()).toEqual([]);
  });
});