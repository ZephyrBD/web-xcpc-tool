import type { DjContest, DjGroup, DjOrg, DjTeam, DjUser } from "../domjudge/client";
import { log } from "../log/logger";
import { accountKey, type AccountDirectory, type TeamAccount } from "./accounts";
import type { ContestDirectory } from "./contests";
import type { GroupDirectory, OrgDirectory } from "./orgs";
import type { TeamDirectory, TeamRecord } from "./teams";

/**
 * The DOMjudge reads a sync needs. `getAllTeams()` is the contest-independent
 * list; per-contest membership comes from the existing `getTeams(cid)`.
 */
export type SyncSource = {
  getOrganizations(): Promise<DjOrg[]>;
  getAllTeams(): Promise<DjTeam[]>;
  getContests(): Promise<DjContest[]>;
  getTeams(cid: string): Promise<DjTeam[]>;
  getGroups(cid: string): Promise<DjGroup[]>;
  getUsers(): Promise<DjUser[]>;
};

export type SyncDirectories = {
  teams: TeamDirectory;
  accounts: AccountDirectory;
  orgs: OrgDirectory;
  groups: GroupDirectory;
  contests: ContestDirectory;
};

export type SyncReport = {
  organizations: number;
  teams: number;
  accounts: number;
  contests: number;
  teamsWithoutOrg: number;
};

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const trimmedOrNull = (value: string | undefined): string | null => {
  const text = value?.trim() ?? "";
  return text === "" ? null : text;
};

/**
 * Pulls the whole contest-independent directory from DOMjudge.
 *
 * Order: organizations → teams → contests → each contest's teams (membership) →
 * the connected contest's groups → users. `organizations` and `teams` are
 * required (their failure aborts the sync and writes nothing); every other
 * endpoint only degrades its own field with a warn line, so a broken optional
 * endpoint still leaves a usable directory.
 *
 * A failing `getUsers()` is the exception to "degrade to empty": the account
 * table is not rewritten at all, so the previous `directory-accounts.json`
 * survives intact and the report says `accounts: 0`. Unlike groups, whose
 * failure only loses upstream-derived data that the next sync refills, the
 * account table also holds local data — the encrypted passwords this tool
 * itself set via DOMjudge writes (upstream `GET /users` never returns
 * passwords). Replacing it with an empty map on one transient failure would
 * erase every password permanently. A failing `getContests()` follows the same
 * rule for a different reason: `contests.json` is what turns a team's contest
 * ids into names on the team page, and one wobble must not turn every name
 * into a bare id until the next sync.
 *
 * Writes happen after every read has settled, so an abort never leaves the
 * directories half-replaced.
 */
export async function syncDirectory(
  src: SyncSource,
  dirs: SyncDirectories,
  contestId: string,
): Promise<SyncReport> {
  const orgs = await src.getOrganizations();
  const teams = await src.getAllTeams();

  // null means "the read failed": the contest mirror is then left untouched
  // (see the JSDoc — names on the team page must survive one upstream wobble).
  let contests: DjContest[] | null = null;
  try {
    contests = await src.getContests();
  } catch (err) {
    log.warn("sync", `获取比赛列表失败，保留上次同步的比赛名，本次同步的比赛归属留空：${reasonOf(err)}`);
  }

  const contestIdsByTeam = new Map<string, string[]>();
  for (const contest of contests ?? []) {
    try {
      for (const team of await src.getTeams(contest.id)) {
        const ids = contestIdsByTeam.get(team.id);
        if (!ids) contestIdsByTeam.set(team.id, [contest.id]);
        else if (!ids.includes(contest.id)) ids.push(contest.id);
      }
    } catch (err) {
      log.warn("sync", `获取比赛 ${contest.id} 的队伍列表失败，已跳过该比赛：${reasonOf(err)}`);
    }
  }

  let groups: DjGroup[] = [];
  try {
    groups = await src.getGroups(contestId);
  } catch (err) {
    log.warn("sync", `获取组别列表失败，组名将留空：${reasonOf(err)}`);
  }

  // null means "the read failed": the account table is then left untouched
  // (see the JSDoc — it carries passwords that only exist here).
  let users: DjUser[] | null = null;
  try {
    users = await src.getUsers();
  } catch (err) {
    log.warn("sync", `获取账号列表失败，保留上次同步的账号表（含本工具设置的密码）：${reasonOf(err)}`);
  }

  const accounts: Record<string, TeamAccount> = {};
  for (const user of users ?? []) {
    if (!user.team_id || !user.username) continue;
    accounts[accountKey(user.team_id, user.username)] = {
      username: user.username,
      userId: user.id,
      roles: user.roles ?? [],
      enabled: user.enabled ?? true,
      passwordEnc: null,
    };
  }

  const orgIds = new Set(orgs.map((org) => org.id));
  const records: TeamRecord[] = teams.map((team) => ({
    id: team.id,
    icpcId: trimmedOrNull(team.icpc_id),
    name: team.name,
    displayName: trimmedOrNull(team.display_name),
    // Kept raw even when the organisation mirror does not know it: the id is
    // the upstream truth, only the display name is missing.
    orgId: trimmedOrNull(team.organization_id),
    groupIds: [...(team.group_ids ?? [])],
    seat: trimmedOrNull(team.location?.description),
    contestIds: contestIdsByTeam.get(team.id) ?? [],
    members: [...(team.members ?? [])],
  }));

  dirs.orgs.replace(orgs);
  dirs.teams.replace(records);
  dirs.groups.replace(groups);
  // Only a successful read refreshes the mirror; a failure keeps the old names.
  if (contests !== null) {
    dirs.contests.replace(contests.map((contest) => ({ id: contest.id, name: contest.name })));
  }
  if (users !== null) dirs.accounts.replace(accounts);

  return {
    organizations: orgs.length,
    teams: records.length,
    accounts: Object.keys(accounts).length,
    contests: contests?.length ?? 0,
    teamsWithoutOrg: records.filter((r) => r.orgId === null || !orgIds.has(r.orgId)).length,
  };
}