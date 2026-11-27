import { describe, expect, test } from "bun:test";
import { loadConfig, type Config } from "../config";
import type { Manager } from "../managers/store";
import { downstreamConfig, eventInScope, inScope, teamInScope, visibleOrgIds } from "./scope";

/** A stored manager shape; scope.ts only reads role/orgIds/username. */
function managerOf(role: Manager["role"], orgIds: string[] = []): Manager {
  return {
    username: role === "super" ? "admin" : "orgman",
    passwordHash: "$2a$10$not-a-real-hash",
    role,
    orgIds,
    enabled: true,
    mustChangePassword: false,
    tokenSha256: "0".repeat(64),
    createdAt: new Date(0).toISOString(),
    printForwardUrl: "",
  };
}

const superAdmin = () => managerOf("super");
const orgAdmin = (orgIds: string[]) => managerOf("org", orgIds);

const makeCfg = (): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "scope-test-secret", ttlSeconds: 3600 },
  domjudge: {
    baseUrl: "https://dj.internal.example",
    adminUser: "djadmin",
    adminPassword: "dj-admin-secret",
    timeoutSeconds: 5,
  },
  balloon: { contestId: "c1", pollIntervalSeconds: 30 },
});

describe("organisation scope", () => {
  test("a super admin has no org restriction", () => {
    expect(visibleOrgIds(superAdmin())).toBeNull();
    expect(inScope(superAdmin(), "o1")).toBe(true);
    expect(inScope(superAdmin(), null)).toBe(true);
  });

  test("an org admin only sees its own orgs, and null-org rows never", () => {
    const m = orgAdmin(["o1"]);
    expect(visibleOrgIds(m)).toEqual(["o1"]);
    expect(inScope(m, "o1")).toBe(true);
    expect(inScope(m, "o2")).toBe(false);
    expect(inScope(m, null)).toBe(false);
    expect(inScope(superAdmin(), null)).toBe(true);
  });

  test("an org admin bound to several orgs sees each of them", () => {
    const m = orgAdmin(["o1", "o2"]);
    expect(inScope(m, "o1")).toBe(true);
    expect(inScope(m, "o2")).toBe(true);
    expect(inScope(m, "o3")).toBe(false);
  });

  test("an org admin with no organisations sees nothing at all", () => {
    const m = orgAdmin([]);
    expect(visibleOrgIds(m)).toEqual([]);
    expect(inScope(m, "o1")).toBe(false);
    expect(inScope(m, null)).toBe(false);
  });

  test("the visible list is a copy: a caller cannot widen the stored account", () => {
    const m = orgAdmin(["o1"]);
    visibleOrgIds(m)!.push("o2");
    expect(m.orgIds).toEqual(["o1"]);
    expect(inScope(m, "o2")).toBe(false);
  });
});

describe("team-keyed scope and the shared SSE channel", () => {
  /** `t1`→`o1`, `t2`→`o2`; everything else is unknown to the directory. */
  const orgOf = (teamId: string): string | null => ({ t1: "o1", t2: "o2" })[teamId] ?? null;

  test("teamInScope is the row-level form of the teamId hop", () => {
    const m = orgAdmin(["o1"]);
    expect(teamInScope(m, orgOf, "t1")).toBe(true);
    expect(teamInScope(m, orgOf, "t2")).toBe(false);
    // Unknown team, absent teamId and a legacy row: no org, so super-only.
    expect(teamInScope(m, orgOf, "gone")).toBe(false);
    expect(teamInScope(m, orgOf, null)).toBe(false);
    expect(teamInScope(m, orgOf, undefined)).toBe(false);
    expect(teamInScope(superAdmin(), orgOf, null)).toBe(true);
  });

  test("an SSE frame carrying orgId is scoped directly", () => {
    const m = orgAdmin(["o1"]);
    expect(eventInScope(m, { orgId: "o1" }, orgOf)).toBe(true);
    expect(eventInScope(m, { orgId: "o2" }, orgOf)).toBe(false);
    expect(eventInScope(m, { orgId: null }, orgOf)).toBe(false);
    expect(eventInScope(superAdmin(), { orgId: "o2" }, orgOf)).toBe(true);
  });

  test("a balloon frame takes the teamId hop and an unknown team is super-only", () => {
    const m = orgAdmin(["o1"]);
    expect(eventInScope(m, { teamId: "t1" }, orgOf)).toBe(true);
    expect(eventInScope(m, { teamId: "t2" }, orgOf)).toBe(false);
    expect(eventInScope(m, { teamId: "gone" }, orgOf)).toBe(false);
    expect(eventInScope(superAdmin(), { teamId: "gone" }, orgOf)).toBe(true);
  });

  test("a frame that cannot be attributed is dropped for an org admin and kept for a super admin", () => {
    // Fail closed: a future event shape must be declared before an org admin
    // sees it, never leak because the filter did not recognise it.
    const unattributable: unknown[] = [
      {},
      { foo: "bar" },
      null,
      undefined,
      "text",
      { orgId: 42 },
      { teamId: null },
      { teamId: 7 },
    ];
    for (const payload of unattributable) {
      expect(eventInScope(orgAdmin(["o1"]), payload, orgOf)).toBe(false);
      expect(eventInScope(superAdmin(), payload, orgOf)).toBe(true);
    }
  });
});

describe("downstreamConfig", () => {
  test("the server base carries the manager name but never a token", () => {
    const { server } = downstreamConfig(orgAdmin(["o1"]), makeCfg(), "http://host:8080");
    expect(server).toBe("http://host:8080/wxt/orgman/");
  });

  test("the yaml is a paste-ready template with token placeholders, base URL and contest id", () => {
    const { yaml } = downstreamConfig(orgAdmin(["o1"]), makeCfg(), "http://host:8080");
    expect(yaml).toContain("server: http://host:8080/wxt/orgman/<识别Token>/");
    expect(yaml).toContain("token: <识别Token>");
    expect(yaml).toContain("contestId: c1");
    // The plaintext token is never recoverable; only its sha256 is stored.
    expect(yaml).not.toMatch(/[23456789abcdefghjkmnpqrstuvwxyz]{32}/);
  });

  test("an unset contest id becomes a visible placeholder, not an empty value", () => {
    const cfg = { ...makeCfg(), balloon: { contestId: "", pollIntervalSeconds: 30 } };
    expect(downstreamConfig(superAdmin(), cfg, "https://contest.example.com").yaml).toContain("contestId: <比赛ID>");
  });

  test("a trailing slash on the origin never doubles", () => {
    const { server, yaml } = downstreamConfig(superAdmin(), makeCfg(), "https://contest.example.com/");
    expect(server).toBe("https://contest.example.com/wxt/admin/");
    expect(yaml).not.toContain("//wxt");
  });

  test("no DOMjudge credential or upstream address reaches the template", () => {
    const cfg = makeCfg();
    const { server, yaml } = downstreamConfig(superAdmin(), cfg, "http://host");
    expect(server).not.toContain(cfg.domjudge.adminPassword);
    expect(yaml).not.toContain(cfg.domjudge.adminPassword);
    expect(yaml).not.toContain(cfg.domjudge.adminUser);
    expect(yaml).not.toContain(cfg.domjudge.baseUrl);
  });
});
