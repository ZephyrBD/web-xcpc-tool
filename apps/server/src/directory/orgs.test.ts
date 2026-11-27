import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GroupDirectory, OrgDirectory } from "./orgs";

describe("named directories", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "named-directories-"));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("OrgDirectory.nameOf reads from memory until replace", () => {
    const filePath = join(baseDir, "organizations.json");
    const orgs = new OrgDirectory(filePath);
    orgs.replace([{ id: "o1", name: "组织一" }]);

    writeFileSync(filePath, JSON.stringify([{ id: "o1", name: "改名" }]));
    expect(orgs.nameOf("o1")).toBe("组织一");
    expect(orgs.nameOf("o2")).toBeNull();

    orgs.replace([{ id: "o1", name: "改名" }]);
    expect(orgs.nameOf("o1")).toBe("改名");
  });

  test("GroupDirectory nameOf/namesOf read from memory until replace", () => {
    const filePath = join(baseDir, "contest-groups.json");
    const groups = new GroupDirectory(filePath);
    groups.replace([
      { id: "1", name: "正式组" },
      { id: "2", name: "测试组" },
    ]);

    expect(groups.nameOf("1")).toBe("正式组");
    expect(groups.namesOf(["2", "unknown", "1"])).toEqual(["测试组", "正式组"]);

    writeFileSync(filePath, JSON.stringify([{ id: "1", name: "改名" }]));
    expect(groups.namesOf(["1", "2"])).toEqual(["正式组", "测试组"]);

    groups.replace([{ id: "1", name: "改名" }]);
    expect(groups.namesOf(["1", "2"])).toEqual(["改名"]);
  });
});