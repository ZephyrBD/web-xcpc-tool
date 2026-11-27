import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { hashSync } from "bcryptjs";
import { JsonStore } from "../store/store";

export type ManagerRole = "super" | "org";

/**
 * A management account. `passwordHash` is a bcrypt hash; `tokenSha256` is the
 * sha256 hex digest of the plaintext gateway token, which is shown only once
 * (on create / reset) and never stored.
 */
export type Manager = {
  username: string;
  passwordHash: string;
  role: ManagerRole;
  orgIds: string[];
  enabled: boolean;
  mustChangePassword: boolean;
  tokenSha256: string;
  createdAt: string;
  /**
   * This manager's CodeHandler address for prints from its organisations; empty
   * means "count only, never use the global fallback". Meaningless (and forced
   * empty) for a super, who covers no organisation.
   */
  printForwardUrl: string;
};

/** Stored records may predate a field; read paths fill the defaults in. */
function normalizeManager(raw: Manager): Manager {
  return {
    ...raw,
    printForwardUrl: typeof raw.printForwardUrl === "string" ? raw.printForwardUrl : "",
  };
}

/** Lowercase only, 2–32 chars; the first char must be alphanumeric. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * Segment names owned by the gateway routes, so an account may never shadow
 * them. `admin` is deliberately absent — it is a valid username (the default
 * super admin uses it).
 */
const RESERVED_NAMES = new Set(["public", "manage", "print", "health"]);

/** Shortest accepted password; exported so the password API can pre-check it. */
export const MIN_PASSWORD_LENGTH = 6;

/** Unambiguous charset for URL-embedded tokens: no 0/O/1/l/I. */
const TOKEN_CHARSET = "23456789abcdefghjkmnpqrstuvwxyz";
const TOKEN_LENGTH = 32;

/** True when `name` is a legal, non-reserved account name. */
export function isValidManagerName(name: string): boolean {
  return NAME_PATTERN.test(name) && !RESERVED_NAMES.has(name);
}

/** 32 unambiguous characters, suitable for embedding in a URL path segment. */
export function generateToken(): string {
  let token = "";
  for (let i = 0; i < TOKEN_LENGTH; i++) token += TOKEN_CHARSET[randomInt(TOKEN_CHARSET.length)];
  return token;
}

