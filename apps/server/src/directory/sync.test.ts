import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DjGroup, DjOrg, DjTeam, DjUser } from "../domjudge/client";
import { SecretBox } from "../store/secretbox";
import { initLogger } from "../log/logger";
import { AccountDirectory } from "./accounts";
import { ContestDirectory } from "./contests";
import { GroupDirectory, OrgDirectory } from "./orgs";
import { dirRawTeams, TeamDirectory } from "./teams";
import { syncDirectory, type SyncDirectories, type SyncSource, type SyncReport } from "./sync";

/** Valid 64-hex SecretBox key for the account directory. */
const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const ORGS: DjOrg[] = [
  { id: "o1", name: "组织一", shortname: "O1" },
  { id: "o2", name: "组织二" },
];

const TEAM1: DjTeam = {
  id: "t1",
  icpc_id: "ICPC-1",
  name: "Team One",
  display_name: "第一队",
  organization_id: "o1",
  group_ids: ["1", "99"],
  location: { description: "A-101" },
};
const TEAM2: DjTeam = {
  id: "t2",
  icpc_id: "ICPC-2",
  name: "Team Two",
  // Points at an organisation the mirror does not contain.
  organization_id: "o9",
};
const TEAM3: DjTeam = {
  id: "t3",
  name: "Team Three",
  group_ids: [],
  members: ["Alice", "Bob"],
};
const TEAMS: DjTeam[] = [TEAM1, TEAM2, TEAM3];

const CONTESTS = [
  { id: "c1", name: "比赛一" },
  { id: "c2", name: "比赛二" },
];
const C1_TEAMS: DjTeam[] = [TEAM1, TEAM2, TEAM3];
const C2_TEAMS: DjTeam[] = [TEAM1];

const GROUPS: DjGroup[] = [{ id: "1", name: "正式组" }];

const USERS: DjUser[] = [
  { id: "u1", username: "team1", team_id: "t1", roles: ["team"], enabled: true },
  { id: "u2", username: "team1backup", team_id: "t1", roles: ["team"], enabled: true },
  { id: "u3", username: "jury1", team_id: "t1", roles: ["jury"], enabled: true },
];

/** The full fixture source; overrides let a test break one endpoint only. */
function makeSource(overrides: Partial<SyncSource> = {}): SyncSource {
  return {
    getOrganizations: async () => ORGS,
    getAllTeams: async () => TEAMS,
    getContests: async () => CONTESTS,
    getTeams: async (cid: string) => (cid === "c1" ? C1_TEAMS : cid === "c2" ? C2_TEAMS : []),
    getGroups: async () => GROUPS,
    getUsers: async () => USERS,
    ...overrides,
  };
}

function makeDirs(baseDir: string): SyncDirectories {
  return {
    teams: new TeamDirectory(join(baseDir, "teams.json")),
    accounts: new AccountDirectory(join(baseDir, "directory-accounts.json"), new SecretBox(KEY)),
    orgs: new OrgDirectory(join(baseDir, "organizations.json")),
    groups: new GroupDirectory(join(baseDir, "contest-groups.json")),
    contests: new ContestDirectory(join(baseDir, "contests.json")),
  };
}

