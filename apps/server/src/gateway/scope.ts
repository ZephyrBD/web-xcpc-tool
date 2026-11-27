/**
 * Pure helpers for the organisation-scoped DOMjudge gateway. Everything here
 * either classifies a path (deny by default) or narrows an upstream JSON body
 * to one manager's organisations; I/O stays in `gateway.ts`.
 *
 * The rule throughout is fail-closed: a body that cannot be read as the shape
 * described by the DOMjudge API is `null` (the caller answers 502), never an
 * empty list that would silently look like "this org has no data".
 */
import { inScope } from "../admin/scope";
import type { Manager } from "../managers/store";

/** One roster row: which organisation a team belongs to and its contest groups. */
export type RosterEntry = { organizationId: string | null; groupIds: string[] };

/** Contest teams keyed by DOMjudge team id. */
export type Roster = Map<string, RosterEntry>;

/**
 * The route policy for one path. `unknown` is kept apart from `denied` so the
 * gateway can log a warning for a path nobody has classified yet; both answer
 * 403. Every variant that is not `passthrough` is filtered or refused.
 */
export type ScopedRoute =
  | { kind: "passthrough" }
  | { kind: "denied" }
  | { kind: "unknown" }
  | { kind: "teams-list"; cid: string | null }
  | { kind: "team-single"; cid: string | null; id: string; sub: "self" | "photo" }
  | { kind: "orgs-list"; cid: string | null }
  | { kind: "org-single"; cid: string | null; id: string; sub: "self" | "logo" }
  | { kind: "groups-list"; cid: string }
  | { kind: "group-single"; cid: string; id: string }
  | { kind: "scoreboard"; cid: string }
  | { kind: "submissions-list"; cid: string }
  | { kind: "submission-single"; cid: string; sid: string; sub: "self" | "files" | "source-code" }
  | { kind: "balloons-list"; cid: string }
  | { kind: "balloon-write"; cid: string; balloonId: string; action: "done" | "undone" }
  | { kind: "awards"; cid: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A path segment as the text it encodes; malformed escapes stay literal. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** `/contests/{cid}` subtrees. Method gating happens once, in parseScopedRoute. */
function parseContest(tail: string[]): ScopedRoute {
  if (tail.length === 0) return { kind: "passthrough" };
  const cid = tail[0]!;
  const rest = tail.slice(1);
  if (rest.length === 0) return { kind: "passthrough" };

  const head = rest[0]!;
  switch (head) {
    case "teams": {
      if (rest.length === 1) return { kind: "teams-list", cid };
      if (rest.length === 2) return { kind: "team-single", cid, id: rest[1]!, sub: "self" };
      if (rest.length === 3 && rest[2] === "photo") {
        return { kind: "team-single", cid, id: rest[1]!, sub: "photo" };
      }
      return { kind: "unknown" };
    }
    case "organizations": {
      if (rest.length === 1) return { kind: "orgs-list", cid };
      if (rest.length === 2) return { kind: "org-single", cid, id: rest[1]!, sub: "self" };
      if (rest.length === 3 && rest[2] === "logo") {
        return { kind: "org-single", cid, id: rest[1]!, sub: "logo" };
      }
      return { kind: "unknown" };
    }
    case "groups": {
      if (rest.length === 1) return { kind: "groups-list", cid };
      if (rest.length === 2) return { kind: "group-single", cid, id: rest[1]! };
      return { kind: "unknown" };
    }
    case "scoreboard":
      return rest.length === 1 ? { kind: "scoreboard", cid } : { kind: "unknown" };
    case "submissions": {
      if (rest.length === 1) return { kind: "submissions-list", cid };
      if (rest.length === 2) {
        return { kind: "submission-single", cid, sid: rest[1]!, sub: "self" };
      }
      if (rest.length === 3 && (rest[2] === "files" || rest[2] === "source-code")) {
        return { kind: "submission-single", cid, sid: rest[1]!, sub: rest[2] };
      }
      return { kind: "unknown" };
    }
    case "balloons": {
      if (rest.length === 1) return { kind: "balloons-list", cid };
      if (rest.length === 3 && (rest[2] === "done" || rest[2] === "undone")) {
        return { kind: "balloon-write", cid, balloonId: rest[1]!, action: rest[2] };
      }
      return { kind: "unknown" };
    }
    case "awards":
      return rest.length === 1 ? { kind: "awards", cid } : { kind: "unknown" };
    case "problems":
      return rest.length <= 2 ? { kind: "passthrough" } : { kind: "unknown" };
    case "state":
      return rest.length === 1 ? { kind: "passthrough" } : { kind: "unknown" };
    case "problemset":
    case "samples.zip":
    case "banner":
      return rest.length === 1 ? { kind: "passthrough" } : { kind: "unknown" };
    // Whole-contest aggregates and exports: no team-level rewrite is possible,
    // so an organisation manager never reaches them.
    case "status":
    case "event-feed":
    case "scoreboard.zip":
    case "results.tsv":
    case "contest-yaml":
      return rest.length === 1 ? { kind: "denied" } : { kind: "unknown" };
    case "users":
    case "judgements":
      return { kind: "denied" };
    default:
      return { kind: "unknown" };
  }
}

/** Global (contest-less) routes plus the contest subtree. */
function parsePath(path: string): ScopedRoute {
  const parts = path.split("/").filter((part) => part !== "").map(decodeSegment);
  if (parts.length === 0) return { kind: "unknown" };
  const head = parts[0]!;
  const rest = parts.slice(1);

  switch (head) {
    case "contests":
      return parseContest(rest);
    case "teams": {
      if (rest.length === 0) return { kind: "teams-list", cid: null };
      if (rest.length === 1) return { kind: "team-single", cid: null, id: rest[0]!, sub: "self" };
      if (rest.length === 2 && rest[1] === "photo") {
        return { kind: "team-single", cid: null, id: rest[0]!, sub: "photo" };
      }
      return { kind: "unknown" };
    }
    case "organizations": {
      if (rest.length === 0) return { kind: "orgs-list", cid: null };
      if (rest.length === 1) return { kind: "org-single", cid: null, id: rest[0]!, sub: "self" };
      if (rest.length === 2 && rest[1] === "logo") {
        return { kind: "org-single", cid: null, id: rest[0]!, sub: "logo" };
      }
      return { kind: "unknown" };
    }
    // Accounts, judgements and the global submission feed carry data that
    // cannot be attributed to a team without another (blocked) lookup.
    case "users":
    case "judgements":
    case "submissions":
      return { kind: "denied" };
    case "languages":
    case "judgement-types":
      return rest.length === 0 ? { kind: "passthrough" } : { kind: "unknown" };
    default:
      return { kind: "unknown" };
  }
}

/**
 * Classifies one upstream path for a manager that is not `super`. Receives the
 * normalized path (same value the target URL is built from), so `.`/`..` and
 * duplicate separators are already resolved.
 *
 * Reads are GET/HEAD only. A write is accepted only for balloon `done`/`undone`
 * (POST); every other non-read request on a known path is `denied` without an
 * upstream call. A path nobody has classified stays `unknown` and is logged.
 */
export function parseScopedRoute(path: string, method: string): ScopedRoute {
  const route = parsePath(path);
  const verb = method.toUpperCase();
  if (route.kind === "balloon-write") {
    return verb === "POST" ? route : { kind: "denied" };
  }
  if (verb === "GET" || verb === "HEAD") return route;
  return route.kind === "unknown" ? route : { kind: "denied" };
}

/**
 * Team rows keyed by DOMjudge team id. The roster is the authoritative
 * team→organisation source for every filtered route, so a row without a
 * string `id` or with a non-string/non-null `organization_id` invalidates the
 * whole payload (null) rather than dropping just that row.
 */
export function buildRoster(payload: unknown): Roster | null {
  if (!Array.isArray(payload)) return null;
  const roster: Roster = new Map();
  for (const row of payload) {
    if (!isRecord(row) || typeof row.id !== "string") return null;
    const org = row.organization_id;
    if (org !== undefined && org !== null && typeof org !== "string") return null;
    const groups = row.group_ids;
    if (groups !== undefined && !(Array.isArray(groups) && groups.every((id) => typeof id === "string"))) {
      return null;
    }
    roster.set(row.id, {
      organizationId: typeof org === "string" ? org : null,
      groupIds: Array.isArray(groups) ? [...groups] : [],
    });
  }
  return roster;
}

/**
 * True when the team's organisation is in the manager's slice. An id the roster
 * does not hold is out of scope: a stale roster must narrow, never widen.
 */
export function rosterInScope(roster: Roster, manager: Manager, teamId: string | null): boolean {
  if (teamId === null) return false;
  const entry = roster.get(teamId);
  if (!entry) return false;
  return inScope(manager, entry.organizationId);
}

/** `organization_id` of one team payload; `undefined` means malformed. */
export function teamOrganization(payload: unknown): string | null | undefined {
  if (!isRecord(payload) || typeof payload.id !== "string") return undefined;
  const org = payload.organization_id;
  if (org === undefined || org === null) return null;
  return typeof org === "string" ? org : undefined;
}

/** `/teams` and `/contests/{cid}/teams`: rows stay unless out of scope. */
export function filterTeamList(payload: unknown, manager: Manager): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const out: unknown[] = [];
  for (const row of payload) {
    const org = teamOrganization(row);
    if (org === undefined) return null;
    if (inScope(manager, org)) out.push(row);
  }
  return out;
}

