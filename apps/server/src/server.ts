import { join, resolve } from "node:path";
import { compare } from "bcryptjs";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { CONTEXT_PATH, type Config } from "./config";
import { serveAdminAsset } from "./ui/assets";
import { changeOwnPassword, renderShell } from "./ui/shell";
import { SseBus } from "./sse/bus";
import { teamRoleAccounts, verifyTeamCode, type VerifyResult } from "./domjudge/verify";
import { handlePrintSubmit, PrintLog } from "./print/forward";
import { normalizePrintForwardUrl, printForwardConflicts, MAX_PRINT_FORWARD_URL, type PrintConflict } from "./print/route";
import type { BalloonService, BalloonTask } from "./balloon/service";
import { DjClient } from "./domjudge/client";
import { SecretBox, ensureKeyFile } from "./store/secretbox";
import { JsonStore } from "./store/store";
import { AccountDirectory, type TeamAccount } from "./directory/accounts";
import { ContestDirectory } from "./directory/contests";
import { planBulk, type BulkMode } from "./directory/bulk";
import { TeamCodeStore } from "./directory/codes";
import { GroupDirectory, OrgDirectory } from "./directory/orgs";
import { dirRawTeams, TeamDirectory, type TeamRecord } from "./directory/teams";
import { syncDirectory, type SyncReport } from "./directory/sync";
import {
  MANUAL_CODE_MIN_LENGTH,
  normalizeManualCode,
  resetTeamPassword,
  runBulk,
} from "./admin/teamActions";
import {
  ADMIN_COOKIE,
  MANAGE_API_PREFIX,
  createAdminLoginHandler,
  currentManager,
  requireAdmin,
  requirePasswordChangedApi,
  requireSuper,
  resolveManager,
} from "./admin/auth";
import { downstreamConfig, eventInScope, inScope, teamInScope } from "./admin/scope";
import { MIN_PASSWORD_LENGTH, ManagerStore, type Manager, type ManagerRole } from "./managers/store";
import { LoginHistoryStore } from "./admin/loginHistory";
import { appPath } from "./domjudge/proxy";
import {
  applySettingsPatch,
  assertContestIdMutable,
  safeSettingsView,
  settingsPathFor,
  settingsPatchSchema,
} from "./admin/settings";
import { verifyFormPage, verifyMissPage, verifyWaitingPage, verifyClaimDeniedPage, verifyAccountPickerPage } from "./pages/teamPages";
import { signTeamToken } from "./auth/token";
import { LoginRequestStore } from "./auth/loginRequests";
import { ConfigStore } from "./store/configStore";
import { purgePulledData, type PurgeReport, type PurgeTarget } from "./admin/purge";
import { GatewayAudit } from "./gateway/audit";
import { handleGateway, type GatewayDeps } from "./gateway/gateway";
import { log, registerSecret } from "./log/logger";

export type Deps = {
  dataDir: string;
  bus: SseBus;
  balloonService?: BalloonService;
  djClient?: DjClient;
  /**
   * Contest-independent directory (teams, accounts, organisations, groups,
   * contest names). Defaults to the `teams.json` / `directory-accounts.json` /
   * `organizations.json` / `contest-groups.json` / `contests.json` files under
   * dataDir.
   */
  teamsDir?: TeamDirectory;
  accountsDir?: AccountDirectory;
  orgsDir?: OrgDirectory;
  groupsDir?: GroupDirectory;
  contestsDir?: ContestDirectory;
  /** Team login codes (teamId → code). Defaults to <dataDir>/team-codes.json. */
  codes?: TeamCodeStore;
  /** Bun's Server is structurally compatible with this shape (admin rate-limit IP lookup). */
  server?: { requestIP(req: Request): { address: string } | null };
  /** Login history store. Defaults to <dataDir>/login-history.json with a 2000-entry cap. */
  loginHistory?: LoginHistoryStore;
  /** Approval requests for logins outside the window. Defaults to <dataDir>/login-requests.json. */
  loginRequests?: LoginRequestStore;
  /**
   * Print submissions, counted for reporting and cleared by the admin purge.
   * Defaults to <dataDir>/print-log.json.
   */
  printLog?: PrintLog;
  /**
   * Raw balloon-task store. Defaults to <dataDir>/balloon-tasks.json, the same
   * path index.ts hands to BalloonService. Only used by the purge endpoint.
   */
  balloonTasks?: JsonStore<BalloonTask[]>;
  /**
   * Management accounts. Defaults to <dataDir>/managers.json, seeded with
   * admin/admin when the store is empty (see createApp below).
   */
  managers?: ManagerStore;
  /**
   * Gateway call audit, written for every proxied call. Defaults to
   * <dataDir>/gateway-audit.json; the admin purge clears it like any store.
   */
  audit?: GatewayAudit;
};

/** Deps for the tail-of-app fallbacks; see registerFallbacks. */
type FallbackDeps = {
  gateway: GatewayDeps;
  /** The `/manage/*` 404 fallback. createApp always enables it. */
  manage: boolean;
};

/**
 * The two catch-alls, registered in this order and always LAST in createApp:
 *
 *  1. `/manage/*` answers 404 for a mistyped management URL so it can never
 *     fall through to the gateway and be read as a manager/token pair;
 *  2. `/:manager/:token/*` is the pass-through gateway.
 *
 * Hono matches in registration order, and a catch-all swallows the routes
 * registered after it. Mounting either one mid-function would therefore 404
 * every page and API route a later task adds, so createApp keeps this call at
 * the very end and marks the insertion point above it.
 */
function registerFallbacks(app: Hono, deps: FallbackDeps): void {
  if (deps.manage) app.all("/manage/*", (c) => c.notFound());
  app.all("/:manager/:token/*", (c) => handleGateway(c, deps.gateway));
}

/**
 * `cfg` may be a plain Config (tests, scripts: frozen for the app's lifetime)
 * or a ConfigStore, whose `current` is re-read on every request so admin
 * settings edits apply without a restart. Pass a ConfigStore to enable hot
 * reload — a plain Config is wrapped once and never replaced.
 */
