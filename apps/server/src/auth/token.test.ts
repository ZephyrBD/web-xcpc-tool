import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { signAdminToken, signTeamToken, verifyAdminToken, verifyTeamToken } from "./token";

const SECRET = "0123456789abcdef0123456789abcdef";

describe("signTeamToken/verifyTeamToken", () => {
  test("roundtrip carries the account", async () => {
    const token = await signTeamToken(SECRET, 60, "t1", "team1");
    expect(await verifyTeamToken(SECRET, token)).toEqual({
      role: "team",
      sub: "t1",
      account: "team1",
    });
  });

  test("an omitted account is signed as null", async () => {
    const token = await signTeamToken(SECRET, 60, "t1");
    expect(await verifyTeamToken(SECRET, token)).toEqual({ role: "team", sub: "t1", account: null });
  });

  test("a token minted before the account claim existed still verifies (cookie compatibility)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const legacy = await sign({ role: "team", sub: "t1", exp: now + 60 }, SECRET, "HS256");
    expect(await verifyTeamToken(SECRET, legacy)).toEqual({ role: "team", sub: "t1", account: null });
  });

  test("a non-string account claim degrades to null instead of failing", async () => {
    const now = Math.floor(Date.now() / 1000);
    const odd = await sign({ role: "team", sub: "t1", account: 42, exp: now + 60 }, SECRET, "HS256");
    expect(await verifyTeamToken(SECRET, odd)).toEqual({ role: "team", sub: "t1", account: null });
  });

  test("admin token is rejected by the team verifier (role separation)", async () => {
    const token = await signAdminToken(SECRET, 60, "admin");
    expect(await verifyTeamToken(SECRET, token)).toBeNull();
  });

  test("team token is rejected by the admin verifier", async () => {
    const token = await signTeamToken(SECRET, 60, "t1");
    expect(await verifyAdminToken(SECRET, token)).toBeNull();
  });

  test("expired token returns null", async () => {
    const token = await signTeamToken(SECRET, -1, "t1");
    expect(await verifyTeamToken(SECRET, token)).toBeNull();
  });

  test("tampered token returns null", async () => {
    const token = await signTeamToken(SECRET, 60, "t1", "team1");
    const [head, payload] = token.split(".");
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    decoded.sub = "t2";
    const forged = `${head}.${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${token.split(".")[2]}`;
    expect(await verifyTeamToken(SECRET, forged)).toBeNull();
  });

  test("malformed token returns null", async () => {
    expect(await verifyTeamToken(SECRET, "not-a-token")).toBeNull();
    expect(await verifyTeamToken(SECRET, "")).toBeNull();
  });

  test("wrong secret returns null", async () => {
    const token = await signTeamToken(SECRET, 60, "t1");
    expect(await verifyTeamToken("ffffffffffffffffffffffffffffffff", token)).toBeNull();
  });
});