import { randomInt } from "node:crypto";
import type { DjClient, DjUser } from "../domjudge/client";
import { planBulk, type BulkMode } from "../directory/bulk";
import type { AccountDirectory } from "../directory/accounts";
import type { TeamCodeStore } from "../directory/codes";
import type { TeamDirectory } from "../directory/teams";

/** 16-char password from an unambiguous charset (no 0/O/1/l/I). */
const PASSWORD_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

function randomTeamPassword(): string {
  let out = "";
  for (let i = 0; i < 16; i++) out += PASSWORD_CHARS[randomInt(PASSWORD_CHARS.length)];
  return out;
}

/**
 * True for an account DOMjudge can log a team in with: roles present and every
 * one of them "team". Same predicate the old provisioning route applied to the
 * user record; a hybrid (team+admin) or a role-less user is refused.
 */
function isTeamRoleAccount(roles: string[]): boolean {
  return roles.length > 0 && roles.every((role) => role === "team");
}

export type ResetTeamPasswordResult =
  | { ok: true }
  | { ok: false; reason: "no-such-account" | "not-team-role" | "upstream-failed" };

/**
 * Resets one team account's DOMjudge password and stores the plaintext
 * encrypted for the reveal endpoint.
 *
 * The directory guard runs first, so a non-team account is refused before any
 * upstream request. The upstream record is looked up by its exact username
 * rather than `findTeamUser(teamId)` (which answers the team's *first*
 * account): a team may keep several team-role logins, and resetting the wrong
 * one would leave the selected account's stored password pointing at a
 * password it no longer has.
 */
export async function resetTeamPassword(
  deps: { accounts: AccountDirectory; client: DjClient },
  teamId: string,
  username: string,
): Promise<ResetTeamPasswordResult> {
  const account = deps.accounts.byTeam(teamId).find((a) => a.username === username);
  if (!account) return { ok: false, reason: "no-such-account" };
  if (!isTeamRoleAccount(account.roles)) return { ok: false, reason: "not-team-role" };

  let user: DjUser | null = null;
  try {
    const users = await deps.client.getUsers();
    user = users.find((u) => u.username === username && u.team_id === teamId) ?? null;
  } catch {
    return { ok: false, reason: "upstream-failed" };
  }
  if (!user) return { ok: false, reason: "no-such-account" };
  // Defense in depth: the directory may be stale. Only an exact team account
  // may be rewritten, no matter what the upstream API returned.
  if (!isTeamRoleAccount(Array.isArray(user.roles) ? user.roles : [])) {
    return { ok: false, reason: "not-team-role" };
  }

  const password = randomTeamPassword();
  try {
    await deps.client.putUserPassword(user, password);
  } catch {
    return { ok: false, reason: "upstream-failed" };
  }
  // Only a password DOMjudge accepted is worth revealing later.
  deps.accounts.setPassword(teamId, username, password);
  return { ok: true };
}

/**
 * `teams` is only read (`planBulk` takes the row list), which is what lets the
 * route hand in a scope-filtered view instead of the whole directory.
 */
export type BulkDeps = {
  teams: Pick<TeamDirectory, "load">;
  codes: TeamCodeStore;
  accounts: AccountDirectory;
  client: DjClient;
};

export type BulkResult =
  | { ok: true; affected: number; skipped: number }
  | { ok: false; reason: "no-teams" };

/**
 * Executes a bulk plan. `skipped` means "planned, but the upstream password
 * reset failed", so `affected + skipped === plan.teamIds.length` always holds
 * (an incremental code-only team counts as affected). A team needing both gets
 * its code first: the code is local and harmless, while a failed upstream
 * reset must not roll it back.
 */
export async function runBulk(mode: BulkMode, deps: BulkDeps): Promise<BulkResult> {
  const plan = planBulk(mode, deps.teams.load(), deps.codes, deps.accounts);
  if (plan.teamIds.length === 0) return { ok: false, reason: "no-teams" };

  let affected = 0;
  let skipped = 0;
  for (const teamId of plan.teamIds) {
    const teamAccount = deps.accounts.firstTeamRole(teamId);
    // Re-derive the per-team work from the plan's inputs (the plan only counts):
    // `full` always regenerates, incremental only fills what is missing.
    const needsCode = mode === "full" || !deps.codes.has(teamId);
    const needsPassword =
      teamAccount !== null &&
      (mode === "full" || !deps.accounts.hasPassword(teamId, teamAccount.username));

    if (needsCode) deps.codes.set(teamId);

    if (!needsPassword || teamAccount === null) {
      affected++;
      continue;
    }
    const result = await resetTeamPassword(
      { accounts: deps.accounts, client: deps.client },
      teamId,
      teamAccount.username,
    );
    if (result.ok) affected++;
    else skipped++;
  }
  return { ok: true, affected, skipped };
}

export type ManualCodeError = "empty" | "whitespace" | "too-short" | "too-long" | "charset";

/** Longest accepted manual code (DOMjudge itself has no limit). */
const MANUAL_CODE_MAX_LENGTH = 64;
/**
 * Shortest accepted manual code. The code route answers 409 when any other
 * team already holds a value, so a two-character floor would let an org admin
 * walk the 1296 possible values and discover a foreign org's code; six is a
 * 62^6 space for the same request budget (decision: final fix round, item 1).
 */
export const MANUAL_CODE_MIN_LENGTH = 6;
/**
 * A manual code is typed by a human and then used as a URL/form value, so it
 * stays printable ASCII without whitespace. The generated alphabet is narrower;
 * this only rejects values no human could reliably retype.
 */
const MANUAL_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Trims and validates a manually entered team code. An absent or genuinely
 * empty body value means "generate one" and is handled by the route; a value
 * that is only whitespace is a mistake, not an empty string.
 */
export function normalizeManualCode(
  raw: string,
): { ok: true; code: string } | { ok: false; reason: ManualCodeError } {
  const code = raw.trim();
  if (code === "") return { ok: false, reason: raw === "" ? "empty" : "whitespace" };
  if (code.length < MANUAL_CODE_MIN_LENGTH) return { ok: false, reason: "too-short" };
  if (code.length > MANUAL_CODE_MAX_LENGTH) return { ok: false, reason: "too-long" };
  if (!MANUAL_CODE_PATTERN.test(code)) {
    return { ok: false, reason: /\s/.test(code) ? "whitespace" : "charset" };
  }
  return { ok: true, code };
}