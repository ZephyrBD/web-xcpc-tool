/**
 * Organisation scoping shared by the admin console and the DOMjudge gateway:
 * every console number and row, and every filtered gateway read, goes through
 * `inScope`. Both surfaces therefore agree on what "my organisation" means — a
 * row with no organisation belongs to no org manager, and a super manager sees
 * everything. The gateway (`src/gateway/scope.ts`) applies that rule to
 * DOMjudge's team, scoreboard, submission, balloon, award and group payloads;
 * it is no longer an unscoped pass-through for `role === "org"`.
 */
import { CONTEXT_PATH, type Config } from "../config";
import type { Manager } from "../managers/store";

/**
 * Org ids the manager may see, or null for "all" (a super admin). A copy, so a
 * caller cannot widen the account it holds in memory.
 */
export function visibleOrgIds(manager: Manager): string[] | null {
  return manager.role === "super" ? null : [...manager.orgIds];
}

/**
 * True when a row carrying `orgId` belongs to the manager's slice. A row with
 * no organisation is super-only: guessing one from a team *name* could count
 * another org's data, and under-counting is the safe direction. That rule is
 * the same for login requests, balloons and prints.
 */
export function inScope(manager: Manager, orgId: string | null): boolean {
  const visible = visibleOrgIds(manager);
  if (visible === null) return true;
  return orgId !== null && visible.includes(orgId);
}

/**
 * Second hop for rows and events keyed by a DOMjudge team id (`balloon-tasks`,
 * `login-history`, balloon SSE payloads): the directory turns the id into the
 * organisation. An id the directory does not know (a deleted team, a legacy row
 * written before `teamId` existed) is `null`, i.e. super-only — `teamName` is
 * display data and is never used as an identity, for the same reason a guessed
 * name could count another org's data.
 */
export function orgOfTeamId(
  orgOf: (teamId: string) => string | null,
  teamId: string | null | undefined,
): string | null {
  return teamId ? orgOf(teamId) : null;
}

/** Scope test for a row keyed by `teamId` rather than by `orgId`. */
export function teamInScope(
  manager: Manager,
  orgOf: (teamId: string) => string | null,
  teamId: string | null | undefined,
): boolean {
  return inScope(manager, orgOfTeamId(orgOf, teamId));
}

/**
 * Scope test for one frame on the shared `admin` SSE channel. The bus has a
 * single channel, so `subscribe` calls every org admin for every payload; this
 * is what decides whether the frame may reach that admin's stream:
 *
 *  - a payload carrying `orgId` (login requests) is scoped directly;
 *  - a payload carrying only `teamId` (balloons) takes the directory hop;
 *  - any other shape cannot be attributed, so it is super-only: an org admin
 *    never receives a frame whose owner is unknown (fail closed, never leak).
 *
 * Task 12+ events inherit this rule by carrying one of those two keys.
 */
export function eventInScope(
  manager: Manager,
  payload: unknown,
  orgOf: (teamId: string) => string | null,
): boolean {
  if (visibleOrgIds(manager) === null) return true;
  const p = (payload ?? {}) as { orgId?: unknown; teamId?: unknown };
  if (typeof p.orgId === "string" || p.orgId === null) return inScope(manager, p.orgId ?? null);
  if (typeof p.teamId === "string") return teamInScope(manager, orgOf, p.teamId);
  return false;
}

/** Placeholder for the one-time plaintext token, which is never recoverable. */
const TOKEN_PLACEHOLDER = "<识别Token>";

/**
 * The pastable downstream snippet for xcpc-tools' Fetch Mode. The plaintext
 * token exists only at create/reset time (only its sha256 is persisted), so the
 * URL and the YAML carry a placeholder instead of pretending to reproduce a
 * secret nobody can read back. `server` is the base URL without the token
 * segment, as the overview shows it.
 */
export function downstreamConfig(
  manager: Manager,
  cfg: Config,
  origin: string,
): { server: string; yaml: string } {
  const server = `${origin.replace(/\/+$/, "")}${CONTEXT_PATH}/${manager.username}/`;
  // xcpc-tools appends `api/v4/...` itself, hence the trailing slash after the
  // token (a missing one silently drops the token from the resolved URL).
  const yaml = [
    `server: ${server}${TOKEN_PLACEHOLDER}/`,
    `token: ${TOKEN_PLACEHOLDER}`,
    `contestId: ${cfg.balloon.contestId || "<比赛ID>"}`,
  ].join("\n");
  return { server, yaml };
}
