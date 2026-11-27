import { randomUUID } from "node:crypto";
import { JsonStore } from "../store/store";

export type LoginRequestStatus = "pending" | "approved" | "rejected" | "claimed";

export type LoginRequest = {
  id: string;
  /** DOMjudge external team id — the shared key for accounts, gateway and print. */
  teamId: string;
  teamCode: string;
  /** Display name only; it is not an identity key. */
  teamName: string;
  orgId: string | null;
  orgName: string | null;
  seat: string | null;
  /** Set when a specific account was picked; null for window-outside requests. */
  accountUsername: string | null;
  ip: string | null;
  requestedAt: string;
  status: LoginRequestStatus;
  decidedAt: string | null;
};

export type LoginRequestDecision = "approved" | "rejected";

export type NewLoginRequest = {
  teamId: string;
  teamCode: string;
  teamName: string;
  orgId?: string | null;
  orgName?: string | null;
  seat?: string | null;
  accountUsername?: string | null;
  ip: string | null;
};

/**
 * On-disk shape. `login-requests.json` belongs to a live system: rows written
 * before the icpcId → teamId rename still carry `icpcId`, and the org/seat/
 * account fields were added later. Both are accepted on read (`teamId ??
 * icpcId`, missing fields → null) and every row touched by an update is
 * rewritten in the current shape.
 */
type StoredLoginRequest = Omit<
  LoginRequest,
  "teamId" | "orgId" | "orgName" | "seat" | "accountUsername"
> & {
  teamId?: string;
  icpcId?: string;
  orgId?: string | null;
  orgName?: string | null;
  seat?: string | null;
  accountUsername?: string | null;
};

function normalize(row: StoredLoginRequest): LoginRequest {
  return {
    id: row.id,
    teamId: row.teamId ?? row.icpcId ?? "",
    teamCode: row.teamCode,
    teamName: row.teamName,
    orgId: row.orgId ?? null,
    orgName: row.orgName ?? null,
    seat: row.seat ?? null,
    accountUsername: row.accountUsername ?? null,
    ip: row.ip,
    requestedAt: row.requestedAt,
    status: row.status,
    decidedAt: row.decidedAt,
  };
}

/**
 * Approval requests for team logins outside the allowed window. Approval is
 * valid ONCE: an approved request is consumed (status → "claimed") when the
 * team claims its token, so the same request can never log in twice.
 */
export class LoginRequestStore {
  /** Underlying store; exposed for maintenance flows (admin purge). */
  readonly store: JsonStore<StoredLoginRequest[]>;

  constructor(filePath: string) {
    this.store = new JsonStore<StoredLoginRequest[]>(filePath, []);
  }

  create(req: NewLoginRequest): LoginRequest {
    // Every field is written explicitly (nulls included) so a fresh row and a
    // normalized legacy row always have the same shape.
    const request: LoginRequest = {
      id: randomUUID(),
      teamId: req.teamId,
      teamCode: req.teamCode,
      teamName: req.teamName,
      orgId: req.orgId ?? null,
      orgName: req.orgName ?? null,
      seat: req.seat ?? null,
      accountUsername: req.accountUsername ?? null,
      ip: req.ip,
      requestedAt: new Date().toISOString(),
      status: "pending",
      decidedAt: null,
    };
    this.store.update((cur) => [request, ...cur]);
    return request;
  }

  get(id: string): LoginRequest | null {
    const row = this.store.load().find((r) => r.id === id);
    return row ? normalize(row) : null;
  }

  listPending(): LoginRequest[] {
    return this.store
      .load()
      .map(normalize)
      .filter((r) => r.status === "pending");
  }

  listAll(): LoginRequest[] {
    return this.store.load().map(normalize);
  }

  /** Only pending requests can be decided; anything else is left untouched. */
  decide(id: string, decision: LoginRequestDecision): LoginRequest | null {
    // A mutable let (not a definite-assignment const) keeps TS's control-flow
    // analysis able to narrow the callback's assignment when we return it.
    let updated: LoginRequest | null = null;
    this.store.update((cur) =>
      cur.map((raw) => {
        const r = normalize(raw);
        if (r.id !== id || r.status !== "pending") return raw;
        const next: LoginRequest = { ...r, status: decision, decidedAt: new Date().toISOString() };
        updated = next;
        return next;
      }),
    );
    return updated;
  }

  /** Only approved requests can be consumed; the request then becomes "claimed". */
  consume(id: string): LoginRequest | null {
    let consumed: LoginRequest | null = null;
    this.store.update((cur) =>
      cur.map((raw) => {
        const r = normalize(raw);
        if (r.id !== id || r.status !== "approved") return raw;
        const next: LoginRequest = { ...r, status: "claimed" };
        consumed = next;
        return next;
      }),
    );
    return consumed;
  }
}
