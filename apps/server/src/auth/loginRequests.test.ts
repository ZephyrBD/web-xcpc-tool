import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LoginRequestStore } from "./loginRequests";

describe("LoginRequestStore", () => {
  let dataDir: string;
  let filePath: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "login-req-"));
    filePath = join(dataDir, "login-requests.json");
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const sampleReq = () => ({
    teamId: "t1",
    teamCode: "abcdefgh2345",
    teamName: "Team X",
    ip: "127.0.0.1",
  });

  test("create generates a uuid id and pending status", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create(sampleReq());
    expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(r.status).toBe("pending");
    expect(r.decidedAt).toBeNull();
    expect(r.requestedAt).not.toBe("");
    expect(store.listAll().length).toBe(1);
  });

  test("create writes every new identity field explicitly, nulls included", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create(sampleReq());
    expect(r).toMatchObject({
      teamId: "t1",
      orgId: null,
      orgName: null,
      seat: null,
      accountUsername: null,
    });
  });

  test("create carries org, org name, seat and account when the caller knows them", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create({
      ...sampleReq(),
      orgId: "o1",
      orgName: "清华大学",
      seat: "A-101",
      accountUsername: "team1",
    });
    expect(r).toMatchObject({
      orgId: "o1",
      orgName: "清华大学",
      seat: "A-101",
      accountUsername: "team1",
    });
    expect(store.get(r.id)).toMatchObject({ teamId: "t1", seat: "A-101" });
  });

  test("rows persisted before the rename are read under teamId", () => {
    // A live deployment may still hold rows written as `icpcId`; both keys are
    // accepted on read and the row keeps working for reuse/decision.
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          id: "legacy-1",
          icpcId: "icpc1",
          teamCode: "code",
          teamName: "旧队伍",
          ip: null,
          requestedAt: "2026-01-01T00:00:00.000Z",
          status: "pending",
          decidedAt: null,
        },
      ]),
      "utf8",
    );
    const store = new LoginRequestStore(filePath);
    expect(store.get("legacy-1")?.teamId).toBe("icpc1");
    expect(store.listPending().map((r) => r.teamId)).toEqual(["icpc1"]);
    expect(store.listAll()[0]).toMatchObject({ orgId: null, seat: null, accountUsername: null });
    // deciding a legacy row rewrites it in the current shape
    expect(store.decide("legacy-1", "approved")?.teamId).toBe("icpc1");
    expect(store.get("legacy-1")?.status).toBe("approved");
  });

  test("get returns null for unknown ids", () => {
    const store = new LoginRequestStore(filePath);
    store.create(sampleReq());
    expect(store.get("no-such-id")).toBeNull();
  });

  test("decide only mutates pending requests", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create(sampleReq());
    expect(store.decide(r.id, "approved")?.status).toBe("approved");
    expect(store.decide(r.id, "rejected")).toBeNull();
    expect(store.get(r.id)?.status).toBe("approved");
    expect(store.get(r.id)?.decidedAt).not.toBeNull();
  });

  test("consume only succeeds for approved and claims exactly once", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create(sampleReq());
    // pending requests cannot be claimed
    expect(store.consume(r.id)).toBeNull();
    store.decide(r.id, "approved");
    const consumed = store.consume(r.id);
    expect(consumed?.status).toBe("claimed");
    expect(consumed?.teamId).toBe("t1");
    // approval is valid ONCE — the second claim must fail
    expect(store.consume(r.id)).toBeNull();
  });

  test("listPending filters out decided requests", () => {
    const store = new LoginRequestStore(filePath);
    const a = store.create(sampleReq());
    const b = store.create({ ...sampleReq(), teamId: "t2" });
    store.decide(a.id, "rejected");
    expect(store.listPending().map((r) => r.id)).toEqual([b.id]);
  });

  test("state survives a restart (same path, new store instance)", () => {
    const store = new LoginRequestStore(filePath);
    const r = store.create(sampleReq());
    store.decide(r.id, "approved");

    const reloaded = new LoginRequestStore(filePath);
    expect(reloaded.get(r.id)?.status).toBe("approved");
    expect(reloaded.consume(r.id)?.status).toBe("claimed");
  });
});