import { describe, expect, test } from "bun:test";
import type { Manager } from "../managers/store";
import {
  MAX_PRINT_FORWARD_URL,
  normalizePrintForwardUrl,
  printForwardConflicts,
  resolvePrintRoute,
} from "./route";

/** One account record; only the routing fields are meaningful here. */
function manager(overrides: Partial<Manager> & Pick<Manager, "username">): Manager {
  return {
    passwordHash: "x",
    role: "org",
    orgIds: ["o1"],
    enabled: true,
    mustChangePassword: false,
    tokenSha256: "x",
    createdAt: new Date(0).toISOString(),
    printForwardUrl: "",
    ...overrides,
  };
}

describe("normalizePrintForwardUrl", () => {
  test("trims a usable http(s) address and keeps empty as empty", () => {
    expect(normalizePrintForwardUrl("  http://handler.test/print/x  ")).toEqual({
      ok: true,
      url: "http://handler.test/print/x",
    });
    expect(normalizePrintForwardUrl("https://handler.test/p")).toEqual({
      ok: true,
      url: "https://handler.test/p",
    });
    expect(normalizePrintForwardUrl("HTTP://handler.test/p")).toEqual({
      ok: true,
      url: "HTTP://handler.test/p",
    });
    expect(normalizePrintForwardUrl("")).toEqual({ ok: true, url: "" });
    expect(normalizePrintForwardUrl("   ")).toEqual({ ok: true, url: "" });
  });

  test("refuses a non-http scheme, a hostless URL and a non-string", () => {
    for (const raw of ["ftp://handler.test/p", "javascript:alert(1)", "http://", "not a url"]) {
      expect(normalizePrintForwardUrl(raw)).toEqual({ ok: false, reason: "invalid" });
    }
    expect(normalizePrintForwardUrl(42)).toEqual({ ok: false, reason: "not-a-string" });
    expect(normalizePrintForwardUrl(null)).toEqual({ ok: false, reason: "not-a-string" });
  });

  test("refuses an over-long address", () => {
    const long = `http://handler.test/${"a".repeat(MAX_PRINT_FORWARD_URL)}`;
    expect(normalizePrintForwardUrl(long)).toEqual({ ok: false, reason: "too-long" });
  });
});

describe("resolvePrintRoute", () => {
  test("no covering manager: the global default accepts the print", () => {
    expect(resolvePrintRoute([], "o1", "http://global.test/p")).toEqual({
      kind: "default",
      url: "http://global.test/p",
    });
    // An unknown team (null org) has no owner either.
    expect(resolvePrintRoute([manager({ username: "east" })], null, "http://global.test/p")).toEqual({
      kind: "default",
      url: "http://global.test/p",
    });
  });

  test("no covering manager and no default: count only", () => {
    expect(resolvePrintRoute([], "o1", "  ")).toEqual({ kind: "none" });
  });

  test("one covering manager with an address owns the print", () => {
    expect(
      resolvePrintRoute(
        [manager({ username: "east", printForwardUrl: "http://east.test/p" })],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "manager", manager: "east", url: "http://east.test/p" });
  });

  test("one covering manager without an address holds it: no global fallback", () => {
    expect(
      resolvePrintRoute([manager({ username: "east" })], "o1", "http://global.test/p"),
    ).toEqual({ kind: "hold", manager: "east" });
  });

  test("several covering managers: the only address wins, two addresses conflict", () => {
    const both = [
      manager({ username: "east", orgIds: ["o1", "o2"] }),
      manager({ username: "west", orgIds: ["o1"] }),
    ];
    expect(resolvePrintRoute(both, "o1", "http://global.test/p")).toEqual({
      kind: "hold",
      manager: null,
    });
    expect(
      resolvePrintRoute(
        [both[0]!, { ...both[1]!, printForwardUrl: "http://west.test/p" }],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "manager", manager: "west", url: "http://west.test/p" });
    expect(
      resolvePrintRoute(
        [{ ...both[0]!, printForwardUrl: "http://east.test/p" }, { ...both[1]!, printForwardUrl: "http://west.test/p" }],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "conflict", managers: ["east", "west"] });
  });

  test("a disabled account and a super cover nothing", () => {
    expect(
      resolvePrintRoute(
        [manager({ username: "gone", enabled: false, printForwardUrl: "http://gone.test/p" })],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "default", url: "http://global.test/p" });
    expect(
      resolvePrintRoute(
        [manager({ username: "root", role: "super", orgIds: [], printForwardUrl: "http://root.test/p" })],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "default", url: "http://global.test/p" });
  });

  test("an organisation outside orgIds does not cover", () => {
    expect(
      resolvePrintRoute(
        [manager({ username: "east", orgIds: ["o2"], printForwardUrl: "http://east.test/p" })],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "default", url: "http://global.test/p" });
  });

  test("a corrupt stored address is treated as empty, never fetched", () => {
    // Only a hand-edited store can hold this; the save path rejects it.
    expect(
      resolvePrintRoute(
        [manager({ username: "east", printForwardUrl: "ftp://east.test/p" })],
        "o1",
        "http://global.test/p",
      ),
    ).toEqual({ kind: "hold", manager: "east" });
    expect(resolvePrintRoute([], "o1", "javascript:alert(1)")).toEqual({ kind: "none" });
  });
});

describe("printForwardConflicts", () => {
  test("two enabled org managers with addresses on one org conflict", () => {
    const east = manager({ username: "east", printForwardUrl: "http://east.test/p" });
    const west = manager({ username: "west", orgIds: ["o1", "o2"], printForwardUrl: "http://west.test/p" });
    expect(printForwardConflicts([east, west], west)).toEqual([{ orgId: "o1", other: "east" }]);
  });

  test("a candidate without an address, or disabled, conflicts with nothing", () => {
    const east = manager({ username: "east", printForwardUrl: "http://east.test/p" });
    expect(printForwardConflicts([east], manager({ username: "west" }))).toEqual([]);
    expect(
      printForwardConflicts([east], manager({ username: "west", enabled: false, printForwardUrl: "http://w/p" })),
    ).toEqual([]);
  });

  test("the other side's address, enabled flag and role all matter", () => {
    const candidate = manager({ username: "west", printForwardUrl: "http://west.test/p" });
    const cases = [
      manager({ username: "east" }),
      manager({ username: "east", enabled: false, printForwardUrl: "http://east.test/p" }),
      manager({ username: "east", role: "super", orgIds: [], printForwardUrl: "http://east.test/p" }),
      // Same rule as routing: a corrupt stored address is not a target.
      manager({ username: "east", printForwardUrl: "ftp://east.test/p" }),
    ];
    for (const other of cases) expect(printForwardConflicts([other], candidate)).toEqual([]);
    // ... and a corrupt candidate cannot conflict either.
    expect(
      printForwardConflicts([manager({ username: "east", printForwardUrl: "http://east.test/p" })], {
        ...candidate,
        printForwardUrl: "not a url",
      }),
    ).toEqual([]);
  });

  test("the candidate itself is skipped and disjoint orgs never conflict", () => {
    const candidate = manager({ username: "west", printForwardUrl: "http://west.test/p" });
    expect(printForwardConflicts([candidate], candidate)).toEqual([]);
    expect(
      printForwardConflicts(
        [manager({ username: "east", orgIds: ["o2"], printForwardUrl: "http://east.test/p" })],
        candidate,
      ),
    ).toEqual([]);
  });
});