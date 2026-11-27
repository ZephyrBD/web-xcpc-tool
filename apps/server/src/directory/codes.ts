import { randomInt } from "node:crypto";
import { JsonStore } from "../store/store";

/** Unambiguous charset for human-typed team codes: no 0/O/1/l/I. */
const CODE_CHARSET = "23456789abcdefghjkmnpqrstuvwxyz";
const CODE_LENGTH = 12;

/**
 * Team login codes, persisted to `team-codes.json` as `teamId -> code`. A code
 * is typed by a human, so the alphabet excludes look-alike characters and the
 * lookup normalises case and surrounding whitespace.
 */
export class TeamCodeStore {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<Record<string, string>>;
  /**
   * Loaded snapshot. The team page reads one code per row; re-parsing the file
   * for each would multiply into hundreds of reads. Any write (`set`, `clear`)
   * refreshes it; an external edit stays invisible until the next write.
   * Returned objects are the internal copies: callers must only read them.
   */
  private cached: Record<string, string> | null = null;

  constructor(filePath: string) {
    this.store = new JsonStore<Record<string, string>>(filePath, {});
  }

  /** Assigned code for a team, or null. */
  get(teamId: string): string | null {
    return this.all()[teamId] ?? null;
  }

  /** True when a code exists for the team (same snapshot as `get`). */
  has(teamId: string): boolean {
    return this.get(teamId) !== null;
  }

  /**
   * Assigns a code to a team. When `code` is omitted a random unambiguous
   * 12-char code is minted and re-rolled until no team holds it; either way an
   * existing code for the team is replaced.
   */
  set(teamId: string, code?: string): string {
    const assigned = code ?? this.generate();
    const next = this.store.update((cur) => ({ ...cur, [teamId]: assigned }));
    this.cached = next;
    return assigned;
  }

  findByCode(code: string): { teamId: string; code: string } | null {
    const wanted = code.trim().toLowerCase();
    if (!wanted) return null;
    for (const [teamId, stored] of Object.entries(this.all())) {
      if (stored.trim().toLowerCase() === wanted) return { teamId, code: stored };
    }
    return null;
  }

  /** Empties the store (writes `{}`, so the purge count stays observable). */
  clear(): void {
    this.store.save({});
    this.cached = {};
  }

  all(): Record<string, string> {
    return (this.cached ??= this.store.load());
  }

  /** Drops the snapshot after a write that bypassed `set`/`clear` (admin purge). */
  invalidate(): void {
    this.cached = null;
  }

  private generate(): string {
    for (;;) {
      let code = "";
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_CHARSET[randomInt(CODE_CHARSET.length)];
      if (!this.findByCode(code)) return code;
    }
  }
}