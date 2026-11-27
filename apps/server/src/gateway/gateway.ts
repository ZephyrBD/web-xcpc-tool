import type { Context } from "hono";
import type { Config } from "../config";
import type { ManagerStore } from "../managers/store";
import { appPath } from "../domjudge/proxy";
import { log } from "../log/logger";
import type { GatewayAudit, GatewayCall } from "./audit";

/**
 * Hard ceiling for one upstream call (30 s, kept deliberately tight). Gateway
 * calls are DOMjudge API reads/writes that should answer in well under a
 * second; a caller that hangs holds a proxied connection and, worse, a PHP
 * worker upstream. The bound therefore sits below the print-forward path's
 * 60 s (`print/forward.ts`), which waits on an external CodeHandler.
 */
export const GATEWAY_TIMEOUT_MS = 30_000;

/** Hop-by-hop headers, which describe one connection and must not be relayed. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Request headers that never reach upstream: hop-by-hop, the caller's Host and
 * identity, Content-Length (the body is re-streamed, so a stale length would
 * produce a duplicate header and upstream 400s on POSTs), and the forwarded-IP
 * headers (a caller must not write its own address into upstream records).
 */
const DROP_REQUEST = new Set([
  ...HOP_BY_HOP,
  "host",
  "cookie",
  "authorization",
  "content-length",
  "x-forwarded-for",
  "x-real-ip",
]);

/**
 * Response headers that never reach the caller. `content-encoding` goes because
 * fetch already decompressed the body, and `content-length` with it: the body
 * leaves here as a stream (so Bun emits chunked), and an upstream length that
 * describes compressed bytes would be wrong once `content-encoding` is gone.
 */
const DROP_RESPONSE = new Set([...HOP_BY_HOP, "content-encoding", "content-length"]);

export type GatewayDeps = {
  managers: () => ManagerStore;
  cfg: () => Config;
  audit: GatewayAudit;
  fetchImpl?: typeof fetch;
  ipOf?: (c: Context) => string | null;
};

/**
 * The upstream path for a gateway remainder: a single leading slash, no
 * trailing slash, and the optional `api/v4` shape stripped so both caller
 * conventions reach the same upstream URL.
 */
export function gatewayUpstreamPath(rest: string): string {
  const withoutApi = rest.replace(/^\/+/, "").replace(/^api\/v4(?=\/|$)/, "");
  const tail = withoutApi.replace(/^\/+/, "").replace(/\/+$/, "");
  return tail === "" ? "/" : `/${tail}`;
}

/**
 * The path still to forward, i.e. everything after the manager and token
 * segments. Hono 4.13 leaves `c.req.param("*")` undefined even for
 * `/:manager/:token/*` (measured), so the path itself is the source of truth;
 * slicing by segment count also keeps encoded segments from shifting the cut.
 */
function gatewayRestOf(c: Context): string {
  return appPath(c).split("/").slice(3).join("/");
}

/**
 * Resolves `.`/`..` segments (and their percent-encoded spellings) and refuses
 * anything that would leave the API root. Upstream decodes before routing, so
 * `%2e%2e` is as dangerous as `..`; a segment that decodes to a separator
 * (`%2f`, `%5c`) is refused for the same reason. Returns null on escape or a
 * malformed escape.
 */
function containPath(path: string): string | null {
  const kept: string[] = [];
  for (const segment of path.split(/[/\\]+/)) {
    if (segment === "" || segment === ".") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "" || decoded === ".") continue;
    if (decoded === "..") {
      if (kept.length === 0) return null;
      kept.pop();
      continue;
    }
    if (decoded.includes("/") || decoded.includes("\\")) return null;
    kept.push(segment);
  }
  return kept.join("/");
}

export type GatewayTarget =
  | { ok: true; url: string }
  | { ok: false; status: 400 | 502; error: string };

/**
 * Builds `{baseUrl}/api/v4/{contained}` — always from the configured base plus
 * the normalized path, never from user input as a URL. The final assertion is
 * belt and braces: the resolved URL must keep the base's origin and stay under
 * the API root, so neither `..` nor an encoded separator can retarget the host.
 */