/** Organisation lists are scoped by the row's own id, no roster needed. */
export function filterOrganizationList(payload: unknown, manager: Manager): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const out: unknown[] = [];
  for (const row of payload) {
    if (!isRecord(row) || typeof row.id !== "string") return null;
    if (inScope(manager, row.id)) out.push(row);
  }
  return out;
}

/**
 * Group ids an organisation manager may see: the union of `group_ids` of the
 * in-scope teams in that contest. A contest whose groups belong only to other
 * organisations yields the empty set, never "everything".
 */
export function allowedGroupIds(roster: Roster, manager: Manager): Set<string> {
  const allowed = new Set<string>();
  for (const entry of roster.values()) {
    if (!inScope(manager, entry.organizationId)) continue;
    for (const id of entry.groupIds) allowed.add(id);
  }
  return allowed;
}

export function filterGroupList(payload: unknown, manager: Manager, roster: Roster): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const allowed = allowedGroupIds(roster, manager);
  const out: unknown[] = [];
  for (const row of payload) {
    if (!isRecord(row) || typeof row.id !== "string") return null;
    if (allowed.has(row.id)) out.push(row);
  }
  return out;
}

export function filterSubmissionList(
  payload: unknown,
  manager: Manager,
  roster: Roster,
): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const out: unknown[] = [];
  for (const row of payload) {
    if (!isRecord(row) || typeof row.team_id !== "string") return null;
    if (rosterInScope(roster, manager, row.team_id)) out.push(row);
  }
  return out;
}

