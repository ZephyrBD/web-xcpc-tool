import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ADMIN_ASSET_NAMES, assetPathOf, serveAdminAsset } from "./assets";
import { SHELL_PAGES, type ShellPage } from "./shell";

/**
 * The islands are plain browser JavaScript, so `tsc` never sees them (no
 * allowJs). Parsing each registered file is the only guard against a syntax
 * error that would silently break a page in the browser.
 */
const ISLANDS = ADMIN_ASSET_NAMES.filter((n) => n.startsWith("islands/"));

/**
 * Pages whose island ships with a later task (13–14). An entry is a promise
 * that the island does not exist yet, and the gate below asserts exactly that:
 * the moment the file is added to the whitelist the entry fails, forcing the
 * task that ships the page to delete it. Without that direction the list could
 * linger while the page loads a script that was never registered — an empty
 * page with every test green.
 */
const PENDING_ISLANDS: readonly ShellPage[] = [];

describe("admin islands", () => {
  for (const name of ISLANDS) {
    test(`${name} parses as javascript`, () => {
      const file = assetPathOf(name);
      expect(file).not.toBeNull();
      expect(() => new Function(readFileSync(file!, "utf8"))).not.toThrow();
    });

    test(`${name} is served with a javascript content type`, () => {
      const res = serveAdminAsset(name);
      expect(res?.status).toBe(200);
      expect(res?.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    });
  }

  test("every shell page has its island registered, or is explicitly pending", () => {
    // The shell links `islands/${page}.js` for whatever page it renders; a page
    // missing from the whitelist would 404 that script and ship a dead page.
    for (const page of SHELL_PAGES) {
      const name = `islands/${page}.js`;
      if (PENDING_ISLANDS.includes(page)) {
        expect(ADMIN_ASSET_NAMES).not.toContain(name);
      } else {
        expect(ADMIN_ASSET_NAMES).toContain(name);
      }
    }
  });

  test("the pending list only names pages the shell actually has", () => {
    for (const page of PENDING_ISLANDS) expect(SHELL_PAGES).toContain(page);
  });
});

type IslandOptions = {
  data: () => Record<string, unknown>;
  methods: Record<string, (this: Record<string, unknown>, ...args: unknown[]) => unknown>;
};

/**
 * Evaluate an island with stubbed browser globals and hand back the options
 * object it passed to `Vue.createApp`. Components are only reachable through
 * the options, so this is how a plain browser script gets unit tests without a
 * headless browser or a bundler (the island is copied as-is, not compiled).
 */
function evaluateIsland(name: string): IslandOptions {
  const captured: { options: IslandOptions | null } = { options: null };
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = {
    document: globals.document,
    Vue: globals.Vue,
    ElementPlus: globals.ElementPlus,
    ElementPlusLocaleZhCn: globals.ElementPlusLocaleZhCn,
    ElMessageBox: globals.ElMessageBox,
    ElMessage: globals.ElMessage,
    fetch: globals.fetch,
    navigator: globals.navigator,
    window: globals.window,
  };
  globals.document = { getElementById: () => ({ textContent: "{}" }) };
  globals.Vue = {
    createApp: (options: IslandOptions) => {
      captured.options = options;
      return { use: () => undefined, mount: () => undefined };
    },
  };
  globals.ElementPlus = {};
  globals.ElementPlusLocaleZhCn = {};
  globals.ElMessageBox = { confirm: () => Promise.reject("cancel") };
  globals.ElMessage = { success: () => undefined, warning: () => undefined };
  try {
    const file = assetPathOf(name);
    if (file === null) throw new Error(`${name} is not registered`);
    new Function(readFileSync(file, "utf8"))();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
  const options = captured.options;
  if (!options) throw new Error(`${name} did not register a Vue app`);
  return options;
}

/**
 * The component instance a browser would give the island: data plus every
 * method bound to `this`, which is all its methods touch.
 */
function instanceOf(options: IslandOptions): Record<string, unknown> {
  const instance: Record<string, unknown> = { ...options.data() };
  for (const [name, method] of Object.entries(options.methods)) {
    instance[name] = method.bind(instance);
  }
  return instance;
}

/** Confirm/message globals a method touches at call time, restored after it. */
function withBrowserGlobals<T>(run: () => T): T {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { ElMessageBox: globals.ElMessageBox, ElMessage: globals.ElMessage };
  globals.ElMessageBox = { confirm: () => Promise.reject("cancel") };
  globals.ElMessage = { success: () => undefined, warning: () => undefined };
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
}

type PendingFetch = {
  url: string;
  /** Answers the parked request with a 200 JSON body. */
  resolve: (body: unknown) => void;
  /** Rejects the parked request (a network/HTTP failure, like requestJson). */
  fail: (err: Error) => void;
};

/**
 * fetch that parks every call until the test resolves it, which is the only way
 * to reproduce an answer that lands after the dialog that asked has closed.
 */
function stubFetch(): { pending: PendingFetch[]; restore: () => void } {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = globals.fetch;
  const pending: PendingFetch[] = [];
  globals.fetch = (url: string) =>
    new Promise((resolve: (value: Response) => void, reject: (reason: unknown) => void) => {
      pending.push({
        url: String(url),
        resolve: (body: unknown) =>
          resolve(
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        fail: (err: Error) => reject(err),
      });
    });
  return {
    pending,
    restore: () => {
      if (saved === undefined) delete globals.fetch;
      else globals.fetch = saved;
    },
  };
}

/** requestJson resolves through json() → then, so one macrotask is enough. */
const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

/** Installs the globals the managers island touches; returns the restore call. */
function installManagerGlobals(stubs: {
  box?: {
    alert?: (...args: unknown[]) => Promise<unknown>;
    confirm?: (...args: unknown[]) => Promise<unknown>;
    prompt?: (...args: unknown[]) => Promise<unknown>;
  };
  origin?: string;
  /** "none" mimics any plain-HTTP origin; "reject" a denied write. */
  clipboard?: "ok" | "none" | "reject";
}): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = {
    ElMessageBox: globals.ElMessageBox,
    ElMessage: globals.ElMessage,
    location: globals.location,
    navigator: globals.navigator,
  };
  globals.ElMessageBox = stubs.box ?? { confirm: () => Promise.reject("cancel") };
  globals.ElMessage = { success: () => undefined, warning: () => undefined };
  globals.location = { origin: stubs.origin ?? "https://ct.example" };
  const clipboard = stubs.clipboard ?? "ok";
  globals.navigator =
    clipboard === "none"
      ? {}
      : {
          clipboard: {
            writeText: clipboard === "reject" ? () => Promise.reject(new Error("blocked")) : () => Promise.resolve(),
          },
        };
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  };
}

describe("managers island", () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    username: "ops1",
    role: "org",
    orgIds: ["o1"],
    orgNames: ["组织一"],
    enabled: true,
    mustChangePassword: false,
    createdAt: "2026-11-27T09:00:00.000Z",
    hasToken: true,
    ...overrides,
  });

  test("creating a manager opens the token dialog and only closing it clears the value", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    // The token display must be the inline dialog, never a MessageBox that
    // closes itself before the user can copy.
    const restore = installManagerGlobals({
      box: {
        alert: () => {
          throw new Error("the token must not be shown in a MessageBox");
        },
      },
    });
    try {
      (state.openCreate as () => void)();
      state.createDialog = {
        ...(state.createDialog as Record<string, unknown>),
        username: "ops1",
        password: "ops1-pass",
        role: "org",
        orgIds: [],
      };
      (state.submitCreate as () => void)();
      expect(fetches.pending).toHaveLength(1);
      fetches.pending[0].resolve({ manager: row(), token: "tok-123abc" });
      await flush();

      // The one-time dialog carries the plaintext and a client-built full URL.
      expect(state.tokenDialog).toMatchObject({
        visible: true,
        title: "管理员已创建",
        username: "ops1",
        token: "tok-123abc",
        url: "https://ct.example/wxt/ops1/tok-123abc/",
        copyHint: "",
      });
      expect((state.createDialog as { visible: boolean }).visible).toBe(false);

      // Copying succeeds without closing anything.
      state.$refs = { tokenInput: { select: () => undefined }, urlInput: { select: () => undefined } };
      (state.copyToken as () => void)();
      await flush();
      expect(state.tokenDialog).toMatchObject({ visible: true, token: "tok-123abc", copyHint: "已复制到剪贴板" });

      // Only the user closing the dialog drops the plaintext.
      (state.closeTokenDialog as () => void)();
      expect(state.tokenDialog).toEqual({
        visible: false,
        title: "",
        username: "",
        token: "",
        url: "",
        copyHint: "",
      });
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("without a Clipboard API the token stays visible and the field is selected", () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const selected: string[] = [];
    const restore = installManagerGlobals({ clipboard: "none" });
    try {
      (state.showTokenOnce as (u: string, t: string, k: string) => void)("ops1", "tok-manual", "reset");
      state.$refs = {
        tokenInput: { select: () => selected.push("tokenInput") },
        urlInput: { select: () => selected.push("urlInput") },
      };

      (state.copyToken as () => void)();

      // The one copy path available on plain HTTP: select + Ctrl+C, no close.
      expect(selected).toEqual(["tokenInput"]);
      expect(state.tokenDialog).toMatchObject({
        visible: true,
        token: "tok-manual",
        copyHint: "已选中，请按 Ctrl+C 复制",
      });

      (state.copyUrl as () => void)();
      expect(selected).toEqual(["tokenInput", "urlInput"]);
      expect((state.tokenDialog as { visible: boolean }).visible).toBe(true);
    } finally {
      restore();
    }
  });

  test("a rejected clipboard write falls back to selection instead of closing", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const selected: string[] = [];
    const restore = installManagerGlobals({ clipboard: "reject" });
    try {
      (state.showTokenOnce as (u: string, t: string, k: string) => void)("ops1", "tok-manual", "reset");
      state.$refs = { tokenInput: { select: () => selected.push("tokenInput") } };

      (state.copyToken as () => void)();
      await flush();

      expect(selected).toEqual(["tokenInput"]);
      expect(state.tokenDialog).toMatchObject({
        visible: true,
        token: "tok-manual",
        copyHint: "已选中，请按 Ctrl+C 复制",
      });
    } finally {
      restore();
    }
  });

  test("a create answer that lands after the dialog closed shows no token", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.openCreate as () => void)();
      state.createDialog = {
        ...(state.createDialog as Record<string, unknown>),
        username: "ops1",
        password: "ops1-pass",
        role: "org",
      };
      (state.submitCreate as () => void)();
      (state.closeCreate as () => void)();
      fetches.pending[0].resolve({ manager: row(), token: "late-token" });
      await flush();

      expect(state.tokenDialog).toEqual({
        visible: false,
        title: "",
        username: "",
        token: "",
        url: "",
        copyHint: "",
      });
      // The account exists, so the reload must not be the only trace: say that
      // the one-time token was missed and where to get it.
      expect(state.notice).toBe("账号已创建，但识别 Token 未显示，请在详情中重置以查看");
      expect(state.noticeType).toBe("warning");
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("a reset answer for another manager is discarded and reported", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    const restore = installManagerGlobals({ box: { confirm: () => Promise.resolve("confirm") } });
    try {
      (state.openDetail as (row: unknown) => void)(row({ username: "ops1" }));
      (state.resetToken as (row: unknown) => void)(row({ username: "ops1" }));
      await flush();
      expect(fetches.pending).toHaveLength(1);

      // Close A and open B before A's reset lands.
      (state.closeDetail as () => void)();
      (state.openDetail as (row: unknown) => void)(row({ username: "ops2" }));
      fetches.pending[0].resolve({ token: "late-token" });
      await flush();

      expect(state.tokenDialog).toEqual({
        visible: false,
        title: "",
        username: "",
        token: "",
        url: "",
        copyHint: "",
      });
      expect((state.detail as { manager: { username: string } }).manager.username).toBe("ops2");
      // The rotation did happen; silence would strand the admin with a dead URL.
      expect(state.notice).toContain("识别 Token 已重置但未显示");
      expect(state.noticeType).toBe("warning");
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("a reset answer for the dialog still open shows the token", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    const restore = installManagerGlobals({ box: { confirm: () => Promise.resolve("confirm") } });
    try {
      (state.openDetail as (row: unknown) => void)(row());
      (state.resetToken as (row: unknown) => void)(row());
      await flush();
      fetches.pending[0].resolve({ token: "tok-reset" });
      await flush();

      expect(state.tokenDialog).toMatchObject({
        visible: true,
        title: "识别 Token 已重置",
        username: "ops1",
        token: "tok-reset",
        url: "https://ct.example/wxt/ops1/tok-reset/",
      });
      expect(state.notice).toBe("");
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("choosing the super role discards any selected orgs", () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);

    (state.openCreate as () => void)();
    state.createDialog = {
      ...(state.createDialog as Record<string, unknown>),
      role: "org",
      orgIds: ["o1", "o2"],
    };
    (state.roleChanged as () => void)();
    expect((state.createDialog as { orgIds: string[] }).orgIds).toEqual(["o1", "o2"]);

    state.createDialog = { ...(state.createDialog as Record<string, unknown>), role: "super" };
    (state.roleChanged as () => void)();
    expect((state.createDialog as { orgIds: string[] }).orgIds).toEqual([]);
  });

  test("the enabled switch PATCHes and the list reloads", async () => {
    const options = evaluateIsland("islands/managers.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.openDetail as (row: unknown) => void)(row());
      (state.detail as Record<string, unknown>).enabled = false;
      // A stale page-level error from an earlier failed write must not outlive
      // a later successful mutation.
      state.error = "旧的错误";
      (state.saveEnabled as () => void)();
      expect(fetches.pending).toHaveLength(1);
      fetches.pending[0].resolve({ manager: row({ enabled: false }) });
      await flush();

      expect((state.detail as { manager: { enabled: boolean } }).manager.enabled).toBe(false);
      expect(state.error).toBe("");
      // The reload keeps every other row in step with the store.
      expect(fetches.pending).toHaveLength(2);
      expect(fetches.pending[1].url).toContain("/managers");
    } finally {
      restore();
      fetches.restore();
    }
  });
});

