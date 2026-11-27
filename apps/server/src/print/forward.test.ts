import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { loadConfig, type Config } from "../config";
import { TeamDirectory, type TeamRecord } from "../directory/teams";
import type { Manager } from "../managers/store";
import { handlePrintSubmit, PrintLog, type PrintRow } from "./forward";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "print-forward-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const baseCfg = (token: string, forwardUrl: string): Config => ({
  ...loadConfig("/nonexistent/settings.json"),
  jwt: { secret: "print-test-secret", ttlSeconds: 3600 },
  print: { token, forwardUrl },
});

/** Directory world: one team with an organisation and a seat. */
function makeTeams(): TeamDirectory {
  const dir = new TeamDirectory(join(dataDir, "teams.json"));
  const t1: TeamRecord = {
    id: "t1",
    icpcId: "icpc1",
    name: "Team One",
    displayName: null,
    orgId: "o1",
    groupIds: [],
    seat: "A-101",
    contestIds: [],
    members: [],
  };
  dir.replace([t1]);
  return dir;
}

type ForwardCall = { url: string; body: FormData };

/** One org-admin record; `printForwardUrl` defaults to "count only". */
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

/**
 * Minimal app around the handler: createApp's own print wiring is exercised by
 * server.test.ts, while this suite needs to observe `fetchImpl` and the log.
 */
function makeApp(opts: {
  token?: string;
  forwardUrl?: string;
  respond?: () => Response;
  /** Accounts the router sees; empty means every print is uncovered. */
  managers?: Manager[];
  /** Replaces the default stub, e.g. to honour the abort signal or stall. */
  fetchImpl?: typeof fetch;
  /** Test seam for the handler's forward timeout. */
  forwardTimeoutMs?: number;
} = {}): { app: Hono; log: PrintLog; calls: ForwardCall[] } {
  const log = new PrintLog(join(dataDir, "print-log.json"));
  const teams = makeTeams();
  const cfg = baseCfg(opts.token ?? "secret", opts.forwardUrl ?? "");
  const managers = opts.managers ?? [];
  const calls: ForwardCall[] = [];
  const fetchImpl =
    opts.fetchImpl ??
    ((async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body as FormData });
      if (opts.respond) return opts.respond();
      return new Response("ok");
    }) as typeof fetch);

  const app = new Hono();
  app.post("/print", (c) =>
    handlePrintSubmit(c, {
      cfg: () => cfg,
      teams,
      log,
      managers: () => managers,
      fetchImpl,
      forwardTimeoutMs: opts.forwardTimeoutMs,
    }),
  );
  return { app, log, calls };
}

/** Form exactly as script/print.sh posts it. */
function submission(overrides: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.set("teamid", "t1");
  form.set("teamname", "Team One");
  form.set("location", "A-101");
  form.set("original", "main.cpp");
  form.set("file", new File([Buffer.from("int main() { return 0; }")], "main.cpp"));
  for (const [key, value] of Object.entries(overrides)) form.set(key, value);
  return form;
}

const submit = (app: Hono, form: FormData = submission(), token: string | null = "secret") =>
  app.request("/print", {
    method: "POST",
    headers: token === null ? {} : { "org.domjudge.print-token": token },
    body: form,
  });

const row = (overrides: Partial<PrintRow> = {}): PrintRow => ({
  teamId: "t1",
  orgId: "o1",
  teamName: "Team One",
  seat: "A-101",
  filename: "main.cpp",
  at: new Date().toISOString(),
  ip: null,
  forwarded: false,
  ...overrides,
});

test("wrong or missing print token returns 403 and logs nothing", async () => {
  const { app, log } = makeApp();
  expect((await submit(app, submission(), "wrong")).status).toBe(403);
  expect((await submit(app, submission(), null)).status).toBe(403);
  expect(log.list()).toEqual([]);

  // An unconfigured token is closed, never a wildcard.
  const unset = makeApp({ token: "" });
  expect((await submit(unset.app, submission(), "anything")).status).toBe(403);
  expect(unset.log.list()).toEqual([]);
});

test("a submission without a file is refused with 400 and logs nothing", async () => {
  const { app, log } = makeApp();
  const form = submission();
  form.delete("file");
  const res = await submit(app, form);
  expect(res.status).toBe(400);
  expect(log.list()).toEqual([]);
});