/** `team_id` of one submission payload; `undefined` means malformed. */
export function submissionTeamId(payload: unknown): string | undefined {
  if (!isRecord(payload) || typeof payload.team_id !== "string") return undefined;
  return payload.team_id;
}

export function filterBalloonList(
  payload: unknown,
  manager: Manager,
  roster: Roster,
): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const out: unknown[] = [];
  for (const row of payload) {
    if (!isRecord(row)) return null;
    const teamId = row.teamid;
    if (typeof teamId !== "number" && typeof teamId !== "string") return null;
    if (rosterInScope(roster, manager, String(teamId))) out.push(row);
  }
  return out;
}

/**
 * Team id behind one balloon id, or `null` when the balloon is not in the list.
 * `undefined` means the balloon payload itself was malformed (fail closed: the
 * write is refused rather than attributed by guesswork).
 */
export function balloonTeamId(payload: unknown, balloonId: string): string | null | undefined {
  if (!Array.isArray(payload)) return undefined;
  for (const row of payload) {
    if (!isRecord(row)) return undefined;
    const id = row.balloonid;
    const teamId = row.teamid;
    if (typeof id !== "number" && typeof id !== "string") return undefined;
    if (typeof teamId !== "number" && typeof teamId !== "string") return undefined;
    // Compared as the exact text that will be forwarded to upstream: a numeric
    // comparison would accept `0x1` for balloon 1 and then forward that
    // different id, breaking "check the resource you forward".
    if (String(id) === balloonId) return String(teamId);
  }
  return null;
}

