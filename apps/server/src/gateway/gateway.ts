import type { Context } from "hono";
import type { Config } from "../config";
import type { Manager, ManagerStore } from "../managers/store";
import { inScope } from "../admin/scope";
import { appPath } from "../domjudge/proxy";
import { log } from "../log/logger";
import type { GatewayAudit, GatewayCall } from "./audit";
import {
  allowedGroupIds,
  balloonTeamId,
  buildRoster,
  filterAwards,
  filterBalloonList,
  filterGroupList,
  filterOrganizationList,
  filterScoreboard,
  filterSubmissionList,
  filterTeamList,
  parseScopedRoute,
  rosterInScope,
  submissionTeamId,
  teamOrganization,
  type Roster,
} from "./scope";

/**
 * Hard ceiling for one upstream call (30 s, kept deliberately tight). Gateway
 * calls are DOMjudge API reads/writes that should answer in well under a
 * second; a caller that hangs holds a proxied connection and, worse, a PHP
 * worker upstream. The bound therefore sits below the print-forward path's
 * 60 s (`print/forward.ts`), which waits on an external CodeHandler.
 */
export const GATEWAY_TIMEOUT_MS = 30_000;

/**
 * Largest upstream JSON body the scoped gateway will buffer for filtering.
 * A single-contest teams/scoreboard payload is far below this; the cap exists
 * so a broken or hostile upstream cannot make one request allocate without
 * bound. Over the cap the call fails closed with 502, never a raw relay.
 */
const FILTER_BODY_LIMIT = 32 * 1024 * 1024;

/** One shape for every refusal: callers must not be able to tell why. */
const DENIED = "not available through this gateway";
const UPSTREAM_ERROR = "upstream error";
const NOT_UNDERSTOOD = "upstream response not understood";
const NOT_FOUND = "not found";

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

/**
 * The normalized path still to forward: `api/v4` stripped, `.`/`..` (and their
 * percent-encoded spellings) resolved, duplicate separators collapsed. `null`
 * when the path would leave the API root. Policy classification and the
 * forwarded URL both use this one value, so a dot segment cannot be filed under
 * a different route than the resource actually fetched.
 */
