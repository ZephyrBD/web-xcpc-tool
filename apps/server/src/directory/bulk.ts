import type { AccountDirectory } from "./accounts";
import type { TeamCodeStore } from "./codes";
import type { TeamRecord } from "./teams";

/** Bulk operation: only what is missing, or a full reset of everything. */
export type BulkMode = "incremental" | "full";

/**
 * What a bulk run will touch. `codes` / `passwords` are the counts that still
 * need generating and may differ per team: a team missing only its password
 * adds one password and no code.
 */
export type BulkPlan = { teamIds: string[]; codes: number; passwords: number };

/**
 * Pure planning: decides which teams a bulk run covers. Nothing is written and
 * DOMjudge is never called — the caller executes the plan. "A team-role
 * account" is exactly `AccountDirectory.firstTeamRole`: non-empty roles, all
 * `"team"`.
 */
export function planBulk(
  mode: BulkMode,
  teams: TeamRecord[],
  codes: TeamCodeStore,
  accounts: AccountDirectory,
): BulkPlan {
  const teamIds: string[] = [];
  let codesToGenerate = 0;
  let passwordsToGenerate = 0;

  for (const team of teams) {
    const teamRole = accounts.firstTeamRole(team.id);

    if (mode === "full") {
      // A reset can only touch what DOMjudge can log in as: a team without a
      // team-role account has nothing to reset and is left out of the plan.
      // Nothing is read back, so this branch never decrypts a stored password
      // (a corrupt or foreign-key row must not be able to break a reset).
      if (teamRole === null) continue;
      teamIds.push(team.id);
      codesToGenerate++;
      passwordsToGenerate++;
      continue;
    }

    // Incremental has to know what already exists, which means decrypting the
    // team-role password. That can throw on a corrupt row; only this mode
    // reads back, so only this mode can fail that way.
    const hasCode = codes.get(team.id) !== null;
    const hasPassword =
      teamRole !== null && accounts.passwordOf(team.id, teamRole.username) !== null;

    if (hasCode && hasPassword) continue;
    teamIds.push(team.id);
    if (!hasCode) codesToGenerate++;
    if (!hasPassword) passwordsToGenerate++;
  }

  return { teamIds, codes: codesToGenerate, passwords: passwordsToGenerate };
}