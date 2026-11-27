import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TeamDirectory, type TeamRecord } from "./teams";

describe("TeamDirectory", () => {
  let baseDir: string;
  let filePath: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "team-directory-"));
    filePath = join(baseDir, "teams.json");
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  const record = (id: string, name: string, orgId: string | null): TeamRecord => ({
    id,
    icpcId: null,
    name,
    displayName: null,
    orgId,
    groupIds: [],
    seat: null,
    contestIds: [],
    members: [],
  });

  test("a legacy DjTeam[] file at teams.json loads as an empty directory", () => {
    // Before Task 12 this path held the raw DOMjudge payload: `id`/`name` are
    // present, but `groupIds`/`contestIds` are not. Trusting it would produce
    // plausible-looking, org-less half-rows, so the shape gate turns it empty.
    writeFileSync(
      filePath,
      JSON.stringify([
        { id: "t1", icpc_id: "icpc1", name: "Team One", organization_id: "o1", group_ids: ["1"] },
        { id: "t2", name: "Team Two" },
      ]),
    );
    const dir = new TeamDirectory(filePath);
    expect(dir.load()).toEqual([]);
    expect(dir.get("t1")).toBeNull();
  });

  test("valid TeamRecord rows survive the shape gate", () => {
    writeFileSync(filePath, JSON.stringify([record("t1", "Team One", "o1")]));
    expect(new TeamDirectory(filePath).load()).toHaveLength(1);
  });

  test("reads are served from memory until the next replace", () => {
    const dir = new TeamDirectory(filePath);
    dir.replace([record("t1", "Team One", "o1")]);

    // An external edit (another process, a manual repair) is invisible: the
    // page keeps rendering one consistent snapshot instead of re-parsing the
    // file on every row.
    writeFileSync(filePath, JSON.stringify([record("t9", "Changed", "o2")]));
    expect(dir.load().map((t) => t.id)).toEqual(["t1"]);
    expect(dir.get("t9")).toBeNull();
    expect(dir.orgOf("t1")).toBe("o1");

    dir.replace([record("t2", "Team Two", null)]);
    expect(dir.load().map((t) => t.id)).toEqual(["t2"]);
    expect(dir.orgOf("t1")).toBeNull();
  });
});