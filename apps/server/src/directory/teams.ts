import type { DjTeam } from "../domjudge/client";
import { JsonStore } from "../store/store";

/**
 * One team as the tool needs it: contest-independent, with its organisation,
 * groups, seat and every contest membership. Produced by syncDirectory and
 * persisted to `teams.json`.
 */
export type TeamRecord = {
  /** DOMjudge team id (external id). */
  id: string;
  icpcId: string | null;
  name: string;
  displayName: string | null;
  orgId: string | null;
  groupIds: string[];
  seat: string | null;
  contestIds: string[];
  members: string[];
};

/**
 * Shape gate for a row read back from disk. Before Task 12 `teams.json` held
 * the raw DjTeam payload (id/name/organization_id/group_ids): it has `id` and
 * `name` but no `groupIds`/`contestIds`, so it would otherwise load as a batch
 * of plausible-looking, org-less half-rows. Requiring the arrays plus the
 * identity fields turns such a file into an empty directory, which the next
 * sync rebuilds.
 */
function isTeamRecord(value: unknown): value is TeamRecord {
  if (value === null || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.name === "string" &&
    Array.isArray(row.groupIds) &&
    Array.isArray(row.contestIds) &&
    // `dirRawTeams` reads this unconditionally when refreshing balloons.
    Array.isArray(row.members)
  );
}

export class TeamDirectory {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<TeamRecord[]>;
  /**
   * Loaded snapshot. The team page reads this per row (and a second time for
   * the organisation), so parsing the file on every call would multiply into
   * thousands of reads. `replace` refreshes it; an external file edit stays
   * invisible until the next replace, by design (the sync is authoritative).
   */
  private cached: TeamRecord[] | null = null;

  constructor(filePath: string) {
    this.store = new JsonStore<TeamRecord[]>(filePath, []);
  }

  load(): TeamRecord[] {
    if (this.cached === null) this.cached = this.store.load().filter(isTeamRecord);
    return this.cached;
  }

  /** Full replacement: the sync is authoritative, nothing is merged. */
  replace(rows: TeamRecord[]): void {
    this.store.save(rows);
    this.cached = rows;
  }

  get(teamId: string): TeamRecord | null {
    return this.load().find((t) => t.id === teamId) ?? null;
  }

  orgOf(teamId: string): string | null {
    return this.get(teamId)?.orgId ?? null;
  }

  /**
   * Drops the in-memory snapshot so the next read comes from disk. Only for a
   * store written around the directory (the admin purge calls store.save
   * directly); every normal write goes through `replace`.
   */
  invalidate(): void {
    this.cached = null;
  }
}

/**
 * TeamRecord[] → DjTeam[] adapter for consumers that still speak DOMjudge's
 * raw shape (BalloonService.refresh reads `location.description`). Only the
 * fields those consumers read are carried over; absent values are omitted so
 * the mapped rows keep the historical shape.
 */
export function dirRawTeams(rows: TeamRecord[]): DjTeam[] {
  return rows.map((r) => ({
    id: r.id,
    ...(r.icpcId !== null ? { icpc_id: r.icpcId } : {}),
    name: r.name,
    ...(r.displayName !== null ? { display_name: r.displayName } : {}),
    ...(r.orgId !== null ? { organization_id: r.orgId } : {}),
    ...(r.seat !== null ? { location: { description: r.seat } } : {}),
    ...(r.members.length > 0 ? { members: r.members } : {}),
  }));
}