import type { SecretBox } from "../store/secretbox";
import { JsonStore } from "../store/store";

/** One DOMjudge user account attached to a team. */
export type TeamAccount = {
  username: string;
  userId: string;
  roles: string[];
  enabled: boolean;
  /** Only passwords this tool set; null when DOMjudge owns it. Encrypted by SecretBox. */
  passwordEnc: string | null;
};

/** Separator for the composite key; neither a team id nor a username contains NUL. */
const SEP = "\u0000";

/** Key of one account row: team id + NUL + username. */
export function accountKey(teamId: string, username: string): string {
  return `${teamId}${SEP}${username}`;
}

const keyOf = (teamId: string, username: string): string => accountKey(teamId, username);

/**
 * Accounts grouped per team. Several accounts may belong to one team (real
 * deployments keep a backup login plus a jury account), so the store is keyed
 * by team id *and* username rather than by team id alone.
 */
export class AccountDirectory {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<Record<string, TeamAccount>>;
  private readonly box: SecretBox;

  constructor(filePath: string, secretBox: SecretBox) {
    this.store = new JsonStore<Record<string, TeamAccount>>(filePath, {});
    this.box = secretBox;
  }

  /**
   * Full replacement from a sync. Accounts are upstream truth, but
   * `passwordEnc` is not: it only ever exists here, so a previously stored
   * password survives a re-sync under the same team/username key.
   */
  replace(map: Record<string, TeamAccount>): void {
    const prev = this.store.load();
    const next: Record<string, TeamAccount> = {};
    for (const [key, account] of Object.entries(map)) {
      next[key] = { ...account, passwordEnc: account.passwordEnc ?? prev[key]?.passwordEnc ?? null };
    }
    this.store.save(next);
  }

  /**
   * Every account keyed by `teamId\u0000username`. This is the stored object
   * itself: callers may read it, never mutate it (a change goes through
   * `replace`/`setPassword`).
   */
  all(): Record<string, TeamAccount> {
    return this.store.load();
  }

  byTeam(teamId: string): TeamAccount[] {
    const prefix = `${teamId}${SEP}`;
    return Object.entries(this.all())
      .filter(([key]) => key.startsWith(prefix))
      .map(([, account]) => account);
  }

  /**
   * Stores the encrypted password for an account this tool just set upstream.
   * A key the directory does not know is a no-op: an orphan password would be
   * unreadable by every consumer and would only keep a secret around.
   */
  setPassword(teamId: string, username: string, plain: string): void {
    const key = keyOf(teamId, username);
    this.store.update((cur) => {
      const prev = cur[key];
      if (!prev) return cur;
      return { ...cur, [key]: { ...prev, passwordEnc: this.box.encrypt(plain) } };
    });
  }

  passwordOf(teamId: string, username: string): string | null {
    const payload = this.all()[keyOf(teamId, username)]?.passwordEnc;
    return payload ? this.box.decrypt(payload) : null;
  }

  /**
   * True when this tool stored a password for the account. Reads the encrypted
   * payload only — a page listing accounts must not decrypt one per row.
   */
  hasPassword(teamId: string, username: string): boolean {
    return Boolean(this.all()[keyOf(teamId, username)]?.passwordEnc);
  }

  /** First account whose roles are non-empty and exclusively "team". */
  firstTeamRole(teamId: string): TeamAccount | null {
    return (
      this.byTeam(teamId).find(
        (account) => account.roles.length > 0 && account.roles.every((role) => role === "team"),
      ) ?? null
    );
  }
}