import { JsonStore } from "../store/store";

/**
 * One contest as the team page shows it: the id DOMjudge uses (team
 * memberships, the connected contest setting) and the human-readable name.
 * Produced by syncDirectory and persisted to `contests.json`.
 */
export type ContestRecord = {
  id: string;
  name: string;
};

/**
 * Shape gate for a row read back from disk. A hand-edited or foreign file can
 * hold anything: requiring a string `id` and a string `name` drops every row
 * that would otherwise render as "undefined" or pair an id with the wrong name.
 * A file of foreign rows therefore loads as an empty directory, which the next
 * sync rebuilds.
 */
function isContestRecord(value: unknown): value is ContestRecord {
  if (value === null || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && typeof row.name === "string";
}

export class ContestDirectory {
  private readonly store: JsonStore<ContestRecord[]>;
  /**
   * Loaded snapshot. Every team row resolves one name, so parsing the file per
   * lookup would multiply into thousands of reads per page. `replace`
   * refreshes it; an external file edit stays invisible until the next
   * replace, by design (the sync is authoritative).
   */
  private cached: ContestRecord[] | null = null;

  constructor(filePath: string) {
    this.store = new JsonStore<ContestRecord[]>(filePath, []);
  }

  load(): ContestRecord[] {
    if (this.cached === null) {
      // A wrong-shape top-level value (an object, a string) must not throw its
      // way into a page render: treat it like an empty mirror.
      const rows = this.store.load();
      this.cached = Array.isArray(rows) ? rows.filter(isContestRecord) : [];
    }
    return this.cached;
  }

  /** Full replacement: the sync is authoritative, nothing is merged. */
  replace(rows: ContestRecord[]): void {
    this.store.save(rows);
    this.cached = rows;
  }

  get(contestId: string | null): ContestRecord | null {
    if (contestId === null || contestId === "") return null;
    return this.load().find((contest) => contest.id === contestId) ?? null;
  }
}