describe("teams island", () => {
  test("closing the detail dialog drops every revealed password", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    state.revealPasswords = { team101: "hunter2" };
    state.revealFor = "team101";
    state.adminPassword = "hunter2";
    state.revealError = "管理员密码不正确";
    state.detail = { visible: true, team: { id: "t1" } };

    (state.closeDetail as () => void)();

    expect(state.revealPasswords).toEqual({});
    expect(state.revealFor).toBe("");
    expect(state.adminPassword).toBe("");
    expect(state.revealError).toBe("");
    expect(state.detail).toEqual({ visible: false, team: null });
  });

  test("the multi-account picker lists only team-role accounts", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const accounts = [
      { username: "team101", roles: ["team"], enabled: true, hasPassword: true },
      { username: "team101b", roles: ["team"], enabled: true, hasPassword: true },
      { username: "admin101", roles: ["team", "admin"], enabled: true, hasPassword: true },
      { username: "jury101", roles: ["jury"], enabled: true, hasPassword: false },
    ];
    const row = { id: "t1", name: "队伍一", accounts };

    // Same guard as resetTeamPassword / teamRoleAccounts: exactly ["team"],
    // so a mixed account the API would refuse is not offered in the picker.
    const picked = (state.teamAccountsOf as (row: unknown) => Array<{ username: string }>)(row);
    expect(picked.map((account) => account.username)).toEqual(["team101", "team101b"]);

    (state.openPasswordReset as (row: unknown) => void)(row);
    const dialog = state.passwordDialog as {
      visible: boolean;
      teamId: string;
      accounts: Array<{ username: string }>;
      username: string;
    };
    expect(dialog.visible).toBe(true);
    expect(dialog.teamId).toBe("t1");
    expect(dialog.accounts.map((account) => account.username)).toEqual(["team101", "team101b"]);
  });

  test("a team with only non-team accounts reports why it cannot reset", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const row = {
      id: "t3",
      name: "队伍三",
      accounts: [{ username: "jury103", roles: ["jury"], enabled: true, hasPassword: false }],
    };

    (state.openPasswordReset as (row: unknown) => void)(row);

    expect((state.passwordDialog as { visible: boolean }).visible).toBe(false);
    expect(state.error).toContain("jury103");
    expect(state.error).toContain("jury");
    expect(state.error).toContain("恰好为 team");
  });

  test("a mixed team+admin account is refused for not being exactly team", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const row = {
      id: "t4",
      name: "队伍四",
      accounts: [{ username: "team104", roles: ["team", "admin"], enabled: true, hasPassword: true }],
    };

    // The account qualifies by "contains team" but not by "exactly team", so
    // offering it would only buy a guaranteed 400 from the API.
    (state.openPasswordReset as (row: unknown) => void)(row);

    expect((state.passwordDialog as { visible: boolean }).visible).toBe(false);
    expect(state.error).toContain("team104");
    expect(state.error).toContain("team、admin");
    expect(state.error).toContain("恰好为 team");
  });

  test("a team with a single team account is reset without the picker", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const row = {
      id: "t2",
      name: "队伍二",
      accounts: [
        { username: "team102", roles: ["team"], enabled: true, hasPassword: false },
        { username: "jury102", roles: ["jury"], enabled: true, hasPassword: false },
      ],
    };

    withBrowserGlobals(() => {
      (state.openPasswordReset as (row: unknown) => void)(row);
    });

    expect((state.passwordDialog as { visible: boolean }).visible).toBe(false);
    expect(state.error).toBe("");
  });

  test("the contest column renders contest names, not ids", () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const text = state.contestsText as (row: unknown) => string;

    expect(text({ contests: [{ id: "c1", name: "比赛一" }, { id: "c2", name: "比赛二" }] })).toBe(
      "比赛一、比赛二",
    );
    expect(text({ contests: [] })).toBe("暂无比赛");
    expect(text({})).toBe("暂无比赛");
  });

  /**
   * A deferred reveal answer that lands after the dialog closed is the exact
   * hole the reviewer found: closeDetail cleared the map, then the late .then
   * wrote the plaintext back into a closed dialog's memory.
   */
  test("a reveal answer that lands after the dialog closed writes no plaintext", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      const account = { username: "team101", roles: ["team"] };
      const row = { id: "t1", name: "队伍一", code: "", accounts: [account] };
      (state.openDetail as (row: unknown) => void)(row);
      (state.startReveal as (account: unknown) => void)(account);
      state.adminPassword = "admin-secret";
      (state.confirmReveal as (account: unknown) => void)(account);
      expect(fetches.pending).toHaveLength(1);

      (state.closeDetail as () => void)();
      fetches.pending[0].resolve({ password: "late-plaintext" });
      await flush();

      expect(state.revealPasswords).toEqual({});
      expect(state.revealError).toBe("");
      expect(state.revealFor).toBe("");
      // The lock is released even though the dialog is gone, so the next open
      // is not permanently blocked.
      expect(state.revealSubmitting).toBe(false);
    } finally {
      fetches.restore();
    }
  });

  test("a reveal answer for team A never reaches team B's dialog", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      const accountA = { username: "team101", roles: ["team"] };
      const accountB = { username: "team201", roles: ["team"] };
      const rowA = { id: "t1", name: "队伍一", code: "", accounts: [accountA] };
      const rowB = { id: "t2", name: "队伍二", code: "", accounts: [accountB] };

      (state.openDetail as (row: unknown) => void)(rowA);
      (state.startReveal as (account: unknown) => void)(accountA);
      state.adminPassword = "admin-secret";
      (state.confirmReveal as (account: unknown) => void)(accountA);

      // Close A, open B, and ask B for its own reveal while A's POST is still
      // in flight: the second submit must be ignored (one POST at a time).
      (state.closeDetail as () => void)();
      (state.openDetail as (row: unknown) => void)(rowB);
      (state.startReveal as (account: unknown) => void)(accountB);
      state.adminPassword = "admin-secret";
      (state.confirmReveal as (account: unknown) => void)(accountB);
      expect(fetches.pending).toHaveLength(1);

      fetches.pending[0].resolve({ password: "late-plaintext" });
      await flush();

      expect((state.detail as { team: { id: string } }).team.id).toBe("t2");
      expect(state.revealPasswords).toEqual({});
      expect(state.revealError).toBe("");
      expect(state.revealSubmitting).toBe(false);
    } finally {
      fetches.restore();
    }
  });

  test("a wrong-password answer that lands after the dialog closed shows nothing", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      const account = { username: "team101", roles: ["team"] };
      (state.openDetail as (row: unknown) => void)({
        id: "t1",
        name: "队伍一",
        code: "",
        accounts: [account],
      });
      (state.startReveal as (account: unknown) => void)(account);
      state.adminPassword = "wrong";
      (state.confirmReveal as (account: unknown) => void)(account);

      (state.closeDetail as () => void)();
      fetches.pending[0].fail(new Error("管理员密码不正确"));
      await flush();

      expect(state.revealError).toBe("");
      expect(state.revealSubmitting).toBe(false);
    } finally {
      fetches.restore();
    }
  });

  test("a reveal answer while the same dialog stays open still shows the plaintext", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      const account = { username: "team101", roles: ["team"] };
      (state.openDetail as (row: unknown) => void)({
        id: "t1",
        name: "队伍一",
        code: "",
        accounts: [account],
      });
      (state.startReveal as (account: unknown) => void)(account);
      state.adminPassword = "admin-secret";
      (state.confirmReveal as (account: unknown) => void)(account);

      fetches.pending[0].resolve({ password: "hunter2" });
      await flush();

      expect(state.revealPasswords).toEqual({ team101: "hunter2" });
      expect(state.revealFor).toBe("");
      expect(state.adminPassword).toBe("");
    } finally {
      fetches.restore();
    }
  });

  test("a code answer that is not a string never blanks the draft or claims success", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      (state.openDetail as (row: unknown) => void)({
        id: "t1",
        name: "队伍一",
        code: "abc12345",
        accounts: [],
      });
      state.codeDraft = "mycode";
      (state.saveCode as () => void)();

      fetches.pending[0].resolve({});
      await flush();

      expect(state.codeError).toContain("识别码");
      expect(state.codeDraft).toBe("mycode");
      expect((state.detail as { team: { code: string } }).team.code).toBe("abc12345");
      expect(state.notice).toBe("");
      expect(state.codeSaving).toBe(false);
    } finally {
      fetches.restore();
    }
  });

  test("a second code save is ignored while the first is in flight, even after a reopen", async () => {
    const options = evaluateIsland("islands/teams.js");
    const state = instanceOf(options);
    const fetches = stubFetch();
    try {
      const row = { id: "t1", name: "队伍一", code: "abc12345", accounts: [] };
      (state.openDetail as (row: unknown) => void)(row);
      (state.saveCode as () => void)();
      expect(fetches.pending).toHaveLength(1);

      // closeDetail must not re-arm the submit while the POST is still open.
      (state.closeDetail as () => void)();
      (state.openDetail as (row: unknown) => void)(row);
      (state.saveCode as () => void)();
      expect(fetches.pending).toHaveLength(1);

      fetches.pending[0].resolve({ code: "newcode" });
      await flush();

      expect(state.codeSaving).toBe(false);
      expect(state.savingCode).toBe("");
    } finally {
      fetches.restore();
    }
  });
});
describe("settings island", () => {
  const settingsView = (overrides: Record<string, unknown> = {}) => ({
    port: 8080,
    contextPath: "/wxt",
    domjudge: { baseUrl: "http://dj.example", adminUser: "djadmin", timeoutSeconds: 10 },
    balloon: { contestId: "", pollIntervalSeconds: 30, locked: false },
    print: { tokenMasked: "", forwardUrl: "" },
    teamLogin: { start: "", end: "" },
    ...overrides,
  });

  const settingsState = () => instanceOf(evaluateIsland("islands/settings.js"));

  test("the DOMjudge patch omits an empty password and sends a typed one", () => {
    const state = settingsState();
    state.form = {
      ...(state.form as Record<string, unknown>),
      baseUrl: "http://dj.example",
      adminUser: "djadmin",
      adminPassword: "",
    };
    const build = state.buildPatch as (section: string) => Record<string, unknown>;

    // "留空表示不改": the field must not appear at all, not even as "".
    expect(build("domjudge")).toEqual({ domjudge: { baseUrl: "http://dj.example", adminUser: "djadmin" } });

    (state.form as Record<string, unknown>).adminPassword = "new-dj-pass";
    expect(build("domjudge")).toEqual({
      domjudge: { baseUrl: "http://dj.example", adminUser: "djadmin", adminPassword: "new-dj-pass" },
    });
  });

  test("the print patch always carries forwardUrl, so an empty value can clear it", () => {
    const state = settingsState();
    state.form = {
      ...(state.form as Record<string, unknown>),
      printToken: "",
      forwardUrl: "",
    };
    const build = state.buildPatch as (section: string) => Record<string, unknown>;
    // token "" = unchanged (write-only); forwardUrl "" = clear, so it is sent.
    expect(build("print")).toEqual({ print: { token: "", forwardUrl: "" } });

    (state.form as Record<string, unknown>).forwardUrl = "http://print.example/submit";
    expect(build("print")).toEqual({ print: { token: "", forwardUrl: "http://print.example/submit" } });
  });

  test("saving re-reads the form from GET /settings instead of trusting local state", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.save as (section: string) => void)("contest");
      expect(fetches.pending).toHaveLength(1);
      expect(fetches.pending[0].url).toContain("/settings");
      fetches.pending[0].resolve(settingsView());
      await flush();

      // The POST/PUT answer is not applied locally: a second GET is issued.
      expect(fetches.pending).toHaveLength(2);
      expect(fetches.pending[1].url).toContain("/settings");
      fetches.pending[1].resolve(
        settingsView({ balloon: { contestId: "c1", pollIntervalSeconds: 60, locked: true } }),
      );
      await flush();

      const form = state.form as Record<string, unknown>;
      expect(form.contestId).toBe("c1");
      expect(form.pollIntervalSeconds).toBe(60);
      expect(state.locked).toBe(true);
      expect(state.notice).toContain("已保存");
      expect(state.saving).toBe("");
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("a 409 from the manual sync is shown as a warning, never swallowed", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.syncNow as () => void)();
      expect(fetches.pending).toHaveLength(1);
      // requestJson attaches the HTTP status to the thrown error; 409 is "a sync
      // is already running", not a broken connection.
      fetches.pending[0].fail(Object.assign(new Error("已有同步正在进行，请稍候再试"), { status: 409 }));
      await flush();

      expect(state.notice).toContain("已有同步正在进行");
      expect(state.noticeType).toBe("warning");
      expect(state.syncing).toBe(false);
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("a non-409 sync failure is announced as an error, not a warning", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.syncNow as () => void)();
      expect(fetches.pending).toHaveLength(1);
      // A 502 means the pull really failed: the operator must not read it as
      // "just wait, someone else is syncing".
      fetches.pending[0].fail(Object.assign(new Error("同步失败，请检查 DOMjudge 连接后重试"), { status: 502 }));
      await flush();

      expect(state.notice).toContain("同步失败");
      expect(state.noticeType).toBe("error");
      expect(state.syncing).toBe(false);
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("the purge needs the typed word 清空 before it calls the API", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({ box: { confirm: () => Promise.resolve("confirm") } });
    try {
      (state.purge as Record<string, unknown>).word = "clear";
      (state.startPurge as () => void)();
      expect(fetches.pending).toHaveLength(0);
      expect((state.purge as { error: string }).error).toContain("清空");

      (state.purge as Record<string, unknown>).word = "清空";
      (state.startPurge as () => void)();
      await flush();
      expect(fetches.pending).toHaveLength(1);
      expect(fetches.pending[0].url).toContain("/data/purge");

      fetches.pending[0].resolve({
        counts: { teams: 1, accounts: 1, "team-codes": 1 },
        filesRemoved: 2,
      });
      await flush();
      expect((state.purge as { counts: unknown }).counts).toEqual({
        teams: 1,
        accounts: 1,
        "team-codes": 1,
      });
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("the purge and the manual sync refuse to start while the other is running", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({ box: { confirm: () => Promise.resolve("confirm") } });
    try {
      // A sync in flight blocks the purge before it even validates the word.
      state.syncing = true;
      (state.purge as Record<string, unknown>).word = "clear";
      (state.startPurge as () => void)();
      expect((state.purge as { error: string }).error).toBe("");
      expect(fetches.pending).toHaveLength(0);

      // A purge in flight blocks 立即同步.
      state.syncing = false;
      (state.purge as Record<string, unknown>).running = true;
      (state.syncNow as () => void)();
      await flush();
      expect(fetches.pending).toHaveLength(0);
      expect(state.syncing).toBe(false);
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("the two buttons also carry the mutual :disabled bindings", () => {
    // The method guards alone would still leave a clickable button; the
    // template is the part the operator actually sees disabled.
    const source = readFileSync(assetPathOf("islands/settings.js")!, "utf8");
    expect(source).toContain(':disabled="syncing || purge.running"');
    expect(source).toContain(':disabled="purge.running || syncing"');
  });

  test("a skipped background sync is announced as stale data with a warning", async () => {
    const state = settingsState();
    const fetches = stubFetch();
    const restore = installManagerGlobals({});
    try {
      (state.save as (section: string) => void)("contest");
      fetches.pending[0].resolve({
        note: "设置已保存，但数据表未刷新，请点「立即同步」",
        backgroundSync: "skipped",
      });
      await flush();

      expect(state.notice).toBe("设置已保存，但数据表未刷新，请点「立即同步」");
      expect(state.noticeType).toBe("warning");
      // The form is still re-read, and no "立即生效" copy survives.
      expect(fetches.pending).toHaveLength(2);
      expect(fetches.pending[1].url).toContain("/settings");
      fetches.pending[1].resolve(settingsView());
      await flush();
      expect(state.notice).not.toContain("立即生效");
    } finally {
      restore();
      fetches.restore();
    }
  });

  test("the settings page warns that group names don't sync without a contest id", () => {
    const source = readFileSync(assetPathOf("islands/settings.js")!, "utf8");
    expect(source).toContain("未设置比赛 ID 时组别名称不同步");
  });
});

describe("overview island", () => {
  test("carries no dead loading state (the template has no v-loading)", () => {
    const state = instanceOf(evaluateIsland("islands/overview.js"));
    expect(state.loading).toBeUndefined();
    const source = readFileSync(assetPathOf("islands/overview.js")!, "utf8");
    expect(source).not.toContain("self.loading");
  });
});
