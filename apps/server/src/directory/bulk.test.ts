import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SecretBox } from "../store/secretbox";
import { AccountDirectory, accountKey, type TeamAccount } from "./accounts";
import { planBulk } from "./bulk";
import { TeamCodeStore } from "./codes";
import type { TeamRecord } from "./teams";

/** Valid 64-hex SecretBox key for the account directory. */
const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/** One fixture account; `password` seeds a stored (encrypted) password. */
type AccountSpec = { teamId: string; username: string; roles: string[]; password?: string };

/** What one scenario puts on disk before planBulk runs. */
type Spec = { teamIds: string[]; codes: Record<string, string>; accounts: AccountSpec[] };

function team(id: string): TeamRecord {
  return {
    id,
    icpcId: id.toUpperCase(),
    name: `Team ${id}`,
    displayName: null,
    orgId: null,
    groupIds: [],
    seat: null,
    contestIds: [],
    members: [],
  };
}

function accountRow(spec: AccountSpec): TeamAccount {
  return {
    username: spec.username,
    userId: `u-${spec.teamId}-${spec.username}`,
    roles: spec.roles,
    enabled: true,
    passwordEnc: null,
  };
}

describe("planBulk", () => {
  let baseDir: string;
  let codesPath: string;
  let accountsPath: string;
  let codes: TeamCodeStore;
  let accounts: AccountDirectory;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "bulk-plan-"));
    codesPath = join(baseDir, "team-codes.json");
    accountsPath = join(baseDir, "directory-accounts.json");
    codes = new TeamCodeStore(codesPath);
    accounts = new AccountDirectory(accountsPath, new SecretBox(KEY));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  /** Seeds both stores for a scenario; returns the team rows in fixture order. */
  function seed(spec: Spec): TeamRecord[] {
    for (const [teamId, code] of Object.entries(spec.codes)) codes.set(teamId, code);
    const map: Record<string, TeamAccount> = {};
    for (const row of spec.accounts) map[accountKey(row.teamId, row.username)] = accountRow(row);
    accounts.replace(map);
    for (const row of spec.accounts) {
      if (row.password !== undefined) accounts.setPassword(row.teamId, row.username, row.password);
    }
    return spec.teamIds.map(team);
  }

  test("incremental plans only teams missing a code or a team-role password", () => {
    // t1 has a code but no password, t2 has a password but no code,
    // t3 is complete.
    const teams = seed({
      teamIds: ["t1", "t2", "t3"],
      codes: { t1: "abcdef234567", t3: "ghjkmn234567" },
      accounts: [
        { teamId: "t1", username: "team1", roles: ["team"] },
        { teamId: "t2", username: "team2", roles: ["team"], password: "pw2" },
        { teamId: "t3", username: "team3", roles: ["team"], password: "pw3" },
      ],
    });

    expect(planBulk("incremental", teams, codes, accounts)).toEqual({
      teamIds: ["t1", "t2"],
      codes: 1,
      passwords: 1,
    });
  });

  test("incremental counts codes and passwords per team, so the two numbers can differ", () => {
    // t1 has a code but no password; t2 has a code and a password (skipped);
    // t3 has neither.
    const teams = seed({
      teamIds: ["t1", "t2", "t3"],
      codes: { t1: "abcdef234567", t2: "ghjkmn234567" },
      accounts: [
        { teamId: "t1", username: "team1", roles: ["team"] },
        { teamId: "t2", username: "team2", roles: ["team"], password: "pw2" },
        { teamId: "t3", username: "team3", roles: ["team"] },
      ],
    });

    expect(planBulk("incremental", teams, codes, accounts)).toEqual({
      teamIds: ["t1", "t3"],
      codes: 1,
      passwords: 2,
    });
  });

  test("full plans every team that has a team-role account, complete ones included", () => {
    // t3 has no accounts at all; t4 is only a jury account.
    const teams = seed({
      teamIds: ["t1", "t2", "t3", "t4"],
      codes: { t1: "abcdef234567" },
      accounts: [
        { teamId: "t1", username: "team1", roles: ["team"], password: "pw1" },
        { teamId: "t2", username: "team2", roles: ["team"] },
        { teamId: "t4", username: "jury4", roles: ["jury"], password: "pw4" },
      ],
    });

    expect(planBulk("full", teams, codes, accounts)).toEqual({
      teamIds: ["t1", "t2"],
      codes: 2,
      passwords: 2,
    });
  });

  test("a team whose only account carries extra roles is not a team-role team", () => {
    // roles ["team", "jury"] is not "exclusively team", so full skips it...
    const teams = seed({
      teamIds: ["t1"],
      codes: { t1: "abcdef234567" },
      accounts: [{ teamId: "t1", username: "mixed1", roles: ["team", "jury"], password: "pw1" }],
    });

    expect(planBulk("full", teams, codes, accounts).teamIds).toEqual([]);
    // ...while incremental still sees it as missing a team-role password.
    expect(planBulk("incremental", teams, codes, accounts)).toEqual({
      teamIds: ["t1"],
      codes: 0,
      passwords: 1,
    });
  });

  test("incremental still plans a team that has no accounts at all", () => {
    // Nothing can be reset upstream, but the plan must name it so the run can
    // count it as skipped rather than silently dropping it.
    const teams = seed({ teamIds: ["t1"], codes: {}, accounts: [] });
    expect(planBulk("incremental", teams, codes, accounts)).toEqual({
      teamIds: ["t1"],
      codes: 1,
      passwords: 1,
    });
  });

  test("an empty team list plans nothing", () => {
    expect(planBulk("incremental", [], codes, accounts)).toEqual({ teamIds: [], codes: 0, passwords: 0 });
    expect(planBulk("full", [], codes, accounts)).toEqual({ teamIds: [], codes: 0, passwords: 0 });
  });

  test("full never decrypts, so one unreadable password does not break a reset", () => {
    const teams = seed({
      teamIds: ["t1", "t2"],
      codes: { t1: "abcdef234567", t2: "ghjkmn234567" },
      accounts: [
        { teamId: "t1", username: "team1", roles: ["team"], password: "pw1" },
        { teamId: "t2", username: "team2", roles: ["team"], password: "pw2" },
      ],
    });
    const healthy = planBulk("full", teams, codes, accounts);
    expect(healthy).toEqual({ teamIds: ["t1", "t2"], codes: 2, passwords: 2 });

    // Replace t2's ciphertext with a well-formed payload that fails GCM
    // authentication after reload: reading it back now throws.
    const raw = JSON.parse(readFileSync(accountsPath, "utf8")) as Record<string, TeamAccount>;
    const key = accountKey("t2", "team2");
    raw[key] = { ...raw[key]!, passwordEnc: "v1:000000000000000000000000:00ff:00" };
    writeFileSync(accountsPath, JSON.stringify(raw), "utf8");
    const reloaded = new AccountDirectory(accountsPath, new SecretBox(KEY));

    // A reset overwrites every password, so it never needs the old value:
    // the corrupt row must not turn into a failed preview.
    expect(planBulk("full", teams, codes, reloaded)).toEqual(healthy);

    // Incremental does have to read the stored password to decide whether the
    // team is already complete, so a corrupt row is allowed to throw there --
    // silently planning a re-generate would hide a store the operator must fix.
    expect(() => planBulk("incremental", teams, codes, reloaded)).toThrow();
  });

  test("planning writes nothing to either store", () => {
    const teams = seed({
      teamIds: ["t1", "t2"],
      codes: { t1: "abcdef234567" },
      accounts: [{ teamId: "t2", username: "team2", roles: ["team"] }],
    });
    const codesBefore = readFileSync(codesPath, "utf8");
    const accountsBefore = readFileSync(accountsPath, "utf8");

    planBulk("incremental", teams, codes, accounts);
    planBulk("full", teams, codes, accounts);

    expect(readFileSync(codesPath, "utf8")).toBe(codesBefore);
    expect(readFileSync(accountsPath, "utf8")).toBe(accountsBefore);
  });
});