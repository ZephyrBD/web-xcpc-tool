import { describe, expect, test } from "bun:test";
import type { Manager } from "../managers/store";
import {
  balloonTeamId,
  buildRoster,
  filterAwards,
  filterBalloonList,
  filterGroupList,
  filterOrganizationList,
  filterScoreboard,
  filterSubmissionList,
  filterTeamList,
  parseScopedRoute,
  renumberRanks,
  rosterInScope,
  submissionTeamId,
  teamOrganization,
  type Roster,
} from "./scope";

/** A minimal org manager; only the fields scope.ts reads are meaningful. */
function orgManager(orgIds: string[] = ["INST-01"]): Manager {
  return {
    username: "college",
    passwordHash: "x",
    role: "org",
    orgIds,
    enabled: true,
    mustChangePassword: false,
    tokenSha256: "x",
    createdAt: new Date(0).toISOString(),
    printForwardUrl: "",
  };
}

const ROSTER: Roster = new Map([
  ["1", { organizationId: "INST-01", groupIds: ["g1", "shared"] }],
  ["2", { organizationId: "INST-01", groupIds: ["shared"] }],
  ["3", { organizationId: "INST-02", groupIds: ["g2"] }],
  ["4", { organizationId: null, groupIds: [] }],
]);

describe("parseScopedRoute", () => {
  test("allow-listed metadata is pass-through", () => {
    for (const path of [
      "/contests",
      "/contests/3",
      "/contests/3/state",
      "/contests/3/problems",
      "/contests/3/problems/p1",
      "/contests/3/problemset",
      "/contests/3/samples.zip",
      "/contests/3/banner",
      "/languages",
      "/judgement-types",
    ]) {
      expect(parseScopedRoute(path, "GET")).toEqual({ kind: "passthrough" });
    }
  });

  test("known blocked endpoints are denied, unknown ones are unknown", () => {
    for (const path of [
      "/users",
      "/users/7",
      "/judgements",
      "/submissions",
      "/contests/3/status",
      "/contests/3/event-feed",
      "/contests/3/scoreboard.zip",
      "/contests/3/results.tsv",
      "/contests/3/contest-yaml",
    ]) {
      expect(parseScopedRoute(path, "GET")).toEqual({ kind: "denied" });
    }
    expect(parseScopedRoute("/contests/3/teams/1/members", "GET")).toEqual({ kind: "unknown" });
    expect(parseScopedRoute("/anything", "GET")).toEqual({ kind: "unknown" });
    expect(parseScopedRoute("/", "GET")).toEqual({ kind: "unknown" });
  });

  test("filtered routes keep their contest and resource ids", () => {
    expect(parseScopedRoute("/contests/3/teams", "GET")).toEqual({
      kind: "teams-list",
      cid: "3",
    });
    expect(parseScopedRoute("/teams", "GET")).toEqual({ kind: "teams-list", cid: null });
    expect(parseScopedRoute("/teams/9/photo", "GET")).toEqual({
      kind: "team-single",
      cid: null,
      id: "9",
      sub: "photo",
    });
    expect(parseScopedRoute("/organizations/INST-01/logo", "GET")).toEqual({
      kind: "org-single",
      cid: null,
      id: "INST-01",
      sub: "logo",
    });
    expect(parseScopedRoute("/contests/3/submissions/7/files", "GET")).toEqual({
      kind: "submission-single",
      cid: "3",
      sid: "7",
      sub: "files",
    });
    expect(parseScopedRoute("/contests/3/awards", "GET")).toEqual({ kind: "awards", cid: "3" });
    expect(parseScopedRoute("/contests/3/balloons/5/done", "POST")).toEqual({
      kind: "balloon-write",
      cid: "3",
      balloonId: "5",
      action: "done",
    });
  });

  test("a percent-encoded id is parsed as its decoded text", () => {
    expect(parseScopedRoute("/organizations/INST%2D01", "GET")).toEqual({
      kind: "org-single",
      cid: null,
      id: "INST-01",
      sub: "self",
    });
  });

  test("every write except balloon done/undone is denied without a call", () => {
    expect(parseScopedRoute("/contests/3/teams/1", "PATCH")).toEqual({ kind: "denied" });
    expect(parseScopedRoute("/contests/3/submissions", "POST")).toEqual({ kind: "denied" });
    expect(parseScopedRoute("/contests/3/balloons", "POST")).toEqual({ kind: "denied" });
    expect(parseScopedRoute("/contests/3/balloons/5/done", "GET")).toEqual({ kind: "denied" });
    expect(parseScopedRoute("/organizations/INST-01/logo", "PUT")).toEqual({ kind: "denied" });
    // An unknown path stays unknown (and logged) whatever the method.
    expect(parseScopedRoute("/contests/3/mystery", "POST")).toEqual({ kind: "unknown" });
  });

  test("HEAD is treated like a read", () => {
    expect(parseScopedRoute("/contests/3/teams", "HEAD")).toEqual({ kind: "teams-list", cid: "3" });
    expect(parseScopedRoute("/contests/3/status", "HEAD")).toEqual({ kind: "denied" });
  });
});

