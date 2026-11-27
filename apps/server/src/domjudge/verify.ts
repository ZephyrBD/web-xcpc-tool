import type { Config } from "../config";
import { signTeamToken } from "../auth/token";
import type { LoginRequest, LoginRequestStore } from "../auth/loginRequests";
import type { AccountDirectory, TeamAccount } from "../directory/accounts";
import type { TeamCodeStore } from "../directory/codes";
import type { OrgDirectory } from "../directory/orgs";
import type { TeamDirectory, TeamRecord } from "../directory/teams";

export type VerifyFailReason = "bad-code" | "outside-window";

/** One account offered on the account picker: `label` is display text only. */
export type VerifyAccountChoice = { username: string; label: string };

export type VerifyResult =
  | { ok: true; token: string; account: string }
  | { ok: false; reason: VerifyFailReason }
  | { ok: false; reason: "waiting"; request: LoginRequest }
  | {
      ok: false;
      reason: "choose-account";
      teamId: string;
      accounts: VerifyAccountChoice[];
    };

/** Both bounds empty = always allowed; only one bound set restricts from that side. */
export function inLoginWindow(now: Date, window: Config["teamLogin"]): boolean {
  if (window.start && now.getTime() < Date.parse(window.start)) return false;
  if (window.end && now.getTime() > Date.parse(window.end)) return false;
  return true;
}

export type VerifyContext = {
  /** Caller IP recorded on newly created approval requests. */
  ip?: string | null;
  /** Display name for the team; falls back to the directory and then the id. */
  teamNameOf?: (teamId: string) => string;
  /** Display name for an organisation; defaults to the org directory. */
  orgNameOf?: (orgId: string | null) => string | null;
  /** Notified only when a NEW approval request is created (reused pending ones are not). */
  onRequestCreated?: (request: LoginRequest) => void;
};

export type VerifyDeps = {
  codes: TeamCodeStore;
  teams: TeamDirectory;
  accounts: AccountDirectory;
  orgs: OrgDirectory;
  cfg: Config;
  now?: Date;
  /** Approval-request store; without it a closed window can only report "outside-window". */
  requests?: LoginRequestStore;
  context?: VerifyContext;
  /** Account picked on the account picker (already validated against the team's set). */
  account?: string;
};

/**
 * Team-role accounts only: an account whose roles are exclusively "team" and
 * which DOMjudge still reports as enabled.
 *
 * A jury account attached to the team must never be offered or injected
 * (this mirrors AccountDirectory.firstTeamRole, which picks the first one).
 * `enabled` matters just as much: disabling a team's account is the operator's
 * mid-contest way to block that team, and a locally stored password that still
 * gets injected would void that decision upstream. The mirror's flag only
 * refreshes on the next sync, which is why the operator doc tells them to sync
 * after disabling someone.
 *
 * Exported so the claim path can apply the same predicate to a stored pick.
 */
export function teamRoleAccounts(accounts: AccountDirectory, teamId: string): TeamAccount[] {
  return accounts
    .byTeam(teamId)
    .filter(
      (account) =>
        account.enabled &&
        account.roles.length > 0 &&
        account.roles.every((role) => role === "team"),
    );
}

/** Picker labels: the first team account is the one single-account logins use. */
function accountChoices(candidates: TeamAccount[]): VerifyAccountChoice[] {
  return candidates.map((account, index) => ({
    username: account.username,
    label: `${account.username}（${index === 0 ? "主账号" : "备用账号"}）`,
  }));
}

function displayNameOf(team: TeamRecord | null): string | null {
  return team?.displayName?.trim() || team?.name || null;
}

/**
 * Closed login window: a matching code creates (or reuses the team's pending)
 * approval request and reports "waiting"; anything else stays
 * "outside-window" so the miss copy is identical for a wrong code.
 *
 * The request records the team's org/seat so the admin decides with context.
 * `accountUsername` stays null: this path never validated an account pick (a
 * posted `account` field is ignored), so the claim fills it from the team's
 * primary team-role account.
 */
function waitOutsideWindow(code: string, deps: VerifyDeps): VerifyResult {
  const matched = deps.codes.findByCode(code);
  if (!deps.requests || !matched) return { ok: false, reason: "outside-window" };
  const team = deps.teams.get(matched.teamId);
  const orgId = team?.orgId ?? null;
  const teamName = deps.context?.teamNameOf?.(matched.teamId) ?? displayNameOf(team) ?? matched.teamId;
  const orgName =
    orgId === null ? null : deps.context?.orgNameOf?.(orgId) ?? deps.orgs.nameOf(orgId);
  // Keyed on the team id alone: regenerating a team code must not orphan a
  // pending request the admin is already looking at.
  const existing = deps.requests.listPending().find((r) => r.teamId === matched.teamId);
  const request =
    existing ??
    deps.requests.create({
      teamId: matched.teamId,
      teamCode: matched.code,
      teamName,
      orgId,
      orgName,
      seat: team?.seat ?? null,
      // A pick is only trustworthy after the in-window validation; this path
      // must not remember a posted account name at all.
      accountUsername: null,
      ip: deps.context?.ip ?? null,
    });
  // Only a brand-new request is announced; reused pending ones were already
  // announced when they were created (avoid duplicate admin toasts).
  if (!existing) deps.context?.onRequestCreated?.(request);
  return { ok: false, reason: "waiting", request };
}

/**
 * Pure verification against the contest-independent directory.
 *
 * Order: login window → team code → the team's team-role accounts. One account
 * signs directly; several require an explicit pick (`account`), and a pick
 * outside the offered set is refused like a wrong code. A jury/admin account
 * attached to the team is never a candidate.
 *
 * The signed token carries the DOMjudge team id as `sub` (the shared identity
 * key for accounts, gateway and print) and the chosen account as `account`
 * (the root proxy injects that account's DOMjudge login).
 */
export async function verifyTeamCode(code: string, deps: VerifyDeps): Promise<VerifyResult> {
  const now = deps.now ?? new Date();
  const account = deps.account?.trim() || undefined;
  if (!inLoginWindow(now, deps.cfg.teamLogin)) {
    return waitOutsideWindow(code, deps);
  }
  const matched = deps.codes.findByCode(code);
  if (!matched) return { ok: false, reason: "bad-code" };
  const candidates = teamRoleAccounts(deps.accounts, matched.teamId);
  if (candidates.length === 0) return { ok: false, reason: "bad-code" };

  let chosen: TeamAccount;
  if (account !== undefined) {
    const found = candidates.find((candidate) => candidate.username === account);
    // Naming a jury/unknown account is a failed login, not a hint that it exists.
    if (!found) return { ok: false, reason: "bad-code" };
    chosen = found;
  } else if (candidates.length === 1) {
    chosen = candidates[0];
  } else {
    return {
      ok: false,
      reason: "choose-account",
      teamId: matched.teamId,
      accounts: accountChoices(candidates),
    };
  }

  const token = await signTeamToken(
    deps.cfg.jwt.secret,
    deps.cfg.jwt.ttlSeconds,
    matched.teamId,
    chosen.username,
  );
  return { ok: true, token, account: chosen.username };
}
