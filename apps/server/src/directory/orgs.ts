import type { DjGroup, DjOrg } from "../domjudge/client";
import { JsonStore } from "../store/store";

// The DOMjudge DTOs live with the rest of the API types; re-exported here so
// directory consumers can import them from one place.
export type { DjGroup, DjOrg } from "../domjudge/client";

/**
 * A full replacement mirror of a named DOMjudge collection (organizations or
 * contest groups). `nameOf` never throws: an unknown id (a team pointing at a
 * deleted/other-contest entry) simply renders no name.
 */
class NamedDirectory<T extends { id: string; name: string }> {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<T[]>;
  /**
   * Loaded snapshot. Rows resolve 2–3 names each, so re-reading the file per
   * lookup would turn one page into thousands of parses. `replace` refreshes
   * it; an external file edit stays invisible until the next replace.
   */
  private cached: T[] | null = null;

  constructor(filePath: string) {
    this.store = new JsonStore<T[]>(filePath, []);
  }

  load(): T[] {
    return (this.cached ??= this.store.load());
  }

  replace(rows: T[]): void {
    this.store.save(rows);
    this.cached = rows;
  }

  nameOf(id: string | null): string | null {
    if (id === null || id === "") return null;
    return this.load().find((row) => row.id === id)?.name ?? null;
  }

  /** Drops the snapshot after a write that bypassed `replace` (admin purge). */
  invalidate(): void {
    this.cached = null;
  }
}

/** Mirrors GET /organizations into `organizations.json` (display only). */
export class OrgDirectory extends NamedDirectory<DjOrg> {}

/** Mirrors the connected contest's groups into `contest-groups.json`. */
export class GroupDirectory extends NamedDirectory<DjGroup> {
  /** Resolved names for a team's group ids, unknown ids dropped. */
  namesOf(ids: string[]): string[] {
    return ids.map((id) => this.nameOf(id)).filter((name): name is string => name !== null);
  }
}