test("a submission logs org and seat resolved from teamid", async () => {
  // A successful forward relays the upstream body verbatim, so this stub
  // answers JSON; what the row records is what this test is about.
  const { app, log } = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    respond: () => Response.json({ ok: true }),
  });
  const res = await submit(app);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { ok: boolean }).ok).toBe(true);

  const logged = log.list()[0]!;
  expect(logged).toMatchObject({
    teamId: "t1",
    orgId: "o1",
    seat: "A-101",
    filename: "main.cpp",
    forwarded: true,
  });
  expect(logged.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});

test("without forwardUrl it counts and does not call upstream", async () => {
  const { app, log, calls } = makeApp();
  const res = await submit(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(calls).toEqual([]);
  expect(log.list()[0]!.forwarded).toBe(false);
});

test("the forward is a single manual-redirect POST", async () => {
  const seen: RequestInit[] = [];
  const { app } = makeApp({
    managers: [manager({ username: "college", printForwardUrl: "http://college.test/p" })],
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response("ok");
    }) as typeof fetch,
  });
  await submit(app);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.redirect).toBe("manual");
  expect(seen[0]!.method).toBe("POST");
});

test("a covering manager's address wins over the global default", async () => {
  const { app, log, calls } = makeApp({
    forwardUrl: "http://global.test/print/fallback",
    managers: [manager({ username: "college", printForwardUrl: "http://college.test/print/own" })],
  });
  await submit(app);
  expect(calls.map((call) => call.url)).toEqual(["http://college.test/print/own"]);
  expect(log.list()[0]).toMatchObject({
    forwarded: true,
    route: "manager",
    manager: "college",
    orgId: "o1",
  });
});

test("a covering manager without an address counts and never uses the global default", async () => {
  const { app, log, calls } = makeApp({
    forwardUrl: "http://global.test/print/fallback",
    managers: [manager({ username: "college", printForwardUrl: "" })],
  });
  const res = await submit(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(calls).toEqual([]);
  expect(log.list()[0]).toMatchObject({
    forwarded: false,
    route: "hold",
    manager: "college",
  });
});

test("an uncovered print uses the global default", async () => {
  const { app, log, calls } = makeApp({
    forwardUrl: "http://global.test/print/fallback",
    // Covers another organisation, so this print has no owner.
    managers: [manager({ username: "other", orgIds: ["o2"], printForwardUrl: "http://other.test/p" })],
  });
  await submit(app);
  expect(calls.map((call) => call.url)).toEqual(["http://global.test/print/fallback"]);
  expect(log.list()[0]).toMatchObject({ forwarded: true, route: "default", manager: null });
});

test("a disabled manager and a super never cover an organisation", async () => {
  for (const account of [
    manager({ username: "gone", enabled: false, printForwardUrl: "http://gone.test/p" }),
    manager({ username: "root", role: "super", orgIds: [], printForwardUrl: "http://root.test/p" }),
  ]) {
    const { app, log, calls } = makeApp({
      forwardUrl: "http://global.test/print/fallback",
      managers: [account],
    });
    await submit(app);
    expect(calls.map((call) => call.url)).toEqual(["http://global.test/print/fallback"]);
    expect(log.list().at(-1)).toMatchObject({ route: "default", manager: null });
  }
});

test("two address-carrying managers on one org count only, never guess", async () => {
  const { app, log, calls } = makeApp({
    forwardUrl: "http://global.test/print/fallback",
    managers: [
      manager({ username: "east", printForwardUrl: "http://east.test/p" }),
      manager({ username: "west", printForwardUrl: "http://west.test/p" }),
    ],
  });
  const res = await submit(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(calls).toEqual([]);
  expect(log.list()[0]).toMatchObject({ forwarded: false, route: "conflict", manager: null });
});

test("several covering managers with one address forward to that one", async () => {
  const { app, log, calls } = makeApp({
    managers: [
      manager({ username: "east", printForwardUrl: "" }),
      manager({ username: "west", printForwardUrl: "http://west.test/p" }),
    ],
  });
  await submit(app);
  expect(calls.map((call) => call.url)).toEqual(["http://west.test/p"]);
  expect(log.list()[0]).toMatchObject({ forwarded: true, route: "manager", manager: "west" });
});

test("forwards CodeHandler field names and infers lang from the extension", async () => {
  const { app, calls } = makeApp({ forwardUrl: "http://handler.test/print/secret-route" });
  await submit(app);

  expect(calls.length).toBe(1);
  expect(calls[0]!.url).toBe("http://handler.test/print/secret-route");
  const body = calls[0]!.body;
  expect(body.get("team")).toBe("t1");
  expect(body.get("tname")).toBe("Team One");
  expect(body.get("filename")).toBe("main.cpp");
  expect(body.get("location")).toBe("A-101");
  expect(body.get("lang")).toBe("cpp");
  // No group: the handler applies its own default group.
  expect(body.get("group")).toBeNull();

  const file = body.get("file") as File;
  expect(file).toBeInstanceOf(File);
  expect(file.name).toBe("main.cpp");
  expect(await file.text()).toContain("int main");
});

test("lang comes from the extension; anything unknown is txt", async () => {
  const cases: Array<[string, string]> = [
    ["a.c", "c"],
    ["a.cpp", "cpp"],
    ["a.py", "py"],
    ["a.txt", "txt"],
    ["a.java", "java"],
    ["notes.md", "txt"],
    ["noext", "txt"],
  ];
  for (const [original, lang] of cases) {
    const { app, calls } = makeApp({ forwardUrl: "http://handler.test/print/secret-route" });
    await submit(app, submission({ original }));
    expect(calls[0]!.body.get("lang")).toBe(lang);
  }
});

test("an unknown teamid still counts with a null org", async () => {
  const { app, log } = makeApp();
  await submit(app, submission({ teamid: "ghost" }));
  expect(log.list()[0]).toMatchObject({ teamId: "ghost", orgId: null, seat: null });
});

test("a successful forward relays the upstream plain text and a failed one still says ok", async () => {
  const ok = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    respond: () => new Response("The code has been submitted. Code Print ID: 12#34"),
  });
  const first = await submit(ok.app);
  expect(first.status).toBe(200);
  expect(await first.text()).toContain("Code Print ID: 12#34");
  expect(ok.log.list()[0]!.forwarded).toBe(true);

  // Network failure: counted, canonical { ok: true }, nothing shown to the team.
  const threw = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    respond: () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  const second = await submit(threw.app);
  expect(second.status).toBe(200);
  expect(await second.json()).toEqual({ ok: true });
  // Both harnesses share print-log.json, so the newest row is the assertion.
  expect(threw.log.list().at(-1)!.forwarded).toBe(false);

  // Upstream error status: same treatment.
  const rejected = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    respond: () => new Response("handler exploded", { status: 502 }),
  });
  const third = await submit(rejected.app);
  expect(third.status).toBe(200);
  expect(await third.json()).toEqual({ ok: true });
  expect(rejected.log.list().at(-1)!.forwarded).toBe(false);
});