/** sha256 hex of the plaintext token — the only form that is persisted. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Dedupes while preserving the caller's order. */
function normalizeOrgIds(orgIds: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of orgIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Length-checked hex comparison; avoids leaking a match position. */
function tokenDigestMatches(candidate: string, stored: string): boolean {
  if (!stored || candidate.length !== stored.length) return false;
  return timingSafeEqual(Buffer.from(candidate, "utf8"), Buffer.from(stored, "utf8"));
}

/**
 * Management accounts, keyed by username in `managers.json`. `get`/`list` read
 * the file on every call, so another process (or a test) writing the file is
 * picked up without a restart.
 */
export class ManagerStore {
  private readonly store: JsonStore<Record<string, Manager>>;

  constructor(filePath: string) {
    this.store = new JsonStore<Record<string, Manager>>(filePath, {});
  }

  private all(): Record<string, Manager> {
    return this.store.load();
  }

  /** Insertion order, which the JSON file preserves across reloads. */
  list(): Manager[] {
    return Object.values(this.all()).map(normalizeManager);
  }

  /** Case-sensitive exact match; null when absent. */
  get(username: string): Manager | null {
    const all = this.all();
    return Object.hasOwn(all, username) ? normalizeManager(all[username]!) : null;
  }

  /** True when at least one super admin exists (enabled or not). */
  hasSuper(): boolean {
    return this.list().some((m) => m.role === "super");
  }

  /**
   * Validation order is fixed: `exists` first, then `bad-name`, then
   * `weak-password` — a duplicate `admin` reports `exists`, not `bad-name`.
   * The returned `token` is the only time the plaintext is available.
   */
  create(input: {
    username: string;
    password: string;
    role: ManagerRole;
    orgIds: string[];
  }): { ok: true; manager: Manager; token: string } | { ok: false; reason: "exists" | "bad-name" | "weak-password" } {
    if (this.get(input.username)) return { ok: false, reason: "exists" };
    if (!isValidManagerName(input.username)) return { ok: false, reason: "bad-name" };
    if (input.password.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: "weak-password" };
    const token = this.uniqueToken();
    const manager: Manager = {
      username: input.username,
      passwordHash: hashSync(input.password, 10),
      role: input.role,
      orgIds: normalizeOrgIds(input.orgIds),
      enabled: true,
      mustChangePassword: false,
      tokenSha256: hashToken(token),
      createdAt: new Date().toISOString(),
      printForwardUrl: "",
    };
    this.store.update((cur) => ({ ...cur, [manager.username]: manager }));
    return { ok: true, manager, token };
  }

  /**
   * Applies a partial patch and returns the stored record, or null when the
   * username is unknown. The name itself never changes. A `password` shorter
   * than the minimum is ignored rather than stored: callers validate first,
   * and keeping the old hash is the safe outcome for a bypassed caller.
   *
   * Anti-lockout, mirroring `remove`'s last-super rule: a patch that would
   * disable the only enabled super admin is refused and returns null. The
   * store re-reads the file inside this call, so two interleaved disables
   * (A disables B while B disables A) still cannot leave zero enabled supers —
   * the second write sees the first and is refused. Callers that already know
   * the username exists can read null as that refusal.
   *
   * `mustChangePassword` is opt-in per call and is applied verbatim. Only
   * `changeOwnPassword` clears it (the one place an account proves it knows
   * the bootstrap password); a super admin resetting someone else's password
   * must leave it untouched, so the flag is never derived from `password`.
   */
  update(
    username: string,
    patch: {
      password?: string;
      orgIds?: string[];
      enabled?: boolean;
      mustChangePassword?: boolean;
      printForwardUrl?: string;
    },
  ): Manager | null {
    const current = this.get(username);
    if (!current) return null;
    if (patch.enabled === false && current.enabled && current.role === "super") {
      const enabledSupers = this.list().filter((m) => m.role === "super" && m.enabled).length;
      if (enabledSupers <= 1) return null;
    }
    const next: Manager = {
      ...current,
      ...(patch.orgIds !== undefined ? { orgIds: normalizeOrgIds(patch.orgIds) } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.mustChangePassword !== undefined ? { mustChangePassword: patch.mustChangePassword } : {}),
      ...(patch.printForwardUrl !== undefined ? { printForwardUrl: patch.printForwardUrl } : {}),
      ...(patch.password !== undefined && patch.password.length >= MIN_PASSWORD_LENGTH
        ? { passwordHash: hashSync(patch.password, 10) }
        : {}),
    };
    this.store.update((cur) => ({ ...cur, [username]: next }));
    return next;
  }

  /** Refuses to delete the last remaining super admin. */
  remove(username: string): boolean {
    const current = this.get(username);
    if (!current) return false;
    const supers = this.list().filter((m) => m.role === "super").length;
    if (current.role === "super" && supers <= 1) return false;
    this.store.update((cur) => {
      const next = { ...cur };
      delete next[username];
      return next;
    });
    return true;
  }

  /**
   * Replaces the manager's gateway token; the previous plaintext stops working
   * immediately. Returns null for an unknown manager.
   */
  resetToken(username: string): { token: string; tokenSha256: string } | null {
    const current = this.get(username);
    if (!current) return null;
    const token = this.uniqueToken();
    const tokenSha256 = hashToken(token);
    this.store.update((cur) => ({ ...cur, [username]: { ...cur[username]!, tokenSha256 } }));
    return { token, tokenSha256 };
  }

  /** Enabled manager whose stored digest matches; null for unknown/stale/disabled. */
  findByToken(token: string): Manager | null {
    if (!token) return null;
    const candidate = hashToken(token);
    for (const manager of this.list()) {
      if (!tokenDigestMatches(candidate, manager.tokenSha256)) continue;
      return manager.enabled ? manager : null;
    }
    return null;
  }

  /**
   * Creates `admin`/`admin` (super, must change password) only when the store
   * is empty. The generated token's plaintext is intentionally discarded —
   * the operator resets it from the UI after the first login.
   */
  bootstrapDefault(): void {
    if (this.list().length > 0) return;
    const admin: Manager = {
      username: "admin",
      passwordHash: hashSync("admin", 10),
      role: "super",
      orgIds: [],
      enabled: true,
      mustChangePassword: true,
      tokenSha256: hashToken(this.uniqueToken()),
      createdAt: new Date().toISOString(),
      printForwardUrl: "",
    };
    this.store.save({ [admin.username]: admin });
  }

  /** Token whose digest is not already assigned to another manager. */
  private uniqueToken(): string {
    const used = new Set(this.list().map((m) => m.tokenSha256));
    for (;;) {
      const token = generateToken();
      if (!used.has(hashToken(token))) return token;
    }
  }
}