export function gatewayUpstreamTarget(cfg: Config, rest: string, search: string): GatewayTarget {
  const contained = containPath(gatewayUpstreamPath(rest));
  if (contained === null) return { ok: false, status: 400, error: "invalid path" };

  const baseUrl = cfg.domjudge.baseUrl.trim().replace(/\/+$/, "");
  if (baseUrl === "") return { ok: false, status: 502, error: "domjudge not configured" };
  const rootPath = `${baseUrl}/api/v4/`;

  let root: URL;
  let target: URL;
  try {
    root = new URL(rootPath);
    target = new URL(`${contained}${search}`, root);
  } catch {
    return { ok: false, status: 502, error: "domjudge not configured" };
  }
  if (target.origin !== root.origin || !target.pathname.startsWith(root.pathname)) {
    return { ok: false, status: 400, error: "invalid path" };
  }
  return { ok: true, url: target.toString() };
}

/** Cookie-borne tokens: `token=<value>`, and xcpc-tools' bare `<value>` form. */
function cookieTokens(header: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const value = part.trim();
    if (value === "") continue;
    const eq = value.indexOf("=");
    if (eq === -1) {
      out.push(value);
      continue;
    }
    if (value.slice(0, eq).trim() === "token") {
      const token = value.slice(eq + 1).trim();
      if (token !== "") out.push(token);
    }
  }
  return out;
}

/**
 * Every token the request carries, highest priority first: the URL segment,
 * then Authorization (Bearer or bare), then Cookie. handleGateway walks this
 * list, so a stale URL segment still lets a valid header through.
 */
function tokenCandidates(c: Context, tokenSegment: string): string[] {
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    const token = (raw ?? "").trim();
    if (token !== "" && !out.includes(token)) out.push(token);
  };
  push(tokenSegment);

  const authorization = c.req.header("authorization")?.trim() ?? "";
  if (authorization !== "") push(authorization.replace(/^Bearer\s+/i, ""));

  for (const token of cookieTokens(c.req.header("cookie"))) push(token);
  return out;
}

/** The preferred token on this request: URL segment, else Authorization, else Cookie. */
export function gatewayTokenOf(c: Context, tokenSegment: string): string {
  return tokenCandidates(c, tokenSegment)[0] ?? "";
}

/** What a redacted token reads as in the audit path. */
const REDACTED_TOKEN = "<识别Token>";

/**
 * The upstream path with every token candidate removed: the raw value and its
 * `encodeURIComponent` form, because a caller can put the token in the query
 * string (`?token=…`) and the audit must not store it in plaintext.
 */
function redactPath(path: string, candidates: string[]): string {
  let out = path;
  for (const token of candidates) {
    out = out.split(token).join(REDACTED_TOKEN);
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = out.split(encoded).join(REDACTED_TOKEN);
  }
  return out;
}

/**
 * True when one candidate resolves to an enabled manager with exactly this
 * name. `findByToken` rejects unknown and disabled managers alike; the name
 * check keeps a valid token from acting through another manager's URL.
 */
function resolveManager(managers: ManagerStore, managerName: string, candidates: string[]): boolean {
  for (const token of candidates) {
    const manager = managers.findByToken(token);
    if (manager && manager.username === managerName) return true;
  }
  return false;
}

/** Same encoding DjClient uses for its admin calls. */
function basicAuth(cfg: Config): string {
  return "Basic " + Buffer.from(`${cfg.domjudge.adminUser}:${cfg.domjudge.adminPassword}`).toString("base64");
}

/** The caller's headers minus everything private, plus the admin credentials. */
function upstreamHeaders(raw: Headers, cfg: Config): Headers {
  const headers = new Headers(raw);
  for (const name of DROP_REQUEST) headers.delete(name);
  headers.set("authorization", basicAuth(cfg));
  return headers;
}

/**
 * Status, status text and body stream exactly as upstream answered; only the
 * headers that would misdescribe a decompressed body are removed.
 */