describe("roster and team scoping", () => {
  test("buildRoster keeps organisation and groups, rejecting malformed rows", () => {
    const roster = buildRoster([
      { id: "1", organization_id: "INST-01", group_ids: ["g1"] },
      { id: "2", organization_id: null, group_ids: [] },
      { id: "3", group_ids: ["g2"] },
    ]);
    expect(roster?.get("1")).toEqual({ organizationId: "INST-01", groupIds: ["g1"] });
    expect(roster?.get("2")).toEqual({ organizationId: null, groupIds: [] });
    expect(roster?.get("3")).toEqual({ organizationId: null, groupIds: ["g2"] });

    for (const bad of [
      {},
      [{ id: "1", organization_id: 7 }],
      [{ id: "1", group_ids: "g1" }],
      [{ id: "1", group_ids: [1] }],
      [{ organization_id: "INST-01" }],
      [null],
    ]) {
      expect(buildRoster(bad)).toBeNull();
    }
  });

  test("rosterInScope fails closed for unknown teams and empty orgIds", () => {
    expect(rosterInScope(ROSTER, orgManager(), "1")).toBe(true);
    expect(rosterInScope(ROSTER, orgManager(), "3")).toBe(false);
    expect(rosterInScope(ROSTER, orgManager(), "4")).toBe(false);
    expect(rosterInScope(ROSTER, orgManager(), "999")).toBe(false);
    expect(rosterInScope(ROSTER, orgManager(), null)).toBe(false);
    expect(rosterInScope(ROSTER, orgManager([]), "1")).toBe(false);
  });

  test("filterTeamList keeps only in-scope organisations and rejects bad shapes", () => {
    const rows = [
      { id: "1", organization_id: "INST-01" },
      { id: "3", organization_id: "INST-02" },
      { id: "4", organization_id: null },
    ];
    expect(filterTeamList(rows, orgManager())).toEqual([rows[0]]);
    expect(filterTeamList(rows, orgManager([]))).toEqual([]);
    expect(filterTeamList({ rows }, orgManager())).toBeNull();
    expect(filterTeamList([{ id: 1, organization_id: "INST-01" }], orgManager())).toBeNull();
  });

  test("teamOrganization reports the organisation or malformed input", () => {
    expect(teamOrganization({ id: "1", organization_id: "INST-01" })).toBe("INST-01");
    expect(teamOrganization({ id: "1", organization_id: null })).toBeNull();
    expect(teamOrganization({ id: "1" })).toBeNull();
    expect(teamOrganization({ id: "1", organization_id: 7 })).toBeUndefined();
    expect(teamOrganization("nope")).toBeUndefined();
  });

  test("filterOrganizationList scopes by the row id and rejects bad shapes", () => {
    const rows = [
      { id: "INST-01", name: "A" },
      { id: "INST-02", name: "B" },
    ];
    expect(filterOrganizationList(rows, orgManager())).toEqual([rows[0]]);
    expect(filterOrganizationList(rows, orgManager([]))).toEqual([]);
    expect(filterOrganizationList([{ name: "no id" }], orgManager())).toBeNull();
    expect(filterOrganizationList(rows, orgManager(["INST-01", "INST-02"]))).toEqual(rows);
  });
});

describe("scoreboard filtering and rank renumbering", () => {
  const rowsOf = (entries: Array<{ team: string; rank: number | string | null }>) =>
    entries.map(({ team, rank }) => ({
      rank,
      team_id: team,
      score: { num_solved: 1, total_time: 10 },
      problems: [],
    }));

  test("[1,1,3] keeps its ties", () => {
    const rows = renumberRanks(rowsOf([
      { team: "1", rank: 1 },
      { team: "2", rank: 1 },
      { team: "3", rank: 3 },
    ]));
    expect(rows.map((row) => row.rank)).toEqual([1, 1, 3]);
  });

  test("[3,7,7,12] compresses to [1,2,2,4]", () => {
    const rows = renumberRanks(rowsOf([
      { team: "1", rank: 3 },
      { team: "2", rank: 7 },
      { team: "3", rank: 7 },
      { team: "4", rank: 12 },
    ]));
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 2, 4]);
  });

  test("a missing or non-numeric rank cannot tie", () => {
    const rows = renumberRanks(rowsOf([
      { team: "1", rank: null },
      { team: "2", rank: null },
      { team: "3", rank: "1" },
    ]));
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3]);
  });

  test("the scoreboard object shape is preserved, rows filtered and renumbered", () => {
    const payload = {
      event_id: "e1",
      time: "2026-11-27T10:00:00Z",
      contest_time: "1:00:00",
      state: { started: true },
      rows: rowsOf([
        { team: "3", rank: 1 },
        { team: "1", rank: 3 },
        { team: "2", rank: 3 },
        { team: "4", rank: 7 },
      ]),
    };
    const filtered = filterScoreboard(payload, orgManager(), ROSTER) as Record<string, unknown>;
    expect(filtered.event_id).toBe("e1");
    expect(filtered.state).toEqual({ started: true });
    expect((filtered.rows as Array<{ team_id: string; rank: number }>).map((row) => row.team_id)).toEqual([
      "1",
      "2",
    ]);
    expect((filtered.rows as Array<{ rank: number }>).map((row) => row.rank)).toEqual([1, 1]);
  });

  test("a bare array is accepted, an unknown shape is not", () => {
    const filtered = filterScoreboard(
      rowsOf([
        { team: "1", rank: 4 },
        { team: "2", rank: 9 },
      ]),
      orgManager(),
      ROSTER,
    ) as Array<{ rank: number }>;
    expect(filtered.map((row) => row.rank)).toEqual([1, 2]);

    for (const bad of [null, {}, { rows: "no" }, 7, [{ rank: 1 }], ["row"]]) {
      expect(filterScoreboard(bad, orgManager(), ROSTER)).toBeNull();
    }
  });
});

