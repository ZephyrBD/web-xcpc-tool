import { JsonStore } from "../store/store";

export type LoginHistoryEntry = {
  /** DOMjudge external team id — same key as LoginRequest.teamId. */
  teamId: string;
  teamCode: string;
  at: string;
  ip: string | null;
};

/**
 * On-disk shape: `login-history.json` predates the icpcId → teamId rename, so
 * legacy rows still carry `icpcId`. Both keys are accepted on read; new rows
 * are written as `teamId`.
 */
type StoredLoginHistoryEntry = Omit<LoginHistoryEntry, "teamId"> & {
  teamId?: string;
  icpcId?: string;
};

function normalize(row: StoredLoginHistoryEntry): LoginHistoryEntry {
  return {
    teamId: row.teamId ?? row.icpcId ?? "",
    teamCode: row.teamCode,
    at: row.at,
    ip: row.ip,
  };
}

const DEFAULT_CAP = 2000;

/**
 * Append-only login history for successful team-code verifications.
 * Newest entries come first in the file; the cap keeps the JSON from
 * growing without bound (last N entries survive, older ones are dropped).
 */
export class LoginHistoryStore {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<StoredLoginHistoryEntry[]>;
  private readonly cap: number;

  constructor(filePath: string, cap: number = DEFAULT_CAP) {
    this.store = new JsonStore<StoredLoginHistoryEntry[]>(filePath, []);
    this.cap = cap;
  }

  append(entry: LoginHistoryEntry): void {
    this.store.update((cur) => [entry, ...cur].slice(0, this.cap));
  }

  /** Newest first, at most `limit` entries. */
  list(limit = 100): LoginHistoryEntry[] {
    return this.store.load().slice(0, Math.max(0, limit)).map(normalize);
  }
}