test("an upstream that never answers is aborted and still counted", async () => {
  // The module default is 60 s, so the handler exposes a test-only override;
  // 25 ms keeps the suite fast while still exercising the real AbortSignal.
  const forwardTimeoutMs = 25;
  let rejection: unknown = "never settled";

  // Accepts the connection and only settles on abort, like a wedged handler.
  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const abort = init?.signal;
      // No signal would mean the promise stays pending forever — which is the
      // old behaviour and makes bun's per-test timeout the thing that fails.
      if (!abort) return;
      abort.addEventListener(
        "abort",
        () => {
          rejection = abort.reason;
          reject(abort.reason);
        },
        { once: true },
      );
    })) as typeof fetch;

  const { app, log } = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    fetchImpl: hanging,
    forwardTimeoutMs,
  });

  const started = Date.now();
  const res = await submit(app);
  expect(Date.now() - started).toBeLessThan(1000);

  // Response contract unchanged: counted, canonical body, nothing relayed.
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });

  // The forward was really rejected through the signal, not left pending.
  expect(rejection).toBeInstanceOf(DOMException);
  expect((rejection as DOMException).name).toBe("TimeoutError");

  expect(log.list().length).toBe(1);
  expect(log.list()[0]!.forwarded).toBe(false);
});

test("a 200 whose body cannot be read is counted, not relayed, and not a 500", async () => {
  const { app, log } = makeApp({
    forwardUrl: "http://handler.test/print/secret-route",
    // `res.ok` is true, but the body stream errors: `res.text()` rejects.
    respond: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("socket closed before the body"));
          },
        }),
      ),
  });

  const res = await submit(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(log.list().length).toBe(1);
  expect(log.list()[0]!.forwarded).toBe(false);
});

test("the log keeps a 5000-row ring buffer", () => {
  const log = new PrintLog(join(dataDir, "print-log.json"));
  log.store.save(Array.from({ length: 5000 }, (_, i) => row({ teamId: `t${i}` })));

  log.append(row({ teamId: "newest" }));

  const rows = log.list();
  expect(rows.length).toBe(5000);
  expect(rows[0]!.teamId).toBe("t1");
  expect(rows[rows.length - 1]!.teamId).toBe("newest");
});