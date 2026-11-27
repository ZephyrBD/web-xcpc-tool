import { compare } from "bcryptjs";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "../config";
import { CONTEXT_PATH } from "../config";
import { signAdminToken, verifyAdminToken } from "../auth/token";
import { appPath } from "../domjudge/proxy";
import type { Manager, ManagerStore } from "../managers/store";
import type { Deps } from "../server";

export { verifyAdminToken };

export const ADMIN_COOKIE = "cxtool-admin";

/** JSON API version segment. Pages and assets carry none. */
export const API_VERSION = "v2";
export const MANAGE_API_PREFIX = `/manage/api/${API_VERSION}`;

/** What requireAdmin stores for the request: the account behind the token. */
export type AdminVars = { Variables: { manager: Manager } };

/** Fixed messages so responses never reveal whether the username exists. */
const LOGIN_FAILED = "用户名或密码不对，再试一次？";
const RATE_LIMITED = "尝试太频繁了，请稍等几分钟再试";
const UNAUTHORIZED = "未登录或登录已过期";
const FORBIDDEN = "没有权限执行此操作";

/**
 * Per-IP failed-login limiter, in memory (lost on restart — acceptable for a
 * single-process contest tool). Sliding window: an IP is blocked once it has
 * 5+ failures in the trailing 60 seconds; entries are pruned after 10 minutes.
 */
export class LoginRateLimiter {
  private failures = new Map<string, number[]>();

  private static readonly WINDOW_MS = 60_000;
  private static readonly MAX_FAILURES = 5;
  private static readonly PRUNE_AFTER_MS = 10 * 60_000;

  recordFailure(ip: string, now = Date.now()): void {
    const list = (this.failures.get(ip) ?? []).filter(
      (t) => now - t < LoginRateLimiter.PRUNE_AFTER_MS,
    );
    list.push(now);
    this.failures.set(ip, list);
  }

  isBlocked(ip: string, now = Date.now()): boolean {
    const list = this.failures.get(ip);
    if (!list) return false;
    const recent = list.filter((t) => now - t < LoginRateLimiter.WINDOW_MS);
    if (recent.length === 0) {
      this.failures.delete(ip);
      return false;
    }
    return recent.length >= LoginRateLimiter.MAX_FAILURES;
  }
}