describe("submissions, balloons and awards", () => {
  test("submissions filter by team, unknown teams dropped", () => {
    const rows = [
      { id: "s1", team_id: "1" },
      { id: "s2", team_id: "3" },
      { id: "s3", team_id: "999" },
    ];
    expect(filterSubmissionList(rows, orgManager(), ROSTER)).toEqual([rows[0]]);
    expect(filterSubmissionList(rows, orgManager([]), ROSTER)).toEqual([]);
    expect(filterSubmissionList([{ id: "s1" }], orgManager(), ROSTER)).toBeNull();
    expect(submissionTeamId({ team_id: "1" })).toBe("1");
    expect(submissionTeamId({ team_id: 1 })).toBeUndefined();
  });

  test("balloons filter on the stringified teamid", () => {
    const rows = [
      { balloonid: 1, teamid: 1 },
      { balloonid: 2, teamid: "3" },
      { balloonid: 3, teamid: 4 },
    ];
    expect(filterBalloonList(rows, orgManager(), ROSTER)).toEqual([rows[0]]);
    expect(filterBalloonList([{ balloonid: 1 }], orgManager(), ROSTER)).toBeNull();
    expect(filterBalloonList({}, orgManager(), ROSTER)).toBeNull();
  });

  test("balloonTeamId matches the id exactly as it will be forwarded", () => {
    const rows = [
      { balloonid: 7, teamid: 2 },
      { balloonid: 8, teamid: 3 },
      { balloonid: "09", teamid: 1 },
    ];
    expect(balloonTeamId(rows, "7")).toBe("2");
    expect(balloonTeamId(rows, "09")).toBe("1");
    expect(balloonTeamId(rows, "99")).toBeNull();
    expect(balloonTeamId(rows, "not-a-number")).toBeNull();
    // Numeric equality would let these through and then forward a different id.
    expect(balloonTeamId(rows, "0x7")).toBeNull();
    expect(balloonTeamId(rows, "07")).toBeNull();
    expect(balloonTeamId({}, "7")).toBeUndefined();
    expect(balloonTeamId([{ balloonid: 7 }], "7")).toBeUndefined();
  });

  test("awards filter on team_ids, the DOMjudge wire key", () => {
    const rows = [
      { id: "a1", citation: "x", team_ids: ["1", "2"] },
      { id: "a2", citation: "y", team_ids: ["1", "3"] },
      { id: "a3", citation: "z", team_ids: [] },
      { id: "a4", citation: "w", team_ids: ["3"] },
    ];
    expect(filterAwards(rows, orgManager(), ROSTER)).toEqual([rows[0], rows[2]]);

    // A foreign team anywhere in the row is enough to drop the whole award.
    expect(filterAwards([{ team_ids: ["1", "999"] }], orgManager(), ROSTER)).toEqual([]);
    expect(filterAwards([{ team_ids: [1] }], orgManager(), ROSTER)).toBeNull();
    expect(filterAwards([{ team_ids: "1" }], orgManager(), ROSTER)).toBeNull();
    expect(filterAwards("nope", orgManager(), ROSTER)).toBeNull();
    // No team key at all is malformed, never "team-less, keep": keeping it is
    // how a foreign award would slip through on a shape mismatch.
    expect(filterAwards([{ id: "a", citation: "c" }], orgManager(), ROSTER)).toBeNull();
    expect(filterAwards([{ id: "a", teamIds: ["1"] }], orgManager(), ROSTER)).toEqual([
      { id: "a", teamIds: ["1"] },
    ]);
  });

  test("groups are limited to the in-scope teams' group ids", () => {
    const rows = [
      { id: "g1", name: "A" },
      { id: "g2", name: "B" },
      { id: "shared", name: "C" },
    ];
    expect(filterGroupList(rows, orgManager(), ROSTER)).toEqual([rows[0], rows[2]]);
    expect(filterGroupList(rows, orgManager([]), ROSTER)).toEqual([]);
    expect(filterGroupList([{ name: "no id" }], orgManager(), ROSTER)).toBeNull();
  });
});