export function createApp(config: Config | ConfigStore, deps?: Partial<Deps>): Hono {
  const configStore = config instanceof ConfigStore ? config : new ConfigStore(config);
  // Always the live values: baseUrl/teamLogin/jwt.secret may all change at
  // runtime, so nothing derived from it is hoisted out of a handler.
  const cfg = (): Config => configStore.current;
  // Absolute, matching index.ts: everything derived here is joined onto it, so
  // a relative default would let JsonStore join a second time (data/data/).
  const dataDir = resolve(deps?.dataDir ?? "data");
  const managers = deps?.managers ?? new ManagerStore(join(dataDir, "managers.json"));
  // Seed admin/admin when the caller did not supply a store: a fresh data dir
  // has no accounts at all, and every entry point (index.ts and the ~40
  // `createApp({ dataDir })` test apps) needs exactly one way in.
  if (!deps?.managers) managers.bootstrapDefault();
  const app = new Hono();

  /**
   * A bare /wxt opens the console. One middleware rather than `app.get("/")`
   * because Hono binds that route to exactly "/wxt": GET /wxt/ matches no
   * route at all (measured), so the trailing-slash form needs the appPath
   * check. Without this the gateway's two-segment `/:manager/:token/*` would
   * leave a root visit silently 404ing; requireAdmin then forwards a
   * logged-out visitor on to /manage/login.
   *
   * Registered first: the fallbacks added in later tasks must stay last, and
   * this guard only ever answers the exact root path.
   */
  app.use("*", async (c, next) => {
    if ((c.req.method === "GET" || c.req.method === "HEAD") && appPath(c) === "/") {
      return c.redirect(`${CONTEXT_PATH}/manage`, 302);
    }
    return next();
  });

  const bus = deps?.bus ?? new SseBus();

  // One SecretBox per app: the account directory encrypts its stored team
  // passwords with this secret.key. Built lazily so an app whose caller supplies
  // its own directory never creates the key file.
  let secretBox: SecretBox | null = null;
  const secretBoxOf = (): SecretBox =>
    (secretBox ??= new SecretBox(ensureKeyFile(join(dataDir, "secret.key"))));

  // The contest-independent directory: teams, accounts, codes, organisations
  // and groups. Everything team-related reads these files (Task 12 removed the
  // legacy raw `teams.json` store and its password store).
  const teamsDir = deps?.teamsDir ?? new TeamDirectory(join(dataDir, "teams.json"));
  const accountsDir =
    deps?.accountsDir ?? new AccountDirectory(join(dataDir, "directory-accounts.json"), secretBoxOf());
  const orgsDir = deps?.orgsDir ?? new OrgDirectory(join(dataDir, "organizations.json"));
  const groupsDir = deps?.groupsDir ?? new GroupDirectory(join(dataDir, "contest-groups.json"));
  // Contest id → name; the team page renders names, never bare ids.
  const contestsDir = deps?.contestsDir ?? new ContestDirectory(join(dataDir, "contests.json"));
  // Team login codes, read by verify and managed by the team page.
  const codes = deps?.codes ?? new TeamCodeStore(join(dataDir, "team-codes.json"));

  const loginHistory = deps?.loginHistory ?? new LoginHistoryStore(join(dataDir, "login-history.json"));
  const loginRequests = deps?.loginRequests ?? new LoginRequestStore(join(dataDir, "login-requests.json"));
  const printLog = deps?.printLog ?? new PrintLog(join(dataDir, "print-log.json"));
  // One row per gateway call, whether it succeeded or not (see gateway/).
  const audit = deps?.audit ?? new GatewayAudit(join(dataDir, "gateway-audit.json"));
  // Balloon tasks live behind the service, which owns the store (index.ts
  // builds both); expose the raw rows so the purge can clear and count them.
  const balloonTasks = deps?.balloonTasks ?? new JsonStore<BalloonTask[]>(join(dataDir, "balloon-tasks.json"), []);

  // One at a time: the settings page's manual sync and the first-contestId
  // background sync share this flag, so two runs cannot interleave and the
  // manual caller gets a 409 rather than a report that belongs to someone else.
  let teamSyncInFlight = false;
  /** The directory set every sync writes; one object, one truth. */
  const syncDirs = {
    teams: teamsDir,
    accounts: accountsDir,
    orgs: orgsDir,
    groups: groupsDir,
    contests: contestsDir,
  };
  const runDirectorySync = async (client: DjClient, contestId: string): Promise<SyncReport> => {
    const report = await syncDirectory(client, syncDirs, contestId);
    // Balloon tasks resolve the team name and seat from this table (the
    // DOMjudge balloons API only carries the team id). Keeping the refresh
    // here preserves the pre-Task-14 behaviour for both the background sync
    // and the manual one; without it every balloon would show "t1".
    deps?.balloonService?.refresh(dirRawTeams(teamsDir.load()));
    return report;
  };

  app.get("/health", (c) => c.json({ ok: true }));

  // Admin-console assets are embedded in the binary (see ui/assets.ts) and
  // served from a fixed whitelist — no static directory is read at runtime.
  // The regex param is required: a plain `:name` matches one segment only, so
  // "element-plus/index.css" would 404. Registered up here, above the
  // /manage/* and gateway fallbacks that later tasks pin to the end of this
  // function (a `app.all("/manage/*")` fallback would swallow it).
  app.get("/manage/assets/:name{.+}", (c) => {
    const res = serveAdminAsset(c.req.param("name"));
    return res ?? c.notFound();
  });

  // Retired /wxt/dj/* proxy layer (DOMjudge lives at the site root): a stale
  // bookmark must fail loudly instead of falling into the gateway. Low-cased
  // and doubled-slash variants can no longer match a route, so they 404 too.
  app.get("/dj/*", (c) => c.notFound());

  /**
   * A `next` target is honored only as an absolute-path relative URL:
   * a single leading slash, no protocol-relative "//" and no backslash
   * (open-redirect guard).
   */
  const safeNext = (raw: string | undefined): string | null =>
    raw !== undefined &&
    raw.startsWith("/") &&
    !raw.startsWith("//") &&
    !raw.includes("\\") &&
    !/[\r\n]/.test(raw)
      ? raw
      : null;

  /** Caller IP as seen by the admin UI (Bun supplies it; tests usually do not). */
  const requestIp = (c: Context): string | null => deps?.server?.requestIP(c.req.raw)?.address ?? null;

  /**
   * The origin the operator's browser used, for the pastable downstream URL.
   * Behind a reverse proxy `c.req.url` often holds an internal host, so the
   * forwarded headers win when the proxy set them (same precedence the CSRF
   * origin check uses). No path, no trailing slash.
   */
  const requestOrigin = (c: Context): string => {
    const url = new URL(c.req.url);
    const proto =
      c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(/:$/, "");
    const host =
      c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || c.req.header("host") || url.host;
    return `${proto}://${host}`;
  };

  /** Display name of a directory team; the id is the last resort so no page shows "undefined". */
  const teamDisplayName = (teamId: string): string => {
    const team = teamsDir.get(teamId);
    return team?.displayName?.trim() || team?.name || teamId;
  };

  /**
   * Verification against the live config and the directory (Task 6). `account`
   * is set only by the account picker's POST; everything else stays derived
   * from the typed code, which remains the source of truth.
   */
  const verifyTeamLogin = (code: string, ip: string | null, account?: string) =>
    verifyTeamCode(code, {
      codes,
      teams: teamsDir,
      accounts: accountsDir,
      orgs: orgsDir,
      cfg: cfg(),
      now: new Date(),
      requests: loginRequests,
      context: {
        ip,
        teamNameOf: teamDisplayName,
        orgNameOf: (orgId) => orgsDir.nameOf(orgId),
        // Live admin nudge: the admin page refreshes from this SSE event (debounced)
        // and from the manual 刷新 button — there is no polling loop.
        onRequestCreated: (request) => bus.publish("admin", "login-request", request),
      },
      account,
    });

  /**
   * Failure pages shared by the GET and the pick POST. Team-facing paths always
   * answer humans with HTML (Accept-agnostic); status codes keep their
   * semantics (403 on a wrong code).
   */
  const verifyFailurePage = (
    result: Exclude<VerifyResult, { ok: true }>,
    code: string,
    next: string | null,
  ): Response => {
    if (result.reason === "waiting") return verifyWaitingPage(result.request.id, next);
    if (result.reason === "choose-account") {
      return verifyAccountPickerPage(
        teamDisplayName(result.teamId),
        result.accounts,
        next,
        code,
        result.teamId,
      );
    }
    return verifyMissPage();
  };

  /** Shared success path: record the login, set the cookie and redirect. */
  const finishTeamLogin = (
    c: Context,
    code: string,
    result: { ok: true; token: string; account: string },
    next: string | null,
  ): Response => {
    // Successful team-code logins are recorded (only who/when/from-where).
    const matched = codes.findByCode(code);
    loginHistory.append({
      teamId: matched?.teamId ?? "",
      teamCode: matched?.code ?? code,
      at: new Date().toISOString(),
      ip: requestIp(c),
    });
    // Path=/ so the token also reaches DOMjudge's root-proxied pages.
    c.header("Set-Cookie", `cxtool-token=${result.token}; Path=/; HttpOnly; SameSite=Lax`);
    return c.redirect(next ?? "/", 302);
  };

  app.get("/public/verify", async (c) => {
    const raw = c.req.query("code");
    const next = safeNext(c.req.query("next"));
    // No code in the URL → the team types it on the form page.
    if (raw === undefined || raw.trim() === "") {
      const hint = raw !== undefined ? "队伍码不能为空" : undefined;
      return verifyFormPage(hint, next, cfg().teamLogin);
    }
    const code = raw.trim();
    const result = await verifyTeamLogin(code, requestIp(c));
    if (!result.ok) return verifyFailurePage(result, code, next);
    return finishTeamLogin(c, code, result, next);
  });

  /**
   * The account picker's POST: re-run the whole verification with the chosen
   * account. The posted teamId is diagnostics only — the code alone resolves
   * the team, so a stale/tampered form can never sign another team's token.
   */
  app.post("/public/verify/pick", async (c) => {
    const body: Record<string, string | File | undefined> = await c.req.parseBody().catch(() => ({}));
    const field = (name: string): string => {
      const value = body[name];
      return typeof value === "string" ? value.trim() : "";
    };
    const code = field("code");
    const account = field("account");
    const next = safeNext(field("next") || undefined);
    if (code === "") return verifyFormPage("队伍码不能为空", next, cfg().teamLogin);
    const result = await verifyTeamLogin(code, requestIp(c), account || undefined);
    if (!result.ok) return verifyFailurePage(result, code, next);
    return finishTeamLogin(c, code, result, next);
  });

  // Waiting page for an existing approval request (shared link / manual revisit).
  app.get("/public/verify/wait", (c) => {
    const id = c.req.query("req") ?? "";
    if (!loginRequests.get(id)) {
      return verifyFormPage("登录请求不存在或已过期，请重新输入队伍码", null, cfg().teamLogin);
    }
    return verifyWaitingPage(id, safeNext(c.req.query("next")));
  });

  // Polled by the waiting page's inline JS; id is a server-issued uuid.
  app.get("/public/verify/status", (c) => {
    const req = loginRequests.get(c.req.query("req") ?? "");
    if (!req) return c.json({ error: "login request not found" }, 404);
    return c.json({ status: req.status });
  });

  // Approval is valid ONCE: consume turns approved → claimed, so a replayed
  // claim link (or a pending/rejected request) always lands on the 403 page.
  app.get("/public/verify/claim", async (c) => {
    const next = safeNext(c.req.query("next"));
    const consumed = loginRequests.consume(c.req.query("req") ?? "");
    if (!consumed) return verifyClaimDeniedPage();
    // A request created outside the window has no account yet; the team's
    // primary team-role account fills the token's account claim here. A stored
    // pick is only trusted when it still belongs to that same team-role set
    // (defense in depth against a tampered/legacy row), otherwise fall back.
    const picked = consumed.accountUsername;
    const pickedAccount =
      picked === null
        ? null
        : teamRoleAccounts(accountsDir, consumed.teamId).find((a) => a.username === picked) ?? null;
    const account = pickedAccount?.username ?? accountsDir.firstTeamRole(consumed.teamId)?.username ?? null;
    const token = await signTeamToken(cfg().jwt.secret, cfg().jwt.ttlSeconds, consumed.teamId, account);
    loginHistory.append({
      teamId: consumed.teamId,
      teamCode: consumed.teamCode,
      at: new Date().toISOString(),
      ip: consumed.ip ?? requestIp(c),
    });
    // Path=/ so the token also reaches DOMjudge's root-proxied pages.
    c.header("Set-Cookie", `cxtool-token=${token}; Path=/; HttpOnly; SameSite=Lax`);
    return c.redirect(next ?? "/", 302);
  });

  // Print submission from DOMjudge (script/print.sh): counted, optionally
  // forwarded to an xcpc-tools CodeHandler. No PDF, no print queue.
  app.post("/print", (c) =>
    handlePrintSubmit(c, { cfg, teams: teamsDir, log: printLog, managers: () => managers.list() }),
  );

  /**
   * The manager behind the browser's admin cookie, or null when the cookie is
   * absent, stale or names a disabled account. The same `resolveManager` the
   * JSON API's requireAdmin uses; only the answer differs (a page redirects,
   * an API route returns a 401 JSON body).
   */
  const pageSession = async (c: Context): Promise<Manager | null> =>
    resolveManager(getCookie(c, ADMIN_COOKIE) ?? "", managers, cfg());

  /**
   * Register a console page at both spellings. Hono binds a route to the exact
   * path it was declared with, so `/manage/` matched no route and fell through
   * to the `/manage/*` 404 fallback. A trailing slash is a different URL to the
   * router, not to a human, so both must reach the one handler.
   */
  const pageRoute = (path: string, handler: (c: Context) => Response | Promise<Response>): void => {
    app.get(path, handler);
    app.get(`${path}/`, handler);
  };

  // Console pages: plain HTML, outside the JSON API and outside requireAdmin
  // (they redirect instead of returning a 401). Registered above the
  // /manage/* 404 fallback at the end of createApp, like every other route.
  pageRoute("/manage/login", async (c) => {
    const manager = await pageSession(c);
    // Already signed in: straight to the console, or first to the password
    // page when the bootstrap password is still in use.
    if (manager) {
      return c.redirect(`${CONTEXT_PATH}/manage${manager.mustChangePassword ? "/password" : ""}`, 302);
    }
    return renderShell({ page: "login", title: "登录", manager: null, data: {} });
  });

  /**
   * The forced password change. Only a manager still carrying the bootstrap
   * flag lands here; self-service change already lives on /manage/me, so
   * anyone else is sent there instead of being told「仍在使用初始密码」.
   */
  pageRoute("/manage/password", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    if (!manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/me`, 302);
    return renderShell({
      page: "password",
      title: "修改密码",
      manager,
      data: { username: manager.username },
    });
  });

  /**
   * The console landing page. Same guard shape as /manage/me, plus the
   * bootstrap-password redirect: the login island navigates here right after
   * signing in, so without it a flagged account would walk into the console.
   * The document carries no data snapshot — the island asks the scoped
   * /overview API, so the numbers can never be stale relative to a reload.
   */
  pageRoute("/manage", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    if (manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    return renderShell({
      page: "overview",
      title: "总览",
      manager,
      data: { username: manager.username, role: manager.role },
    });
  });

  pageRoute("/manage/me", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    // The rest of the console stays closed until the password is changed.
    if (manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    return renderShell({
      page: "me",
      title: "我的",
      manager,
      data: {
        username: manager.username,
        role: manager.role,
        printForwardUrl: manager.printForwardUrl,
      },
    });
  });

  /**
   * The team management page. The directory rows are embedded — the very same
   * `teamRows` shape GET /teams answers, and never a password — so the table
   * paints with the document. The island refetches that API after every
   * mutation, so the embedded copy can never go stale in front of the user.
   */
  pageRoute("/manage/teams", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    if (manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    return renderShell({
      page: "teams",
      title: "队伍",
      manager,
      data: { username: manager.username, teams: teamRows(manager) },
    });
  });

  /**
   * The manager-administration page, super-admin only. A non-super is sent back
   * to the console landing page instead of being shown a dead-end 403: the API
   * answers 403, but a browser navigating to a page deserves a destination.
   * Page data carries only the signed-in name; the list (and every token
   * status) comes from the API on load, so no account record is embedded here.
   */
  pageRoute("/manage/managers", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    if (manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    if (manager.role !== "super") return c.redirect(`${CONTEXT_PATH}/manage`, 302);
    return renderShell({
      page: "managers",
      title: "管理员",
      manager,
      data: { username: manager.username },
    });
  });

  /**
   * The contest/gateway settings page, super-admin only. Same redirect shape as
   * /manage/managers: a browser hitting the URL directly gets a destination,
   * not a dead-end 403. The document embeds no settings snapshot at all — the
   * island reads GET /settings on load, which is already masked.
   */
  pageRoute("/manage/settings", async (c) => {
    const manager = await pageSession(c);
    if (!manager) return c.redirect(`${CONTEXT_PATH}/manage/login`, 302);
    if (manager.mustChangePassword) return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    if (manager.role !== "super") return c.redirect(`${CONTEXT_PATH}/manage`, 302);
    return renderShell({ page: "settings", title: "比赛连接与设置", manager, data: { username: manager.username } });
  });

  // Registration order is the auth model: Hono applies `app.use` only to the
  // routes registered AFTER it, so login and the password-change route stay
  // reachable for an account that still has mustChangePassword set.
  // Everything below the pair is gated.
  app.post(`${MANAGE_API_PREFIX}/login`, createAdminLoginHandler(() => managers, cfg, deps));

  /**
   * Changing one's own password. Registered above the `app.use` pair on
   * purpose — requirePasswordChangedApi would otherwise 403 the very request
   * that clears the flag, locking admin/admin out forever. requireAdmin is
   * passed inline so the endpoint is still authenticated (and CSRF-checked).
   */
  app.post(`${MANAGE_API_PREFIX}/password`, requireAdmin(() => managers, cfg), async (c) => {
    const body = await c.req.json().catch(() => null);
    const current = typeof body?.current === "string" ? body.current : "";
    const next = typeof body?.next === "string" ? body.next : "";
    const result = await changeOwnPassword(managers, currentManager(c).username, current, next);
    if (!result.ok) {
      const message =
        result.reason === "bad-current"
          ? "当前密码不正确"
          : result.reason === "weak-password"
            ? `新密码至少 ${MIN_PASSWORD_LENGTH} 位`
            : "新密码不能与当前密码相同";
      return c.json({ error: message, reason: result.reason }, 400);
    }
    // The plaintext passed through this handler, so mask it in the file log
    // from now on (index.ts only covers the boot value).
    registerSecret(next);
    return c.json({ ok: true });
  });

  app.use(`${MANAGE_API_PREFIX}/*`, requireAdmin(() => managers, cfg));
  app.use(`${MANAGE_API_PREFIX}/*`, requirePasswordChangedApi());

  /**
   * The overview: the console's only aggregate. Every count and row passes
   * through `inScope`, so an org admin sees its own orgs and a super admin sees
   * everything — and a row with no organisation is super-only in all three
   * sources (login requests, balloons, prints), never guessed from a name.
   */
  app.get(`${MANAGE_API_PREFIX}/overview`, (c) => {
    const manager = currentManager(c);
    // One directory read for the page. Balloons need a second hop
    // (teamId → directory → orgId), and orgOf() alone would re-parse the file
    // once per balloon row.
    const directoryTeams = teamsDir.load();
    const orgOfTeam = new Map(directoryTeams.map((team) => [team.id, team.orgId]));

    // Pending first (that is the work queue), newest first inside each group.
    const loginRequestsOfScope = loginRequests
      .listAll()
      .filter((row) => inScope(manager, row.orgId))
      .map((row, i) => ({ row, i }))
      .sort(
        (a, b) =>
          Number(b.row.status === "pending") - Number(a.row.status === "pending") ||
          b.row.requestedAt.localeCompare(a.row.requestedAt) ||
          a.i - b.i,
      )
      .slice(0, 50)
      .map(({ row }) => row);

    // The console counts only the configured contest's balloons. With no poller in
    // the deps the raw store is read, and that file can still hold another
    // contest's rows (an older data dir, a settings edit): same rule as
    // BalloonService.list(), no current contest means no balloon counts.
    const balloonContestId = cfg().balloon.contestId.trim();
    const balloonStoreRowsOfContest = () =>
      balloonContestId ? balloonTasks.load().filter((task) => task.contestId === balloonContestId) : [];

    const balloonTasksOfScope = (deps?.balloonService?.list() ?? balloonStoreRowsOfContest()).filter((task) =>
      inScope(manager, task.teamId ? (orgOfTeam.get(task.teamId) ?? null) : null),
    );

    const printsOfScope = printLog.list().filter((row) => inScope(manager, row.orgId));

    const teamsOfScope = directoryTeams.filter((team) => inScope(manager, team.orgId));

    return c.json({
      downstream: downstreamConfig(manager, cfg(), requestOrigin(c)),
      loginRequests: loginRequestsOfScope,
      balloons: {
        // One meaning per bucket, and the same one the jobs page uses: a stale
        // row is in neither. `stale` means DOMjudge stopped listing the balloon
        // (a freeze hid it, or a rejudge took the submission away), so it is
        // not waiting to be handed out even though the last poll that saw it
        // left `status` at "pending". Excluding it here is what keeps these
        // numbers equal to `list("delivered")`/`list("pending")`, which filter
        // stale rows out; a row that reappears is counted again.
        delivered: balloonTasksOfScope.filter((task) => task.status === "delivered" && task.stale !== true)
          .length,
        pending: balloonTasksOfScope.filter((task) => task.status === "pending" && task.stale !== true).length,
      },
      prints: {
        total: printsOfScope.length,
        // Only the recent rows are rendered; the total stays a number.
        recent: printsOfScope
          .map((row, i) => ({ row, i }))
          .sort((a, b) => b.row.at.localeCompare(a.row.at) || a.i - b.i)
          .slice(0, 10)
          .map(({ row }) => row),
      },
      teams: {
        total: teamsOfScope.length,
        withoutOrg: teamsOfScope.filter((team) => team.orgId === null).length,
      },
    });
  });

  /** Rotate the caller's own gateway token; the plaintext is returned once. */
  app.post(`${MANAGE_API_PREFIX}/me/token`, (c) => {
    const reset = managers.resetToken(currentManager(c).username);
    if (!reset) return c.json({ error: "manager not found" }, 404);
    return c.json({ token: reset.token });
  });

  /**
   * The caller's own print-forward address. Only an org manager takes part in
   * print routing (it owns the organisations the print directory reports), so a
   * super is refused rather than given a field that would never be consulted.
   */
  app.put(`${MANAGE_API_PREFIX}/me/print`, async (c) => {
    const manager = currentManager(c);
    if (manager.role !== "org") {
      return c.json(
        { error: "超级管理员不参与打印转发，转发地址只属于组织管理员", reason: "super-print-url" },
        400,
      );
    }
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || !Object.hasOwn(body, "forwardUrl")) {
      return c.json({ error: "请求格式不正确", reason: "bad-body" }, 400);
    }
    const unknown = Object.keys(body).filter((key) => key !== "forwardUrl");
    if (unknown.length > 0) {
      return c.json(
        { error: `不支持修改的字段：${unknown.join("、")}`, reason: "bad-field" },
        400,
      );
    }
    const parsed = normalizePrintForwardUrl(body.forwardUrl);
    if (!parsed.ok) {
      return c.json({ error: printUrlError(parsed.reason), reason: parsed.reason }, 400);
    }
    const conflicts = printForwardConflicts(managers.list(), {
      ...manager,
      printForwardUrl: parsed.url,
    });
    if (conflicts.length > 0) return c.json(printConflictBody(conflicts), 409);
    const updated = managers.update(manager.username, { printForwardUrl: parsed.url });
    if (!updated) return c.json({ error: "管理员不存在" }, 404);
    return c.json({ manager: managerRow(updated) });
  });

  app.get(`${MANAGE_API_PREFIX}/balloon-tasks`, (c) => {
    const svc = deps?.balloonService;
    if (!svc) return c.json({ error: "balloon service unavailable" }, 503);
    const manager = currentManager(c);
    const status = c.req.query("status");
    const valid = ["pending", "delivered", "stale"] as const;
    // A balloon's org is the second hop (teamId → directory), read once for the
    // page. A row written before teamId existed has none, so it is super-only
    // like every null-org row — `teamName` is never consulted.
    const orgOfTeam = new Map(teamsDir.load().map((team) => [team.id, team.orgId]));
    const orgOf = (teamId: string): string | null => orgOfTeam.get(teamId) ?? null;
    const rows = svc
      .list(valid.includes(status as never) ? (status as never) : undefined)
      .filter((task) => teamInScope(manager, orgOf, task.teamId));
    return c.json(rows);
  });

  app.post(`${MANAGE_API_PREFIX}/balloon-tasks/:id/ack`, async (c) => {
    const svc = deps?.balloonService;
    if (!svc) return c.json({ error: "balloon service unavailable" }, 503);
    const id = c.req.param("id");
    const task = svc.list().find((t) => t.id === id);
    // A balloon's org is the second hop (teamId → directory). A row written
    // before teamId existed has none, so it is super-only like every null-org
    // row. An id that does not exist at all stays a 404 below (svc.ack).
    if (task) {
      const orgId = task.teamId ? (teamsDir.get(task.teamId)?.orgId ?? null) : null;
      if (!inScope(currentManager(c), orgId)) {
        return c.json({ error: "forbidden", message: "没有权限处理其他组织的气球" }, 403);
      }
    }
    const result = await svc.ack(id);
    // Not in the last poll's balloon list (typo, stale/removed balloon, legacy
    // row): nothing was POSTed or written, and DOMjudge's /done would 404 anyway.
    if ("error" in result) return c.json(result, 404);
    return c.json(result.task);
  });

  type TeamRow = {
    id: string;
    name: string;
    organization: string | null;
    orgId: string | null;
    groups: string[];
    seat: string | null;
    /**
     * Contest memberships with their display names; the name falls back to the
     * id when `contests.json` has no entry, so the column never shows nothing.
     */
    contests: Array<{ id: string; name: string }>;
    code: string | null;
    accounts: Array<{ username: string; roles: string[]; enabled: boolean; hasPassword: boolean }>;
  };

  /** Directory rows inside the caller's slice (null-org rows are super-only). */
  const scopedTeams = (manager: Manager): TeamRecord[] =>
    teamsDir.load().filter((team) => inScope(manager, team.orgId));

  /**
   * The list/export shape. The organisation names come from one map per page,
   * the groups from the cached group directory; one account scan feeds every
   * row. No password (or passwordEnc) is ever part of it.
   */
  const teamRows = (manager: Manager): TeamRow[] => {
    const orgNames = new Map(orgsDir.load().map((org) => [org.id, org.name]));
    // Account keys are `teamId\u0000username` (see directory/accounts.ts).
    const accountsByTeam = new Map<string, TeamAccount[]>();
    for (const [key, account] of Object.entries(accountsDir.all())) {
      const teamId = key.slice(0, key.indexOf("\u0000"));
      const list = accountsByTeam.get(teamId);
      if (list) list.push(account);
      else accountsByTeam.set(teamId, [account]);
    }
    return scopedTeams(manager).map((team) => ({
      id: team.id,
      name: team.displayName?.trim() || team.name,
      organization: team.orgId === null ? null : (orgNames.get(team.orgId) ?? null),
      orgId: team.orgId,
      groups: groupsDir.namesOf(team.groupIds),
      seat: team.seat,
      // The directory resolves each id once; an unknown id is its own name.
      contests: team.contestIds.map((id) => ({ id, name: contestsDir.get(id)?.name ?? id })),
      code: codes.get(team.id),
      accounts: (accountsByTeam.get(team.id) ?? []).map((account) => ({
        username: account.username,
        roles: account.roles,
        enabled: account.enabled,
        hasPassword: account.passwordEnc !== null,
      })),
    }));
  };

  /**
   * Team lookup plus the scope check, as one answer: unknown id → 404, a team
   * in another organisation → 403 (it exists, the caller is just not allowed).
   */
  const requireScopedTeam = (c: Context): TeamRecord | Response => {
    const team = teamsDir.get(c.req.param("id") ?? "");
    if (!team) return c.json({ error: "team not found" }, 404);
    if (!inScope(currentManager(c), team.orgId)) {
      return c.json({ error: "forbidden", message: "没有权限管理其他组织的队伍" }, 403);
    }
    return team;
  };

  const parseBulkMode = (raw: unknown): BulkMode | null =>
    raw === "incremental" || raw === "full" ? raw : null;

  app.get(`${MANAGE_API_PREFIX}/teams`, (c) => {
    return c.json({ teams: teamRows(currentManager(c)) });
  });

  /**
   * Bulk preview: counts only, never the id list. The browser only needs to
   * say "N teams, N codes, N passwords"; sending ids would create a second
   * truth next to the plan the run recomputes.
   */
  app.get(`${MANAGE_API_PREFIX}/teams/bulk`, (c) => {
    const mode = parseBulkMode(c.req.query("mode"));
    if (!mode) return c.json({ error: "mode 必须是 incremental 或 full" }, 400);
    const plan = planBulk(mode, scopedTeams(currentManager(c)), codes, accountsDir);
    return c.json({ teams: plan.teamIds.length, codes: plan.codes, passwords: plan.passwords });
  });

  /** Bulk run: the very same scope filter and plan function as the preview. */
  app.post(`${MANAGE_API_PREFIX}/teams/bulk`, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const mode = parseBulkMode(body?.mode);
    if (!mode) return c.json({ error: "mode 必须是 incremental 或 full" }, 400);
    const client = deps?.djClient;
    if (!client) return c.json({ error: "domjudge client unavailable" }, 503);
    const scoped = scopedTeams(currentManager(c));
    const result = await runBulk(mode, {
      teams: { load: () => scoped },
      codes,
      accounts: accountsDir,
      client,
    });
    return c.json(result);
  });

  /**
   * Assign a team's login code: an absent/null/empty `code` mints one (the row
   * button), a non-empty value is stored exactly as typed (the editable field
   * in the detail dialog). Manual values are normalised and validated here
   * because the store itself accepts arbitrary strings.
   */
  app.post(`${MANAGE_API_PREFIX}/teams/:id/code`, async (c) => {
    const team = requireScopedTeam(c);
    if (team instanceof Response) return team;
    const body = await c.req.json().catch(() => ({}));
    const raw = body?.code;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      return c.json({ error: "识别码必须为字符串" }, 400);
    }
    let code: string;
    if (raw === undefined || raw === null || raw === "") {
      code = codes.set(team.id);
    } else {
      const parsed = normalizeManualCode(raw);
      if (!parsed.ok) {
        const message =
          parsed.reason === "too-short"
            ? `识别码至少 ${MANUAL_CODE_MIN_LENGTH} 个字符`
            : parsed.reason === "too-long"
              ? "识别码最长 64 个字符"
              : parsed.reason === "charset"
                ? "识别码只能包含字母、数字、下划线或连字符"
                : "识别码不能只由空白字符组成，也不能包含空白字符";
        return c.json({ error: message }, 400);
      }
      const holder = codes.findByCode(parsed.code);
      if (holder && holder.teamId !== team.id) {
        return c.json({ error: "该识别码已被其他队伍使用" }, 409);
      }
      code = codes.set(team.id, parsed.code);
    }
    return c.json({ code });
  });

  app.post(`${MANAGE_API_PREFIX}/teams/:id/password`, async (c) => {
    const team = requireScopedTeam(c);
    if (team instanceof Response) return team;
    const body = await c.req.json().catch(() => ({}));
    const username = typeof body?.username === "string" ? body.username : "";
    if (username === "") return c.json({ error: "username required" }, 400);
    const client = deps?.djClient;
    if (!client) return c.json({ error: "domjudge client unavailable" }, 503);
    const result = await resetTeamPassword({ accounts: accountsDir, client }, team.id, username);
    if (result.ok) return c.json({ ok: true });
    if (result.reason === "upstream-failed") {
      return c.json({ ok: false, reason: result.reason, error: "DOMjudge 密码重置失败，请稍后重试" }, 502);
    }
    if (result.reason === "no-such-account") {
      return c.json({ ok: false, reason: result.reason, error: "队伍账号不存在" }, 404);
    }
    return c.json({ ok: false, reason: result.reason, error: "只能重置 team 角色账号的密码" }, 400);
  });

  /**
   * Second-factor reveal: the caller re-enters the manager's OWN password
   * before a team password is decrypted. The plaintext is never logged.
   */
  app.post(`${MANAGE_API_PREFIX}/teams/:id/reveal`, async (c) => {
    const team = requireScopedTeam(c);
    if (team instanceof Response) return team;
    // Compare before touching the account store: a wrong admin password must
    // not decrypt anything, let alone rewrite anything.
    const body = await c.req.json().catch(() => null);
    const managerPassword = typeof body?.password === "string" ? body.password : "";
    if (managerPassword === "") return c.json({ error: "密码不能为空" }, 400);
    if (!(await compare(managerPassword, currentManager(c).passwordHash))) {
      return c.json({ error: "管理员密码不正确", reason: "bad-password" }, 403);
    }
    const username = typeof body?.username === "string" ? body.username : "";
    const target = username
      ? (accountsDir.byTeam(team.id).find((a) => a.username === username) ?? null)
      : accountsDir.firstTeamRole(team.id);
    if (!target) return c.json({ error: "队伍账号不存在" }, 404);
    // null = this tool never set it; the UI shows 未知（非本工具设置）.
    return c.json({ password: accountsDir.passwordOf(team.id, target.username) });
  });

  /** One CSV cell: quoted only when it carries a comma, quote or line break. */
  const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

  /** BOM + CRLF so Excel opens the file correctly, whatever the locale. */
  const csvResponse = (rows: string[][], filename: string) => {
    const csv = "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });
  };

  /**
   * CSV export: no reveal required, and no password column at all. Same org
   * scope as the list, BOM + CRLF so Excel opens it correctly.
   */
  app.get(`${MANAGE_API_PREFIX}/teams/export`, (c) => {
    const rows = [["队伍名", "组织", "组别", "座位", "识别码", "账号"]];
    for (const row of teamRows(currentManager(c))) {
      rows.push([
        row.name,
        row.organization ?? "",
        row.groups.join("、"),
        row.seat ?? "",
        row.code ?? "",
        row.accounts.map((account) => account.username).join("、"),
      ]);
    }
    return csvResponse(rows, `teams-${new Date().toISOString().slice(0, 10)}.csv`);
  });

  /**
   * CSV export WITH passwords: same gate as the reveal route (the caller
   * re-enters the manager's own password), same org scope as the list. One row
   * per account so every password has its own cell; the team-level cells
   * repeat. The plaintext is written into this response only, never logged.
   */
  app.post(`${MANAGE_API_PREFIX}/teams/export-with-passwords`, async (c) => {
    // Compare before touching the account store: a wrong admin password must
    // not decrypt anything.
    const body = await c.req.json().catch(() => null);
    const managerPassword = typeof body?.password === "string" ? body.password : "";
    if (managerPassword === "") return c.json({ error: "密码不能为空" }, 400);
    if (!(await compare(managerPassword, currentManager(c).passwordHash))) {
      return c.json({ error: "管理员密码不正确", reason: "bad-password" }, 403);
    }
    const rows = [["队伍名", "组织", "组别", "座位", "识别码", "账号用户名", "密码"]];
    for (const row of teamRows(currentManager(c))) {
      const teamCells = [
        row.name,
        row.organization ?? "",
        row.groups.join("、"),
        row.seat ?? "",
        row.code ?? "",
      ];
      if (row.accounts.length === 0) {
        // A team with no account still gets its row, with both account cells empty.
        rows.push([...teamCells, "", ""]);
        continue;
      }
      for (const account of row.accounts) {
        // null = this tool never set it; 未知 matches the detail dialog's copy.
        rows.push([...teamCells, account.username, accountsDir.passwordOf(row.id, account.username) ?? "未知"]);
      }
    }
    const date = new Date().toISOString().slice(0, 10);
    return csvResponse(rows, `teams-with-passwords-${date}.csv`);
  });

  /**
   * The list/one-shot shape of an account. This is the only place
   * `tokenSha256`/`passwordHash` are dropped: the UI gets a `hasToken` boolean,
   * and the plaintext token appears solely in a create/reset answer.
   */
  type ManagerRow = {
    username: string;
    role: ManagerRole;
    orgIds: string[];
    orgNames: string[];
    enabled: boolean;
    mustChangePassword: boolean;
    createdAt: string;
    hasToken: boolean;
    /** Own CodeHandler address; empty means "count only". Always empty for a super. */
    printForwardUrl: string;
  };

  const managerRow = (account: Manager): ManagerRow => ({
    username: account.username,
    role: account.role,
    orgIds: [...account.orgIds],
    // An org id whose mirror row is missing renders as the id, never blank.
    orgNames: account.orgIds.map((id) => orgsDir.nameOf(id) ?? id),
    enabled: account.enabled,
    mustChangePassword: account.mustChangePassword,
    createdAt: account.createdAt,
    hasToken: account.tokenSha256 !== "",
    printForwardUrl: account.printForwardUrl,
  });

  /** True for a body keyed by an object (the only shape PATCH accepts). */
  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  /** A JSON body of org ids, or null when the value is not a string array. */
  const orgIdList = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every((id) => typeof id === "string") ? [...value] : null;

  /**
   * One body shape for every write. `username`, `role` and any unknown key are
   * refused rather than ignored: the account name is immutable by design and a
   * silently dropped field would look like a successful edit in the UI.
   */
  const patchKeys = new Set(["password", "orgIds", "enabled", "printForwardUrl"]);

  /** Chinese message for one rejected forward URL. */
  const printUrlError = (reason: "not-a-string" | "too-long" | "invalid"): string => {
    if (reason === "not-a-string") return "转发地址必须是字符串";
    if (reason === "too-long") return `转发地址不能超过 ${MAX_PRINT_FORWARD_URL} 字符`;
    return "转发地址必须是 http:// 或 https:// 开头的合法地址（留空表示只计数）";
  };

  /** 409 body for a print target overlap: which org, and who already holds it. */
  const printConflictBody = (conflicts: PrintConflict[]) => {
    const first = conflicts[0]!;
    return {
      error: `组织 ${first.orgId} 的打印已由管理员「${first.other}」配置转发地址；同一组织只能有一个转发目标`,
      reason: "print-conflict",
      conflicts,
    };
  };

  /**
   * Every managers route is super-only, page included (the page redirects, the
   * API answers 403). requireSuper re-reads the role from the store, so a
   * demotion cannot trail a managers.json edit.
   */
  app.get(`${MANAGE_API_PREFIX}/managers`, requireSuper(() => managers), (c) => {
    return c.json({
      managers: managers.list().map(managerRow),
      // The organisation mirror feeds the multi-select; id + name only.
      orgs: orgsDir.load().map((org) => ({ id: org.id, name: org.name })),
    });
  });

  app.post(`${MANAGE_API_PREFIX}/managers`, requireSuper(() => managers), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) return c.json({ error: "请求格式不正确" }, 400);
    const role = body.role === "super" || body.role === "org" ? body.role : null;
    if (role === null) {
      return c.json({ error: "角色必须是超级管理员或组织管理员", reason: "bad-role" }, 400);
    }
    if (body.orgIds !== undefined && orgIdList(body.orgIds) === null) {
      return c.json({ error: "组织范围必须是组织 id 数组", reason: "bad-orgs" }, 400);
    }
    // A super sees every org: ids sent here are dropped, not an error.
    const orgIds = role === "super" ? [] : (orgIdList(body.orgIds) ?? []);
    const password = typeof body.password === "string" ? body.password : "";
    const result = managers.create({
      username: typeof body.username === "string" ? body.username : "",
      password,
      role,
      orgIds,
    });
    if (!result.ok) {
      if (result.reason === "exists") {
        return c.json({ error: "该账号名已存在", reason: "exists" }, 409);
      }
      if (result.reason === "bad-name") {
        return c.json(
          {
            error: "账号名只能是小写字母、数字、下划线或连字符，2–32 位，且不能是保留名",
            reason: "bad-name",
          },
          400,
        );
      }
      return c.json({ error: `密码至少 ${MIN_PASSWORD_LENGTH} 位`, reason: "weak-password" }, 400);
    }
    // The initial password is plaintext in this request only; the file log must
    // never echo it (registered here, not only in index.ts, so tests see it).
    registerSecret(password);
    // The plaintext token is returned exactly once; only its sha256 is stored.
    return c.json({ manager: managerRow(result.manager), token: result.token });
  });

  app.patch(`${MANAGE_API_PREFIX}/managers/:username`, requireSuper(() => managers), async (c) => {
    const target = managers.get(c.req.param("username") ?? "");
    if (!target) return c.json({ error: "管理员不存在" }, 404);
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body)) return c.json({ error: "请求格式不正确" }, 400);

    const unknown = Object.keys(body).filter((key) => !patchKeys.has(key));
    if (unknown.length > 0) {
      return c.json(
        {
          error: unknown.includes("username") ? "账号名不可修改" : `不支持修改的字段：${unknown.join("、")}`,
          reason: "bad-field",
        },
        400,
      );
    }

    const patch: {
      password?: string;
      orgIds?: string[];
      enabled?: boolean;
      printForwardUrl?: string;
    } = {};
    if (body.password !== undefined) {
      // The store would silently keep the old hash; the caller must see why.
      if (typeof body.password !== "string" || body.password.length < MIN_PASSWORD_LENGTH) {
        return c.json(
          { error: `密码至少 ${MIN_PASSWORD_LENGTH} 位`, reason: "weak-password" },
          400,
        );
      }
      patch.password = body.password;
    }
    if (body.orgIds !== undefined) {
      const orgIds = orgIdList(body.orgIds);
      if (orgIds === null) {
        return c.json({ error: "组织范围必须是组织 id 数组", reason: "bad-orgs" }, 400);
      }
      if (target.role === "super") {
        return c.json({ error: "超级管理员不需要组织范围，请勿修改该字段", reason: "super-orgs" }, 400);
      }
      patch.orgIds = orgIds;
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return c.json({ error: "enabled 必须是布尔值", reason: "bad-enabled" }, 400);
      }
      if (body.enabled === false && target.username === currentManager(c).username) {
        return c.json({ error: "不能停用当前登录的账号", reason: "self-disable" }, 400);
      }
      patch.enabled = body.enabled;
    }
    if (body.printForwardUrl !== undefined) {
      const parsed = normalizePrintForwardUrl(body.printForwardUrl);
      if (!parsed.ok) {
        return c.json({ error: printUrlError(parsed.reason), reason: parsed.reason }, 400);
      }
      // A super never forwards, so a non-empty address is meaningless; clearing
      // a value a hand-edited store left behind is still allowed.
      if (target.role === "super" && parsed.url !== "") {
        return c.json(
          {
            error: "超级管理员不参与打印转发，转发地址只属于组织管理员",
            reason: "super-print-url",
          },
          400,
        );
      }
      patch.printForwardUrl = parsed.url;
    }

    // Scope, enabled and the URL can each start or end an overlap, so the check
    // runs on the record the patch would produce, before anything is written.
    // A patch that touches none of them (a password reset, say) is never blocked
    // by an overlap a hand-edited store already holds.
    const touchesRouting =
      patch.printForwardUrl !== undefined || patch.orgIds !== undefined || patch.enabled !== undefined;
    if (touchesRouting) {
      const conflicts = printForwardConflicts(managers.list(), { ...target, ...patch });
      if (conflicts.length > 0) return c.json(printConflictBody(conflicts), 409);
    }

    const updated = managers.update(target.username, patch);
    if (!updated) {
      // The store refuses a disable that would leave no enabled super. A live
      // session can hardly reach this (self-disable is 400 and the caller is an
      // enabled super), but an interleaved disable from another tab can, so
      // answer 403 instead of pretending the account vanished.
      if (patch.enabled === false && target.role === "super" && target.enabled) {
        return c.json(
          { error: "至少需要保留一名启用的超级管理员，不能停用最后一位", reason: "last-enabled-super" },
          403,
        );
      }
      return c.json({ error: "管理员不存在" }, 404);
    }
    // A super-admin password reset carries the plaintext through this handler;
    // register it so the file log masks that value from now on.
    if (patch.password !== undefined) registerSecret(patch.password);
    return c.json({ manager: managerRow(updated) });
  });

  app.delete(`${MANAGE_API_PREFIX}/managers/:username`, requireSuper(() => managers), (c) => {
    const username = c.req.param("username") ?? "";
    const target = managers.get(username);
    // The store returns false for an unknown name and for the last super
    // alike; the lookup above is what tells those two answers apart.
    if (!target) return c.json({ error: "管理员不存在" }, 404);
    if (target.role === "super" && managers.list().filter((m) => m.role === "super").length <= 1) {
      return c.json({ error: "至少需要保留一名超级管理员", reason: "last-super" }, 403);
    }
    if (target.username === currentManager(c).username) {
      return c.json({ error: "不能删除当前登录的账号", reason: "self-delete" }, 400);
    }
    if (!managers.remove(username)) {
      return c.json({ error: "至少需要保留一名超级管理员", reason: "last-super" }, 403);
    }
    // The record is gone, so the gateway token it held no longer resolves.
    return c.json({ ok: true });
  });

  app.post(`${MANAGE_API_PREFIX}/managers/:username/token`, requireSuper(() => managers), (c) => {
    const reset = managers.resetToken(c.req.param("username") ?? "");
    if (!reset) return c.json({ error: "管理员不存在" }, 404);
    // Plaintext once; the previous token stops matching immediately.
    return c.json({ token: reset.token });
  });

  app.get(`${MANAGE_API_PREFIX}/settings`, requireSuper(() => managers), (c) => {
    return c.json(safeSettingsView(cfg()));
  });

  app.put(`${MANAGE_API_PREFIX}/settings`, requireSuper(() => managers), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = settingsPatchSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: "配置格式不正确，请检查各字段后重试" }, 400);
    }
    const before = cfg();
    // The contest id is write-once: refuse a different value before anything is
    // written, otherwise the balloon poller would silently switch contests.
    const mutable = assertContestIdMutable(before, parsed.data);
    if (!mutable.ok) {
      return c.json(
        {
          error: "contest id locked",
          message: "比赛 ID 已锁定，设置后不可修改；如需更换请先清空比赛数据",
        },
        403,
      );
    }
    let updated: Config;
    try {
      updated = applySettingsPatch(before, parsed.data, settingsPathFor(dataDir));
    } catch (err) {
      log.error("admin", "settings update failed:", err instanceof Error ? err.message : err);
      return c.json({ error: "保存失败，请稍后重试" }, 500);
    }
    // Hot reload: the file is already written above, so a failing listener must
    // never turn a successful save into an error response (ConfigStore logs it).
    configStore.replace(updated);
    // Both secrets were just in plaintext on this request; register them so the
    // file log masks a rotated print token or DOMjudge password from now on.
    registerSecret(updated.print.token);
    registerSecret(updated.domjudge.adminPassword);
    // First time the contest id lands (empty → non-empty, or a new id after a
    // purge): pull the team table once in the background. The PUT must not wait
    // on DOMjudge, and a failure here must not fail the save.
    const beforeId = before.balloon?.contestId?.trim() ?? "";
    const afterId = updated.balloon?.contestId?.trim() ?? "";
    const client = deps?.djClient;
    // A skipped background run must not be reported as "已保存，立即生效": the
    // table it was supposed to refresh is still stale (decision 9).
    let backgroundSyncSkipped = false;
    if (afterId && afterId !== beforeId && client) {
      // A sync already running for the old id can't be repurposed: the team
      // table would stay stale for the new id, so at least say so.
      if (teamSyncInFlight) {
        backgroundSyncSkipped = true;
        log.warn("admin", "上一次队伍同步仍在进行，本次变更未触发自动同步，请稍后手动同步");
      } else {
        teamSyncInFlight = true;
        void runDirectorySync(client, afterId)
          .then((report) =>
            log.info(
              "admin",
              `比赛 ID 已设置，后台自动同步队伍完成：共 ${report.teams} 支队伍、${report.accounts} 个账号、${report.teamsWithoutOrg} 支无组织队伍`,
            ),
          )
          .catch((err) => log.warn("admin", "后台自动同步队伍失败:", err instanceof Error ? err.message : err))
          .finally(() => {
            teamSyncInFlight = false;
          });
      }
    }
    // Password fields are write-only and never echoed back.
    const note = backgroundSyncSkipped
      ? "设置已保存，但数据表未刷新，请点「立即同步」"
      : "已保存，立即生效";
    return c.json({
      ...safeSettingsView(updated),
      note,
      ...(backgroundSyncSkipped ? { backgroundSync: "skipped" as const } : {}),
    });
  });

  /**
   * Manual directory pull from the settings page. Shares the in-flight flag
   * with the first-contestId background sync: a second run must answer 409, not
   * queue or return the other run's report (two identical reports would read as
   * "my click succeeded"). The PUT that lands a contest id is fire-and-forget,
   * so this is also the retry path when that background run failed.
   */
  app.post(`${MANAGE_API_PREFIX}/settings/sync`, requireSuper(() => managers), async (c) => {
    const client = deps?.djClient;
    if (!client) return c.json({ error: "DOMjudge 客户端不可用，请稍后重试" }, 503);
    if (teamSyncInFlight) {
      return c.json({ error: "已有同步正在进行，请稍候再试", reason: "sync-in-flight" }, 409);
    }
    teamSyncInFlight = true;
    try {
      const report = await runDirectorySync(client, cfg().balloon.contestId.trim());
      return c.json(report);
    } catch (err) {
      // A required read (organizations/teams) failed; the sync wrote nothing.
      log.warn("admin", "手动同步失败:", err instanceof Error ? err.message : err);
      return c.json({ error: "同步失败，请检查 DOMjudge 连接后重试" }, 502);
    } finally {
      teamSyncInFlight = false;
    }
  });

  /**
   * The gateway call log, newest first, capped at the 50 rows the page shows.
   * The rows carry no token: `path` is upstream-facing (see gateway/audit.ts).
   */
  app.get(`${MANAGE_API_PREFIX}/gateway-audit`, requireSuper(() => managers), (c) => {
    return c.json({ calls: audit.list().slice(0, 50) });
  });

  /**
   * Wipe every value pulled from DOMjudge and unlock the contest id: the
   * balloon poller stops (contestId is now "") and a different contest can be
   * configured. settings.json and secret.key survive — only the balloon id is
   * reset. Gated by the `${MANAGE_API_PREFIX}/*` auth middleware, which also rejects any
   * mutating request whose Origin/Referer is not this server.
   *
   * The purge is not transactional: an archive dir may already be gone while
   * the settings rewrite fails. The error copy therefore says part of the data
   * is gone and asks the operator to click purge again (it is safe to repeat).
   */
  app.post(`${MANAGE_API_PREFIX}/data/purge`, requireSuper(() => managers), (c) => {
    // A directory sync that is still awaiting DOMjudge would write teams.json
    // and directory-accounts.json back after this wipe. Refuse the whole purge
    // before any side effect (poller stop, store write, settings rewrite): the
    // operator can retry immediately once the sync finishes. Same lock and copy
    // as /settings/sync; no queueing.
    if (teamSyncInFlight) {
      return c.json({ error: "已有同步正在进行，请稍候再试", reason: "sync-in-flight" }, 409);
    }
    // Exactly the eight pulled stores, in report order (Task 14 asserts the
    // list). organisations.json, managers.json, settings.json and secret.key
    // are deliberately absent: they are not contest data and must keep working.
    const targets: PurgeTarget[] = [
      { name: "teams", store: teamsDir.store as JsonStore<unknown> },
      { name: "accounts", store: accountsDir.store as JsonStore<unknown> },
      { name: "team-codes", store: codes.store as JsonStore<unknown> },
      { name: "login-history", store: loginHistory.store as JsonStore<unknown> },
      { name: "login-requests", store: loginRequests.store as JsonStore<unknown> },
      { name: "balloons", store: balloonTasks as JsonStore<unknown> },
      { name: "prints", store: printLog.store as JsonStore<unknown> },
      { name: "gateway-audit", store: audit.store as JsonStore<unknown> },
    ];
    let report: PurgeReport | null = null;
    let partialError: unknown = null;
    // Stop the poller BEFORE the wipe: stopping only after balloonTasks.save([])
    // left a window in which a poll that was already past its generation check
    // could write its stale snapshot back over the emptied file. stop() is
    // synchronous and bumps the generation, so from here on no poll can reach a
    // store write (the reconcile loop and refresh()/ack() all re-check it).
    deps?.balloonService?.stop();
    try {
      report = purgePulledData({
        dataDir,
        liveCfg: cfg(),
        targets,
        // Live config: adopt the rewritten settings.json so every request sees
        // an empty contestId and the onChange listener reconfigures the poller.
        resetContestId: (next) => configStore.replace(next),
      });
    } catch (err) {
      partialError = err;
    }
    // The emptied id already stops reconfigure(); this also covers the case
    // where the live store was out of step with disk, and guarantees nothing
    // is scheduled when the response returns (it is idempotent: the first
    // stop() above is the one the race argument depends on).
    deps?.balloonService?.stop();
    // The purge writes through each bare store, bypassing the directories'
    // write paths, so their snapshots must be dropped before the next read.
    teamsDir.invalidate();
    codes.invalidate();
    if (partialError || !report) {
      log.error("admin", "data purge failed:", partialError instanceof Error ? partialError.message : partialError);
      return c.json({ error: "清空数据失败，已清空部分数据，请再次点击清空" }, 500);
    }
    return c.json(report);
  });

  app.get(`${MANAGE_API_PREFIX}/login-history`, (c) => {
    const manager = currentManager(c);
    const raw = c.req.query("limit");
    const limit = raw === undefined ? 100 : Number(raw);
    if (raw !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      return c.json({ error: "limit must be a positive number" }, 400);
    }
    // Enrich each row from the directory (the team id is the shared key now);
    // teams/accounts may have been deleted since the login, so both may be null.
    // Both directories are read ONCE for the page: a history page holds up to
    // 500 rows and JsonStore parses the whole file on every load.
    const teamsById = new Map(teamsDir.load().map((team) => [team.id, team]));
    // Account keys are `teamId\u0000username` (see directory/accounts.ts); the
    // first team-role account per team is the one a single-account login uses.
    const primaryAccountByTeam = new Map<string, string>();
    for (const [key, account] of Object.entries(accountsDir.all())) {
      if (account.roles.length === 0 || !account.roles.every((role) => role === "team")) continue;
      const teamId = key.slice(0, key.indexOf("\u0000"));
      if (!primaryAccountByTeam.has(teamId)) primaryAccountByTeam.set(teamId, account.username);
    }
    // Scope first, then apply the limit: a row's org is the second hop
    // (teamId → directory), and a login whose team is unknown has no org, so it
    // is super-only rather than attributed by a name. Limiting the read first
    // would let other orgs' logins fill the page and hide the caller's own.
    const rows = loginHistory
      .list(500)
      .flatMap((e) => {
        const team = teamsById.get(e.teamId);
        if (!inScope(manager, team?.orgId ?? null)) return [];
        return [
          {
            ...e,
            teamName: team?.displayName?.trim() || team?.name || null,
            djUsername: primaryAccountByTeam.get(e.teamId) ?? null,
          },
        ];
      })
      .slice(0, Math.min(Math.trunc(limit), 500));
    return c.json(rows);
  });

  /**
   * Approval requests for logins outside the window (see auth/loginRequests):
   * `pending` is the admin's work queue, `recent` the decided history
   * (newest first, capped so the payload stays small mid-contest).
   *
   * Scoped before the split: an org admin's queue and history hold only its own
   * requests, and a row with no org is super-only. Otherwise the same data the
   * overview hides would still be readable here.
   */
  app.get(`${MANAGE_API_PREFIX}/login-requests`, (c) => {
    const manager = currentManager(c);
    const all = loginRequests.listAll().filter((row) => inScope(manager, row.orgId));
    // Stable: requestedAt desc, ties keep store order (newest created first).
    const recent = all
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.status !== "pending")
      .sort((a, b) => b.r.requestedAt.localeCompare(a.r.requestedAt) || a.i - b.i)
      .slice(0, 50)
      .map(({ r }) => r);
    return c.json({ pending: all.filter((r) => r.status === "pending"), recent });
  });

  app.post(`${MANAGE_API_PREFIX}/login-requests/:id/decision`, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const decision = body?.decision;
    if (decision !== "approved" && decision !== "rejected") {
      return c.json({ error: "decision must be approved or rejected" }, 400);
    }
    const request = loginRequests.get(c.req.param("id"));
    // Unknown id → 404 (nothing to leak). A row in another org → 403: it really
    // exists, the caller is simply not allowed, and a silent 404 would look like
    // a typo while a silent no-op would leave the admin believing it worked.
    if (!request) return c.json({ error: "login request not found" }, 404);
    if (!inScope(currentManager(c), request.orgId)) {
      return c.json({ error: "forbidden", message: "没有权限处理其他组织的登录请求" }, 403);
    }
    // decide() only mutates pending requests, so an already-decided id surfaces
    // as 404 instead of silently overwriting a previous decision.
    const updated = loginRequests.decide(request.id, decision);
    if (!updated) return c.json({ error: "login request not found" }, 404);
    return c.json(updated);
  });

  /**
   * Live admin stream. `bus.publish("admin", …)` is ONE shared channel, so every
   * subscriber is called for every payload; the scope check is what keeps
   * another org's login request (team name, code, IP) or balloon off this
   * admin's stream. A frame whose owner cannot be resolved is dropped for an org
   * admin (see eventInScope) rather than written and hoped about.
   */
  app.get(`${MANAGE_API_PREFIX}/events`, (c) => {
    const manager = currentManager(c);
    // Directory read per attribute-able frame only (balloon events are rare);
    // an unresolved team is null, i.e. super-only.
    const orgOf = (teamId: string): string | null => teamsDir.get(teamId)?.orgId ?? null;
    return streamSSE(c, async (stream) => {
      const unsub = bus.subscribe("admin", (e) => {
        if (!eventInScope(manager, e.data, orgOf)) return;
        void stream.writeSSE({
          event: e.event,
          data: JSON.stringify(e.data),
        });
      });
      c.req.raw.signal.addEventListener("abort", unsub);
      // keep the stream open until the client disconnects
      while (true) {
        await stream.writeSSE({ event: "ping", data: String(Date.now()) });
        await stream.sleep(15_000);
      }
    });
  });

  const gatewayDeps: GatewayDeps = { managers: () => managers, cfg, audit, ipOf: requestIp };

  // ==== 具体路由挂载到此为止：以下兜底与网关必须保持在最后 ====
  registerFallbacks(app, { gateway: gatewayDeps, manage: true });
  return app;
}