/**
 * Every team id a DOMjudge award points at. The wire key is `team_ids`:
 * DOMjudge's `Award` DTO carries `teamIds`, and its API test asserts the
 * serialized `team_ids` (the same snake_case the rest of this module reads,
 * as in `organization_id`, `group_ids` and `balloonid`). The camelCase spelling
 * is accepted only as a defensive alias. A row with no such key is malformed
 * (`null` → 502): returning `[]` would mean "no teams to check", which lets a
 * foreign award through — the one place a fail-open here is a data leak.
 */
export function awardTeamIds(payload: unknown): string[] | null {
  if (!isRecord(payload)) return null;
  const teamIds = payload.team_ids ?? payload.teamIds;
  if (!Array.isArray(teamIds) || !teamIds.every((id) => typeof id === "string")) return null;
  return [...teamIds];
}

/**
 * Awards are kept only when every referenced team is in scope. An award with an
 * empty `team_ids` names no team and cannot carry another organisation's data,
 * so it stays; a row without the key at all is malformed (502).
 */
export function filterAwards(payload: unknown, manager: Manager, roster: Roster): unknown[] | null {
  if (!Array.isArray(payload)) return null;
  const out: unknown[] = [];
  for (const row of payload) {
    const ids = awardTeamIds(row);
    if (ids === null) return null;
    if (ids.every((id) => rosterInScope(roster, manager, id))) out.push(row);
  }
  return out;
}

/**
 * Competition-style ranks, compressed after filtering: the first kept row is 1,
 * and rows that tied upstream keep sharing one new rank (`[3,7,7,12]` becomes
 * `[1,2,2,4]`). A missing or non-numeric original rank cannot tie and gets the
 * row's own position.
 */
export function renumberRanks(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  let previousOriginal: number | null = null;
  let previousRank = 0;
  return rows.map((row, index) => {
    const original = typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : null;
    const rank =
      original !== null && previousOriginal !== null && original === previousOriginal
        ? previousRank
        : index + 1;
    previousOriginal = original;
    previousRank = rank;
    return { ...row, rank };
  });
}

/**
 * `/contests/{cid}/scoreboard`: accepts the current `{rows: [...]}` object and
 * the bare array older versions return, filters rows by team and renumbers.
 * Any other shape is `null` (502), never an unfiltered relay.
 */
export function filterScoreboard(payload: unknown, manager: Manager, roster: Roster): unknown | null {
  const filterRows = (rows: unknown[]): Array<Record<string, unknown>> | null => {
    const kept: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.team_id !== "string") return null;
      if (rosterInScope(roster, manager, row.team_id)) kept.push(row);
    }
    return renumberRanks(kept);
  };

  if (Array.isArray(payload)) return filterRows(payload);
  if (isRecord(payload) && Array.isArray(payload.rows)) {
    const rows = filterRows(payload.rows);
    if (rows === null) return null;
    return { ...payload, rows };
  }
  return null;
}