export function gatewayContainedPath(rest: string): string | null {
  return containPath(gatewayUpstreamPath(rest));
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
function gatewayTargetForPath(cfg: Config, contained: string, search: string): GatewayTarget {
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

/** Target for a caller's remainder; see `gatewayTargetForPath`. */
export function gatewayUpstreamTarget(cfg: Config, rest: string, search: string): GatewayTarget {
  const contained = gatewayContainedPath(rest);
  if (contained === null) return { ok: false, status: 400, error: "invalid path" };
  return gatewayTargetForPath(cfg, contained, search);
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
 * The enabled manager this request authenticates as, or null. `findByToken`
 * rejects unknown and disabled managers alike; the name check keeps a valid
 * token from acting through another manager's URL.
 */
function resolveManager(
  managers: ManagerStore,
  managerName: string,
  candidates: string[],
): Manager | null {
  for (const token of candidates) {
    const manager = managers.findByToken(token);
    if (manager && manager.username === managerName) return manager;
  }
  return null;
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

/** A rewritten JSON body with the upstream headers kept except the three that
 * would now lie: length, encoding and the entity tag of the old bytes.
 */
function jsonResponse(upstream: Response, body: unknown): Response {
  const headers = new Headers(upstream.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  return new Response(JSON.stringify(body), {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/** Same status and headers, no body: a HEAD answer after a GET precheck. */
function withoutBody(upstream: Response): Response {
  const headers = new Headers(upstream.headers);
  for (const name of DROP_RESPONSE) headers.delete(name);
  return new Response(null, {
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

/** Everything one scoped call needs to reach upstream under one deadline. */
type ScopedContext = {
  c: Context;
  cfg: Config;
  fetchImpl: typeof fetch;
  /** One combined signal for every fetch of this gateway call (caller + 30 s). */
  signal: AbortSignal;
  candidates: string[];
};

type FetchOutcome =
  | { ok: true; response: Response }
  | { ok: false; aborted: boolean };

type JsonBody = { ok: true; value: unknown } | { ok: false; aborted: boolean };

/**
 * One upstream call under the shared deadline, with the same credential
 * injection and abort semantics the pass-through path always had. A caller
 * abort is logged quietly and reported as such; anything else is an upstream
 * failure.
 */
async function fetchUpstream(
  ctx: ScopedContext,
  url: string,
  method: string,
): Promise<FetchOutcome> {
  const body =
    method === "GET" || method === "HEAD" ? undefined : (ctx.c.req.raw.body ?? undefined);
  try {
    const response = await ctx.fetchImpl(url, {
      method,
      headers: upstreamHeaders(ctx.c.req.raw.headers, ctx.cfg),
      body,
      redirect: "manual",
      signal: ctx.signal,
    });
    return { ok: true, response };
  } catch (err) {
    if (ctx.c.req.raw.signal.aborted) {
      log.info("gateway", `调用方已断开: ${redactPath(url, ctx.candidates)}`);
      return { ok: false, aborted: true };
    }
    log.error(
      "gateway",
      `上游请求失败: ${redactPath(url, ctx.candidates)}`,
      err instanceof Error ? err.message : err,
    );
    return { ok: false, aborted: false };
  }
}

/** 502 answers. An abort is not a failure the caller will read, so it stays 499. */
function failure(ctx: ScopedContext, aborted: boolean, error: string = UPSTREAM_ERROR): Response {
  if (aborted) return new Response(null, { status: CLIENT_CLOSED });
  return ctx.c.json({ error }, 502);
}

function notUnderstood(ctx: ScopedContext): Response {
  if (ctx.c.req.raw.signal.aborted) return new Response(null, { status: CLIENT_CLOSED });
  return ctx.c.json({ error: NOT_UNDERSTOOD }, 502);
}

/** A body we read for filtering failed; distinguish a caller abort. */
function bodyFailure(ctx: ScopedContext, body: { aborted: boolean }): Response {
  if (body.aborted) {
    log.info("gateway", "调用方已断开: 读取上游响应体时中断");
    return new Response(null, { status: CLIENT_CLOSED });
  }
  return notUnderstood(ctx);
}

function notFound(ctx: ScopedContext): Response {
  return ctx.c.json({ error: NOT_FOUND }, 404);
}

function denied(ctx: ScopedContext): Response {
  return ctx.c.json({ error: DENIED }, 403);
}

/**
 * Buffers one upstream body as JSON, refusing anything above
 * FILTER_BODY_LIMIT. Reading through a byte counter (rather than trusting
 * `content-length`) means a lying header still cannot make us allocate past the
 * cap; a body that is not JSON is a failure, never a relay.
 */
async function readJsonCapped(upstream: Response, ctx: ScopedContext): Promise<JsonBody> {
  if (!upstream.body) return { ok: false, aborted: false };
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > FILTER_BODY_LIMIT) {
        try {
          await reader.cancel();
        } catch {
          // The connection is already gone; the 502 is the answer that matters.
        }
        return { ok: false, aborted: false };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, aborted: ctx.c.req.raw.signal.aborted };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, aborted: false };
  }
}

/** Forward the caller's request as-is and relay the answer. */
async function forwardOriginal(
  ctx: ScopedContext,
  targetUrl: string,
  method: string,
): Promise<Response> {
  const fetched = await fetchUpstream(ctx, targetUrl, method);
  if (!fetched.ok) return failure(ctx, fetched.aborted);
  // A HEAD answer must never carry a body; upstream already omits it, but
  // relaying through `withoutBody` makes that true by construction.
  return method === "HEAD" ? withoutBody(fetched.response) : passthrough(fetched.response);
}

/**
 * Fetch the caller's own list, then answer with its filtered form. Non-2xx
 * answers relay unchanged (an error carries no team data); a 2xx body that
 * cannot be read as the expected shape is 502. HEAD has no body to filter, so
 * it is forwarded without buffering (and without a body on the answer).
 */
async function filteredList(
  ctx: ScopedContext,
  targetUrl: string,
  method: string,
  filter: (body: unknown) => unknown | null,
): Promise<Response> {
  if (method === "HEAD") return forwardOriginal(ctx, targetUrl, method);
  const fetched = await fetchUpstream(ctx, targetUrl, method);
  if (!fetched.ok) return failure(ctx, fetched.aborted);
  const status = fetched.response.status;
  if (status < 200 || status >= 300) return passthrough(fetched.response);
  const body = await readJsonCapped(fetched.response, ctx);
  if (!body.ok) return bodyFailure(ctx, body);
  const filtered = filter(body.value);
  if (filtered === null) return notUnderstood(ctx);
  return jsonResponse(fetched.response, filtered);
}

type RosterOutcome =
  | { ok: true; roster: Roster }
  | { ok: false; aborted: boolean; error: string };

/**
 * The authoritative team→organisation map for one contest, fetched with the
 * same injected admin credentials as the caller's own request. A missing or
 * unreadable roster is a hard 502: falling back to the unfiltered list (or to
 * `data/teams.json`, which may be stale or absent) would widen the slice.
 */
async function fetchRoster(ctx: ScopedContext, cid: string): Promise<RosterOutcome> {
  const target = gatewayUpstreamTarget(ctx.cfg, `/contests/${encodeURIComponent(cid)}/teams`, "");
  if (!target.ok) return { ok: false, aborted: false, error: UPSTREAM_ERROR };
  const fetched = await fetchUpstream(ctx, target.url, "GET");
  if (!fetched.ok) return { ok: false, aborted: fetched.aborted, error: UPSTREAM_ERROR };
  if (fetched.response.status !== 200) {
    return { ok: false, aborted: false, error: UPSTREAM_ERROR };
  }
  const body = await readJsonCapped(fetched.response, ctx);
  if (!body.ok) return { ok: false, aborted: body.aborted, error: NOT_UNDERSTOOD };
  const roster = buildRoster(body.value);
  if (!roster) return { ok: false, aborted: false, error: NOT_UNDERSTOOD };
  return { ok: true, roster };
}

/** Roster first, then the caller's list: the roster decides what may be kept. */
async function filteredListWithRoster(
  ctx: ScopedContext,
  cid: string,
  targetUrl: string,
  method: string,
  filter: (body: unknown, roster: Roster) => unknown | null,
): Promise<Response> {
  if (method === "HEAD") return forwardOriginal(ctx, targetUrl, method);
  const roster = await fetchRoster(ctx, cid);
  if (!roster.ok) return failure(ctx, roster.aborted, roster.error);
  return filteredList(ctx, targetUrl, method, (body) => filter(body, roster.roster));
}

type Prefetch =
  | { ok: true; response: Response; body: JsonBody }
  | { ok: false; aborted: boolean };

/** One single-resource GET; the body is only read for a 2xx answer. */
async function prefetchJson(ctx: ScopedContext, targetUrl: string): Promise<Prefetch> {
  const fetched = await fetchUpstream(ctx, targetUrl, "GET");
  if (!fetched.ok) return { ok: false, aborted: fetched.aborted };
  const status = fetched.response.status;
  const body: JsonBody =
    status >= 200 && status < 300
      ? await readJsonCapped(fetched.response, ctx)
      : { ok: false, aborted: false };
  return { ok: true, response: fetched.response, body };
}

/** `/teams/{id}` (global or contest): out of scope reads as 404, no body leak. */
async function handleTeamSingle(
  ctx: ScopedContext,
  manager: Manager,
  prefetchUrl: string,
  targetUrl: string,
  method: string,
  sub: "self" | "photo",
): Promise<Response> {
  const prefetch = await prefetchJson(ctx, prefetchUrl);
  if (!prefetch.ok) return failure(ctx, prefetch.aborted);
  if (prefetch.response.status !== 200) return passthrough(prefetch.response);
  if (!prefetch.body.ok) return bodyFailure(ctx, prefetch.body);
  const orgId = teamOrganization(prefetch.body.value);
  if (orgId === undefined) return notUnderstood(ctx);
  if (!inScope(manager, orgId)) return notFound(ctx);
  if (sub === "photo") return forwardOriginal(ctx, targetUrl, method);
  if (method === "HEAD") return withoutBody(prefetch.response);
  return jsonResponse(prefetch.response, prefetch.body.value);
}

/** `/contests/{cid}/submissions/{sid}` and its `/files` / `/source-code`. */
async function handleSubmissionSingle(
  ctx: ScopedContext,
  manager: Manager,
  cid: string,
  prefetchUrl: string,
  targetUrl: string,
  method: string,
  sub: "self" | "files" | "source-code",
): Promise<Response> {
  const prefetch = await prefetchJson(ctx, prefetchUrl);
  if (!prefetch.ok) return failure(ctx, prefetch.aborted);
  if (prefetch.response.status !== 200) return passthrough(prefetch.response);
  if (!prefetch.body.ok) return bodyFailure(ctx, prefetch.body);
  const teamId = submissionTeamId(prefetch.body.value);
  if (teamId === undefined) return notUnderstood(ctx);
  const roster = await fetchRoster(ctx, cid);
  if (!roster.ok) return failure(ctx, roster.aborted, roster.error);
  if (!rosterInScope(roster.roster, manager, teamId)) return notFound(ctx);
  if (sub !== "self") return forwardOriginal(ctx, targetUrl, method);
  if (method === "HEAD") return withoutBody(prefetch.response);
  return jsonResponse(prefetch.response, prefetch.body.value);
}

/**
 * Balloon done/undone is the only write an organisation manager may perform,
 * and only for a balloon whose team is in scope. The ballot list is read first:
 * when the balloon is absent or foreign the POST never leaves this process.
 */
async function handleBalloonWrite(
  ctx: ScopedContext,
  manager: Manager,
  cid: string,
  balloonId: string,
  targetUrl: string,
  method: string,
): Promise<Response> {
  const roster = await fetchRoster(ctx, cid);
  if (!roster.ok) return failure(ctx, roster.aborted, roster.error);

  const balloons = gatewayUpstreamTarget(
    ctx.cfg,
    `/contests/${encodeURIComponent(cid)}/balloons`,
    "",
  );
  if (!balloons.ok) return failure(ctx, false);
  const fetched = await fetchUpstream(ctx, balloons.url, "GET");
  if (!fetched.ok) return failure(ctx, fetched.aborted);
  if (fetched.response.status !== 200) return failure(ctx, false);
  const body = await readJsonCapped(fetched.response, ctx);
  if (!body.ok) return bodyFailure(ctx, body);

  const teamId = balloonTeamId(body.value, balloonId);
  if (teamId === undefined) return notUnderstood(ctx);
  if (teamId === null) return notFound(ctx);
  if (!rosterInScope(roster.roster, manager, teamId)) return notFound(ctx);
  return forwardOriginal(ctx, targetUrl, method);
}

/**
 * URL of the single resource a sub-resource request must be checked against
 * (`/teams/{id}/photo` checks `/teams/{id}`, `/submissions/{sid}/files` checks
 * `/submissions/{sid}`). The caller's query string is kept, as it was for a
 * direct single read.
 */
function subjectTarget(
  ctx: ScopedContext,
  collection: string,
  id: string,
  search: string,
): string | null {
  const target = gatewayUpstreamTarget(ctx.cfg, `${collection}/${encodeURIComponent(id)}`, search);
  return target.ok ? target.url : null;
}

/**
 * The scoped executor. Every branch answers a Response whose status is exactly
 * what the audit row records: 200 for filtered reads, 404 for a single
 * resource outside the slice, 403 for a path this gateway does not offer, 502
 * for anything that could not be verified, 499 for a caller abort.
 */
async function runScoped(
  ctx: ScopedContext,
  manager: Manager,
  policyPath: string,
  search: string,
  method: string,
  targetUrl: string,
  auditPath: string,
): Promise<Response> {
  // Classified from the same normalized path the target was built from, so a
  // dot segment cannot be filed as one route and fetched as another.
  const route = parseScopedRoute(policyPath, method);

  switch (route.kind) {
    case "unknown":
      // Unknown paths are refused too, but they are worth a line: a new endpoint
      // upstream should show up here instead of silently disappearing.
      log.warn("gateway", `未列入白名单的路径: ${auditPath}`);
      return denied(ctx);
    case "denied":
      return denied(ctx);
    case "passthrough":
      return forwardOriginal(ctx, targetUrl, method);
    case "teams-list":
      // The contest team list is already the roster: filter it in place, no
      // second upstream call.
      return filteredList(ctx, targetUrl, method, (body) => filterTeamList(body, manager));
    case "orgs-list":
      return filteredList(ctx, targetUrl, method, (body) =>
        filterOrganizationList(body, manager),
      );
    case "org-single":
      // Scope is decided from the path id alone, before any upstream call.
      return inScope(manager, route.id) ? forwardOriginal(ctx, targetUrl, method) : notFound(ctx);
    case "scoreboard":
      return filteredListWithRoster(ctx, route.cid, targetUrl, method, (body, roster) =>
        filterScoreboard(body, manager, roster),
      );
    case "submissions-list":
      return filteredListWithRoster(ctx, route.cid, targetUrl, method, (body, roster) =>
        filterSubmissionList(body, manager, roster),
      );
    case "balloons-list":
      return filteredListWithRoster(ctx, route.cid, targetUrl, method, (body, roster) =>
        filterBalloonList(body, manager, roster),
      );
    case "awards":
      return filteredListWithRoster(ctx, route.cid, targetUrl, method, (body, roster) =>
        filterAwards(body, manager, roster),
      );
    case "groups-list":
      return filteredListWithRoster(ctx, route.cid, targetUrl, method, (body, roster) =>
        filterGroupList(body, manager, roster),
      );
    case "group-single": {
      const roster = await fetchRoster(ctx, route.cid);
      if (!roster.ok) return failure(ctx, roster.aborted, roster.error);
      if (!allowedGroupIds(roster.roster, manager).has(route.id)) return notFound(ctx);
      return forwardOriginal(ctx, targetUrl, method);
    }
    case "team-single": {
      const collection =
        route.cid === null ? "/teams" : `/contests/${encodeURIComponent(route.cid)}/teams`;
      const prefetchUrl = subjectTarget(ctx, collection, route.id, search);
      if (prefetchUrl === null) return failure(ctx, false);
      return handleTeamSingle(ctx, manager, prefetchUrl, targetUrl, method, route.sub);
    }
    case "submission-single": {
      const collection = `/contests/${encodeURIComponent(route.cid)}/submissions`;
      const prefetchUrl = subjectTarget(ctx, collection, route.sid, search);
      if (prefetchUrl === null) return failure(ctx, false);
      return handleSubmissionSingle(
        ctx,
        manager,
        route.cid,
        prefetchUrl,
        targetUrl,
        method,
        route.sub,
      );
    }
    case "balloon-write":
      return handleBalloonWrite(ctx, manager, route.cid, route.balloonId, targetUrl, method);
    default:
      // Unreachable by construction; refusing is still the right default.
      return denied(ctx);
  }
}

/**
 * The gateway: `/wxt/{manager}/{token}/{rest}` (with or without an explicit
 * `api/v4`) becomes `{baseUrl}/api/v4/{rest}`, with the upstream credentials
 * injected and the caller's identity headers dropped.
 *
 * Token resolution walks URL segment → Authorization → Cookie. An unknown
 * manager, a disabled one and a stale token all answer the very same 401, and
 * every attempt — including refusals, upstream failures and caller aborts — is
 * audited.
 *
 * A `super` manager is relayed byte-for-byte (one upstream call, no body
 * inspection). Every other role is confined to its organisations by
 * `runScoped`: reads are filtered, everything outside the allow-list is 403,
 * and the only accepted write is balloon done/undone.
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

  const manager = resolveManager(deps.managers(), managerName, candidates);
  if (!manager) {
    record(deps, { ...base, status: 401 });
    return c.json({ error: "unauthorized" }, 401);
  }

  // One normalized path serves both the policy and the forwarded URL: the route
  // that gets authorised is then, by construction, the resource that gets
  // fetched (no `/contests/../submissions` filed as a contest route).
  const contained = gatewayContainedPath(rest);
  if (contained === null) {
    record(deps, { ...base, status: 400 });
    return c.json({ error: "invalid path" }, 400);
  }
  const cfg = deps.cfg();
  const target = gatewayTargetForPath(cfg, contained, search);
  if (!target.ok) {
    record(deps, { ...base, status: target.status });
    return c.json({ error: target.error }, target.status);
  }
  const policyPath = contained === "" ? "/" : `/${contained}`;

  // One deadline and one caller-abort signal for every fetch of this call,
  // roster included: a browser cancel must release them all at once.
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(GATEWAY_TIMEOUT_MS)]);
  const ctx: ScopedContext = {
    c,
    cfg,
    fetchImpl: deps.fetchImpl ?? fetch,
    signal,
    candidates,
  };

  // Deny by default: only `super` is a super. A store hand-edited to an
  // unknown role must not inherit the unscoped path.
  if (manager.role !== "super") {
    const response = await runScoped(
      ctx,
      manager,
      policyPath,
      search,
      method,
      target.url,
      base.path,
    );
    record(deps, { ...base, status: response.status });
    return response;
  }

  // Super: today's pass-through, unchanged — one call, no inspection.
  const fetched = await fetchUpstream(ctx, target.url, method);
  if (!fetched.ok) {
    record(deps, { ...base, status: fetched.aborted ? CLIENT_CLOSED : 502 });
    if (fetched.aborted) return new Response(null, { status: CLIENT_CLOSED });
    return c.json({ error: UPSTREAM_ERROR }, 502);
  }
  record(deps, { ...base, status: fetched.response.status });
  return passthrough(fetched.response);
}