function passthrough(upstream: Response): Response {
  const headers = new Headers(upstream.headers);
  for (const name of DROP_RESPONSE) headers.delete(name);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/** An audit write must never turn a proxied call into an error of its own. */
function record(deps: GatewayDeps, row: GatewayCall): void {
  try {
    deps.audit.append(row);
  } catch (err) {
    // File name and error only: the row carries the caller's path, and a failed
    // write is still real news (silently dropping it hid an EPERM rename).
    log.warn(
      "gateway",
      `审计写入失败 (${deps.audit.file}):`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Audit status for a call whose caller went away before the upstream answer
 * arrived (nginx's "client closed request"). The call still happened, so it is
 * audited; the aborted response itself is dropped.
 */
const CLIENT_CLOSED = 499;

/**
 * Full pass-through to DOMjudge's API: `/wxt/{manager}/{token}/{rest}` (with or
 * without an explicit `api/v4`) becomes `{baseUrl}/api/v4/{rest}`, methods,
 * bodies, queries and responses verbatim, upstream credentials injected.
 *
 * Token resolution walks URL segment → Authorization → Cookie. An unknown
 * manager, a disabled one and a stale token all answer the very same 401, and
 * every attempt — including refusals, upstream failures and caller aborts — is
 * audited.
 */
export async function handleGateway(c: Context, deps: GatewayDeps): Promise<Response> {
  const managerName = c.req.param("manager") ?? "";
  const tokenSegment = c.req.param("token") ?? "";
  const rest = gatewayRestOf(c);
  const method = c.req.method;
  const search = new URL(c.req.url).search;
  // Resolved once: the same list authenticates the call and tells the audit
  // which values to redact, so auth and redaction can never disagree.
  const candidates = tokenCandidates(c, tokenSegment);
  const base: Omit<GatewayCall, "status"> = {
    manager: managerName,
    method,
    // Upstream-facing and token-free: the audit file must never hold the token,
    // even when downstream repeats it in the query string.
    path: redactPath(gatewayUpstreamPath(rest) + search, candidates),
    at: new Date().toISOString(),
    ip: deps.ipOf?.(c) ?? null,
  };

  if (!resolveManager(deps.managers(), managerName, candidates)) {
    record(deps, { ...base, status: 401 });
    return c.json({ error: "unauthorized" }, 401);
  }

  const cfg = deps.cfg();
  const target = gatewayUpstreamTarget(cfg, rest, search);
  if (!target.ok) {
    record(deps, { ...base, status: target.status });
    return c.json({ error: target.error }, target.status);
  }

  let upstream: Response;
  try {
    // redirect:"manual" keeps 3xx replies (and their Set-Cookie) verbatim
    // instead of following them to a location the caller cannot see.
    //
    // The caller's signal is combined with the gateway deadline rather than
    // replaced by it: a browser cancel (or an xcpc-tools fetch giving up) must
    // release the upstream connection immediately, not pin a PHP worker for the
    // full 30 s.
    upstream = await (deps.fetchImpl ?? fetch)(target.url, {
      method,
      headers: upstreamHeaders(c.req.raw.headers, cfg),
      body: method === "GET" || method === "HEAD" ? undefined : (c.req.raw.body ?? undefined),
      redirect: "manual",
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(GATEWAY_TIMEOUT_MS)]),
    });
  } catch (err) {
    // The logged URL gets the same redaction as the audit row: a token repeated
    // in the query string must not reach the log file either.
    const loggedUrl = redactPath(target.url, candidates);
    // A caller abort is not an upstream failure: the call happened, so it is
    // audited (499 says who left), logged quietly, and the dead response dropped.
    if (c.req.raw.signal.aborted) {
      log.info("gateway", `调用方已断开: ${loggedUrl}`);
      record(deps, { ...base, status: CLIENT_CLOSED });
      // Not a Hono StatusCode, so the response is built directly.
      return new Response(null, { status: CLIENT_CLOSED });
    }
    log.error("gateway", `上游请求失败: ${loggedUrl}`, err instanceof Error ? err.message : err);
    record(deps, { ...base, status: 502 });
    return c.json({ error: "upstream error" }, 502);
  }

  record(deps, { ...base, status: upstream.status });
  return passthrough(upstream);
}
