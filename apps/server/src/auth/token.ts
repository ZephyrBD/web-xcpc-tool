import { sign, verify } from "hono/jwt";

export type TeamTokenPayload = { role: "team"; sub: string; account: string | null };

export async function signTeamToken(
  secret: string,
  ttlSeconds: number,
  sub: string,
  account?: string | null,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign({ role: "team", sub, account: account ?? null, exp: now + ttlSeconds }, secret, "HS256");
}

export async function verifyTeamToken(secret: string, token: string): Promise<TeamTokenPayload | null> {
  try {
    const payload = (await verify(token, secret, "HS256")) as Record<string, unknown>;
    if (payload.role !== "team" || typeof payload.sub !== "string") return null;
    // Cookies outlive deploys: a token minted before the account claim existed
    // (or one carrying a malformed value) still verifies, with account = null.
    const account = typeof payload.account === "string" ? payload.account : null;
    return { role: "team", sub: payload.sub, account };
  } catch {
    return null;
  }
}

export type AdminTokenPayload = { role: "admin"; sub: string };

export async function signAdminToken(secret: string, ttlSeconds: number, sub: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign({ role: "admin", sub, exp: now + ttlSeconds }, secret, "HS256");
}

export async function verifyAdminToken(secret: string, token: string): Promise<AdminTokenPayload | null> {
  try {
    const payload = (await verify(token, secret, "HS256")) as Record<string, unknown>;
    if (payload.role !== "admin" || typeof payload.sub !== "string") return null;
    return { role: "admin", sub: payload.sub };
  } catch {
    return null;
  }
}