export function clientIpOf(c: Context, deps?: Partial<Deps>): string {
  return (
    deps?.server?.requestIP(c.req.raw)?.address ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/**
 * Both getters rather than snapshots: the config store hot-reloads and the
 * manager store re-reads managers.json on every call, so credential edits
 * apply immediately. The cookie path is pinned to the fixed /wxt mount.
 *
 * Unknown username, disabled account and a wrong password all return the same
 * 401 body; `compare` still runs for a disabled account so the response time
 * does not tell them apart either.
 */
export function createAdminLoginHandler(
  managers: () => ManagerStore,
  cfg: () => Config,
  deps?: Partial<Deps>,
  limiter: LoginRateLimiter = new LoginRateLimiter(),
): MiddlewareHandler {
  return async (c) => {
    const ip = clientIpOf(c, deps);
    if (limiter.isBlocked(ip)) {
      return c.json({ error: RATE_LIMITED }, 429);
    }
    const body = await c.req.json().catch(() => null);
    const username = typeof body?.username === "string" ? body.username : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const manager = username ? managers().get(username) : null;
    const passwordOk = manager ? await compare(password, manager.passwordHash) : false;
    if (!manager || !manager.enabled || !passwordOk) {
      limiter.recordFailure(ip);
      return c.json({ error: LOGIN_FAILED }, 401);
    }
    const token = await signAdminToken(cfg().jwt.secret, cfg().jwt.ttlSeconds, manager.username);
    // The admin UI always lives under /wxt, so the cookie is scoped there.
    const cookiePath = `${CONTEXT_PATH}/`;
    c.header("Set-Cookie", `${ADMIN_COOKIE}=${token}; Path=${cookiePath}; HttpOnly; SameSite=Strict`);
    return c.json({ token });
  };
}

/**
 * CSRF guard for every mutating (non-GET/HEAD) API request, whose auth may come
 * from the admin cookie. The cookie is SameSite=Strict, but a same-site sibling
 * (or a browser that drops the attribute) can still fire a cross-origin
 * form/fetch, so the browser-supplied Origin (or Referer when Origin is absent)
 * must name this very scheme+host — a cross-origin page could otherwise purge a
 * contest's data or rewrite its settings.
 *
 * Expected hosts: the Host header, x-forwarded-host (set by a reverse proxy
 * that rewrites Host), and always the request URL's own host — HTTP/1.1
 * requires Host but an HTTP/1.0 client may omit it, and the URL still knows.
 * Expected scheme: x-forwarded-proto when a reverse proxy set it, else the
 * request URL's own protocol.
 *
 * A request with neither Origin nor Referer (curl, server-side callers) is
 * not a browser cross-site request and is allowed — those callers already
 * hold the token. Returns false when the request must be rejected.
 */
export function isSameOriginRequest(req: Request): boolean {
  const source = req.headers.get("origin") ?? req.headers.get("referer");
  if (!source) return true;
  let requestUrl: URL;
  try {
    requestUrl = new URL(req.url);
  } catch {
    // Without a parseable request URL there is nothing to compare against.
    return false;
  }
  const hosts = [
    req.headers.get("host"),
    req.headers.get("x-forwarded-host"),
    requestUrl.host,
  ].filter((h): h is string => !!h);
  const proto = (
    req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
    requestUrl.protocol.replace(/:$/, "")
  ).toLowerCase();
  try {
    const url = new URL(source);
    return hosts.includes(url.host) && url.protocol.replace(/:$/, "").toLowerCase() === proto;
  } catch {
    // "null" (sandboxed iframe, data: URL) or a malformed value: never
    // treat it as same-origin.
    return false;
  }
}

/** Methods that can change server state and therefore need the origin check. */
export function isMutatingMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m !== "GET" && m !== "HEAD" && m !== "OPTIONS";
}

/** Same 403 body for every rejected cross-origin mutation. */
export const CROSS_ORIGIN_FORBIDDEN = "cross-origin forbidden";

/**
 * Hono routes under the fixed /wxt mount, so `c.req.path` there is
 * `/wxt/manage/api/v2/...` while the handlers compare against the prefix
 * without the mount. `appPath` strips the mount (no-op when served unmounted),
 * keeping every path comparison correct in both shapes.
 */
const apiPath = (c: Context): string => appPath(c);

/**
 * The one session-resolution path. The token names a username (`sub`), but the
 * account is re-read from the store on every call: a deleted or disabled
 * manager loses access at once, without waiting for the JWT to expire. Both
 * `requireAdmin` (JSON API) and the console page routes use it, so a page and
 * an API request can never disagree about who is signed in.
 *
 * An empty token never reaches the JWT verifier — it is the absent-cookie
 * case, not a malformed one.
 */
export async function resolveManager(
  token: string,
  managers: ManagerStore,
  cfg: Config,
): Promise<Manager | null> {
  const payload = token ? await verifyAdminToken(cfg.jwt.secret, token) : null;
  if (!payload) return null;
  const manager = managers.get(payload.sub);
  return manager && manager.enabled ? manager : null;
}

/**
 * Auth for every `${MANAGE_API_PREFIX}/*` route. Callers must register the
 * login and password routes BEFORE `app.use` with this middleware — Hono
 * applies middleware only to routes registered after it, and those two are the
 * ones a `mustChangePassword` account is allowed to reach.
 */
export function requireAdmin(managers: () => ManagerStore, cfg: () => Config): MiddlewareHandler {
  return async (c, next) => {
    let token = "";
    const auth = c.req.header("authorization");
    if (auth?.startsWith("Bearer ")) token = auth.slice(7);
    if (!token) token = getCookie(c, ADMIN_COOKIE) ?? "";
    // EventSource cannot set headers, so SSE also accepts ?token=.
    if (!token && c.req.method === "GET" && apiPath(c) === `${MANAGE_API_PREFIX}/events`) {
      token = c.req.query("token") ?? "";
    }
    const manager = await resolveManager(token, managers(), cfg());
    if (!manager) return c.json({ error: UNAUTHORIZED }, 401);
    c.set("manager", manager);
    // CSRF: every mutating admin call must come from this very origin.
    // Checked AFTER auth so an anonymous probe learns nothing about its token.
    if (isMutatingMethod(c.req.method) && !isSameOriginRequest(c.req.raw)) {
      return c.json({ error: CROSS_ORIGIN_FORBIDDEN }, 403);
    }
    await next();
  };
}

/**
 * Super-admin-only routes. Must run after requireAdmin (it reads the account
 * that middleware put on the context); the role is re-read from the store so
 * the check never trails a managers.json edit.
 */
export function requireSuper(managers: () => ManagerStore): MiddlewareHandler {
  return async (c, next) => {
    const current = currentManager(c);
    const stored = managers().get(current.username);
    if (!stored || stored.role !== "super") return c.json({ error: FORBIDDEN }, 403);
    c.set("manager", stored);
    await next();
  };
}

/**
 * Page-route gate: an account that still has its bootstrap password may only
 * reach the password page. Those page routes are registered above this
 * middleware (Hono ordering), so the redirect target itself stays reachable.
 */
export function requirePasswordChangedPage(): MiddlewareHandler {
  return async (c, next) => {
    if (currentManager(c).mustChangePassword) {
      return c.redirect(`${CONTEXT_PATH}/manage/password`, 302);
    }
    await next();
  };
}

/** API gate with the same meaning; login and password are registered above it. */
export function requirePasswordChangedApi(): MiddlewareHandler {
  return async (c, next) => {
    if (currentManager(c).mustChangePassword) {
      return c.json({ error: "must-change-password" }, 403);
    }
    await next();
  };
}

/**
 * The account requireAdmin stored for this request. A missing value means the
 * route was registered without the auth middleware — a wiring bug, so 500.
 */
export function currentManager(c: Context): Manager {
  const manager = c.get("manager") as Manager | undefined;
  if (!manager) throw new Error("currentManager: requireAdmin did not run for this route");
  return manager;
}

/** Test helper: mint Authorization headers for a real manager account. */
export async function adminAuthHeaders(
  cfg: Config,
  managers: ManagerStore,
  username = "admin",
): Promise<Record<string, string>> {
  const manager = managers.get(username);
  if (!manager) throw new Error(`adminAuthHeaders: unknown manager "${username}"`);
  const token = await signAdminToken(cfg.jwt.secret, cfg.jwt.ttlSeconds, manager.username);
  return { authorization: `Bearer ${token}` };
}