describe("syncDirectory", () => {
  let baseDir: string;
  let dirs: SyncDirectories;
  let source: SyncSource;
  let report: SyncReport;

  beforeEach(async () => {
    baseDir = mkdtempSync(join(tmpdir(), "directory-sync-"));
    dirs = makeDirs(baseDir);
    source = makeSource();
    report = await syncDirectory(source, dirs, "c1");
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("syncs org, group, seat and every contest a team belongs to", async () => {
    // t2 指向不存在的 o9、t3 无组织 → 两者都算 without-org
    expect(report).toMatchObject({ organizations: 2, teams: 3, accounts: 3, contests: 2, teamsWithoutOrg: 2 });
    const t1 = dirs.teams.get("t1")!;
    expect(t1).toMatchObject({ orgId: "o1", groupIds: ["1", "99"], seat: "A-101", contestIds: ["c1", "c2"] });
    expect(t1.name).toBe("Team One");
  });

  test("a team whose organization is missing keeps the raw id and counts as without-org", () => {
    expect(dirs.teams.get("t2")!.orgId).toBe("o9");
    expect(dirs.orgs.nameOf("o9")).toBeNull();
    expect(dirs.teams.get("t2")!.seat).toBeNull();
  });

  test("accounts are grouped per team and the first team-role account wins", () => {
    expect(dirs.accounts.byTeam("t1")).toHaveLength(3);
    expect(dirs.accounts.firstTeamRole("t1")!.username).toBe("team1");
    expect(dirs.accounts.byTeam("t2")).toHaveLength(0);
  });

  test("a team listed by two contests is not duplicated", () => {
    expect(dirs.teams.load()).toHaveLength(3);
  });

  test("a group id absent from the connected contest's groups keeps its raw id and shows no name", async () => {
    const t1 = dirs.teams.get("t1")!;
    expect(t1.groupIds).toEqual(["1", "99"]);
    expect(dirs.groups.nameOf("1")).toBe("正式组");
    expect(dirs.groups.nameOf("99")).toBeNull();
  });

  test("the record carries the remaining DOMjudge fields, mapped and trimmed", () => {
    expect(dirs.teams.get("t1")).toEqual({
      id: "t1",
      icpcId: "ICPC-1",
      name: "Team One",
      displayName: "第一队",
      orgId: "o1",
      groupIds: ["1", "99"],
      seat: "A-101",
      contestIds: ["c1", "c2"],
      members: [],
    });
    // No icpc id and no organisation -> null, never "".
    expect(dirs.teams.get("t3")).toMatchObject({ icpcId: null, orgId: null, members: ["Alice", "Bob"] });
  });

  test("orgOf follows the team, and an unknown team answers null", () => {
    expect(dirs.teams.orgOf("t1")).toBe("o1");
    expect(dirs.teams.orgOf("nope")).toBeNull();
  });

  test("every contest is mirrored by id → name", () => {
    expect(dirs.contests.load()).toEqual(CONTESTS);
    expect(dirs.contests.get("c1")!.name).toBe("比赛一");
    expect(dirs.contests.get("c9")).toBeNull();
    expect(JSON.parse(readFileSync(join(baseDir, "contests.json"), "utf8"))).toEqual(CONTESTS);
  });

  test("accounts persist as rows with the DOMjudge identity and no plaintext password", () => {
    const row = dirs.accounts.byTeam("t1")[0];
    expect(row).toMatchObject({ username: "team1", userId: "u1", roles: ["team"], enabled: true, passwordEnc: null });
    expect(JSON.parse(readFileSync(join(baseDir, "directory-accounts.json"), "utf8"))).toBeObject();
  });
});

describe("AccountDirectory passwords", () => {
  let baseDir: string;
  let dirs: SyncDirectories;
  let source: SyncSource;

  beforeEach(async () => {
    baseDir = mkdtempSync(join(tmpdir(), "directory-accounts-"));
    dirs = makeDirs(baseDir);
    source = makeSource();
    await syncDirectory(source, dirs, "c1");
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("setPassword encrypts into passwordEnc and passwordOf decrypts it", () => {
    dirs.accounts.setPassword("t1", "team1", "plain-pw");
    expect(dirs.accounts.passwordOf("t1", "team1")).toBe("plain-pw");
    const raw = readFileSync(join(baseDir, "directory-accounts.json"), "utf8");
    expect(raw).not.toContain("plain-pw");
    expect(raw).toContain("v1:");
  });

  test("a re-sync keeps the passwords this tool set (upstream holds no password)", async () => {
    dirs.accounts.setPassword("t1", "team1", "plain-pw");
    await syncDirectory(makeSource(), dirs, "c1");
    expect(dirs.accounts.passwordOf("t1", "team1")).toBe("plain-pw");
  });

  test("passwordOf is null for an unknown account", () => {
    expect(dirs.accounts.passwordOf("t1", "nope")).toBeNull();
  });
});

describe("syncDirectory degradation", () => {
  let baseDir: string;
  let dirs: SyncDirectories;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "directory-degrade-"));
    dirs = makeDirs(baseDir);
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test("a failing contests fetch degrades the contest list instead of failing the sync", async () => {
    const report = await syncDirectory(
      makeSource({ getContests: async () => { throw new Error("contests down"); } }),
      dirs,
      "c1",
    );
    expect(report).toMatchObject({ teams: 3, contests: 0 });
    expect(dirs.teams.get("t1")!.contestIds).toEqual([]);
  });

  test("a failing contests fetch keeps the last synced contest names", async () => {
    // A previous sync already mirrored the contest table.
    await syncDirectory(makeSource(), dirs, "c1");
    expect(dirs.contests.get("c1")!.name).toBe("比赛一");

    // One upstream wobble must not turn every name into a bare id.
    const report = await syncDirectory(
      makeSource({ getContests: async () => { throw new Error("contests down"); } }),
      dirs,
      "c1",
    );

    expect(report.contests).toBe(0);
    expect(dirs.contests.load()).toEqual(CONTESTS);
    expect(JSON.parse(readFileSync(join(baseDir, "contests.json"), "utf8"))).toEqual(CONTESTS);
  });

  test("a failing groups fetch empties the group names but keeps the raw ids", async () => {
    const report = await syncDirectory(
      makeSource({ getGroups: async () => { throw new Error("groups down"); } }),
      dirs,
      "c1",
    );
    expect(report.teams).toBe(3);
    expect(dirs.groups.load()).toEqual([]);
    expect(dirs.groups.nameOf("1")).toBeNull();
    expect(dirs.teams.get("t1")!.groupIds).toEqual(["1", "99"]);
  });

  test("a failing users fetch skips the account table entirely", async () => {
    const report = await syncDirectory(
      makeSource({ getUsers: async () => { throw new Error("users down"); } }),
      dirs,
      "c1",
    );
    expect(report).toMatchObject({ teams: 3, accounts: 0 });
    expect(dirs.accounts.byTeam("t1")).toHaveLength(0);
    // No replace() ran at all: the store file was never written.
    expect(existsSync(join(baseDir, "directory-accounts.json"))).toBe(false);
  });

  test("a failing users fetch keeps the stored passwords and account rows", async () => {
    // First sync fills the table from upstream (getUsers works).
    expect((await syncDirectory(makeSource(), dirs, "c1")).accounts).toBe(3);
    // ...and this tool stores the password it set upstream, which DOMjudge
    // itself will never return.
    dirs.accounts.setPassword("t1", "team1", "secret123");

    const report = await syncDirectory(
      makeSource({ getUsers: async () => { throw new Error("users down"); } }),
      dirs,
      "c1",
    );

    expect(report.accounts).toBe(0);
    // The locally owned password survives the upstream failure...
    expect(dirs.accounts.passwordOf("t1", "team1")).toBe("secret123");
    // ...and the rows from the previous sync are still there, not wiped.
    expect(dirs.accounts.byTeam("t1").map((a) => a.username)).toEqual(["team1", "team1backup", "jury1"]);
  });

  test("a working users fetch still replaces the table and keeps a surviving account's password", async () => {
    await syncDirectory(makeSource(), dirs, "c1");
    dirs.accounts.setPassword("t1", "team1", "secret123");

    // jury1 vanished upstream: it must disappear from the table.
    const report = await syncDirectory(makeSource({ getUsers: async () => USERS.slice(0, 2) }), dirs, "c1");

    expect(report.accounts).toBe(2);
    expect(dirs.accounts.byTeam("t1").map((a) => a.username)).toEqual(["team1", "team1backup"]);
    expect(dirs.accounts.passwordOf("t1", "team1")).toBe("secret123");
  });

  test("a failing per-contest team fetch skips only that contest", async () => {
    const report = await syncDirectory(
      makeSource({
        getTeams: async (cid: string) => {
          if (cid === "c2") throw new Error("c2 down");
          return C1_TEAMS;
        },
      }),
      dirs,
      "c1",
    );
    expect(report.contests).toBe(2);
    expect(dirs.teams.get("t1")!.contestIds).toEqual(["c1"]);
  });

  test("each degradation writes one warn line", async () => {
    const chunks: string[] = [];
    const stream = {
      isTTY: false,
      write: (s: string) => {
        chunks.push(String(s));
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    initLogger({ logFilePath: false, stream, color: false });
    try {
      await syncDirectory(
        makeSource({
          getContests: async () => { throw new Error("contests down"); },
          getGroups: async () => { throw new Error("groups down"); },
          getUsers: async () => { throw new Error("users down"); },
        }),
        dirs,
        "c1",
      );
      expect(chunks.join("").match(/\[W\]/g)?.length).toBe(3);
    } finally {
      initLogger({ logFilePath: false });
    }
  });

  test("an organizations failure aborts the sync and leaves the old mirror untouched", async () => {
    await syncDirectory(makeSource(), dirs, "c1");
    const before = dirs.orgs.load();
    await expect(
      syncDirectory(makeSource({ getOrganizations: async () => { throw new Error("orgs down"); } }), dirs, "c1"),
    ).rejects.toThrow("orgs down");
    expect(dirs.orgs.load()).toEqual(before);
  });

  test("a teams failure aborts the sync", async () => {
    await expect(
      syncDirectory(makeSource({ getAllTeams: async () => { throw new Error("teams down"); } }), dirs, "c1"),
    ).rejects.toThrow("teams down");
    expect(dirs.teams.load()).toEqual([]);
  });
});

describe("dirRawTeams", () => {
  test("maps a directory row to the DjTeam shape BalloonService.refresh reads, omitting absent fields", () => {
    const raw = dirRawTeams([
      {
        id: "t3",
        icpcId: null,
        name: "Team Three",
        displayName: null,
        orgId: null,
        groupIds: ["1"],
        seat: null,
        contestIds: ["c1"],
        members: ["Alice"],
      },
    ]);
    expect(raw).toEqual([{ id: "t3", name: "Team Three", members: ["Alice"] }]);
  });
});
