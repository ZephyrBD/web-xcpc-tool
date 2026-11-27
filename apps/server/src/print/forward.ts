import type { Context } from "hono";
import type { Config } from "../config";
import type { TeamDirectory } from "../directory/teams";
import { log } from "../log/logger";
import { JsonStore } from "../store/store";

/** One print submission: counted so the tool can report how much a team printed. */
export type PrintRow = {
  /** DOMjudge team id exactly as posted — kept even when no directory record matches. */
  teamId: string;
  /** Organisation of the team at submission time; null for an unknown team id. */
  orgId: string | null;
  teamName: string;
  /** Directory seat at submission time; null when the team is unknown. */
  seat: string | null;
  filename: string;
  /** ISO timestamp of the submission. */
  at: string;
  /** Caller IP from the proxy headers; null when none was sent. */
  ip: string | null;
  /** True only when the forward call succeeded. */
  forwarded: boolean;
};

/** Rows kept; a contest prints a few dozen times, so this is years of history. */
const MAX_ROWS = 5000;

/**
 * Upper bound on one forward call. A local CodeHandler answers in milliseconds,
 * so 60 s already covers a cold start; what it must exclude is an upstream that
 * accepts the connection and then never answers, because that request is
 * DOMjudge's print action and the team would wait for it in the terminal.
 */
const FORWARD_TIMEOUT_MS = 60_000;

export class PrintLog {
  /** Underlying store; exposed so purge can clear it like every other target. */
  readonly store: JsonStore<PrintRow[]>;

  constructor(filePath = "print-log.json") {
    this.store = new JsonStore<PrintRow[]>(filePath, []);
  }

  /** Appends one row and drops the oldest beyond the ring buffer's cap. */
  append(row: PrintRow): void {
    this.store.update((cur) => {
      const next = [...cur, row];
      return next.length > MAX_ROWS ? next.slice(next.length - MAX_ROWS) : next;
    });
  }

  /**
   * Flips the row of one submission to `forwarded: true` once the forward
   * settled. Rows are appended before the forward starts, so the pending row is
   * identified by its submission timestamp (millisecond precision, written by
   * that append) plus the team id; only a row still marked `forwarded: false` is
   * touched, and a row the ring buffer dropped meanwhile is left alone.
   */
  markForwarded(at: string, teamId: string): void {
    this.store.update((cur) => {
      for (let i = cur.length - 1; i >= 0; i--) {
        const found = cur[i]!;
        if (found.at === at && found.teamId === teamId && !found.forwarded) {
          const next = cur.slice();
          next[i] = { ...found, forwarded: true };
          return next;
        }
      }
      return cur;
    });
  }

  list(): PrintRow[] {
    return this.store.load();
  }

  clear(): void {
    this.store.save([]);
  }
}

/** Languages xcpc-tools' CodeHandler accepts; anything else is plain text. */
function langOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
  return ext === "c" || ext === "cpp" || ext === "py" || ext === "txt" || ext === "java" ? ext : "txt";
}

/**
 * Caller address for the log. The print script posts to nginx on the same host,
 * so the real address is in the forwarded headers; absent that it is null.
 */
function callerIp(c: Context): string | null {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || c.req.header("x-real-ip")?.trim() || null;
}

/**
 * DOMjudge's print_command POSTs here (script/print.sh). Every accepted
 * submission is counted; when `print.forwardUrl` is set it is also forwarded to
 * an xcpc-tools CodeHandler, whose plain-text reply is relayed to the team so
 * DOMjudge can show the print ID.
 *
 * The row is appended before the forward is attempted, so a hung, aborted or
 * crashed upstream can never lose the count; `forwarded` starts false and is
 * flipped only after the upstream answered with a readable 2xx body. The forward
 * is bounded by FORWARD_TIMEOUT_MS.
 *
 * Forwarding is best effort: a failure is only recorded as `forwarded: false`
 * and the team still gets `{ ok: true }`. A 5xx here would make the team believe
 * the print was rejected and retry, while the submission has already been
 * counted.
 */
export async function handlePrintSubmit(
  c: Context,
  deps: {
    cfg: () => Config;
    teams: TeamDirectory;
    log: PrintLog;
    fetchImpl?: typeof fetch;
    /** Test seam for FORWARD_TIMEOUT_MS; production always uses the default. */
    forwardTimeoutMs?: number;
  },
): Promise<Response> {
  const cfg = deps.cfg();
  const token = c.req.header("org.domjudge.print-token");
  // Empty config means printing is closed — never a wildcard token.
  if (!cfg.print.token || token !== cfg.print.token) {
    return c.json({ error: "invalid print token" }, 403);
  }

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid form body" }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return c.json({ error: "missing file" }, 400);
  }
  const field = (name: string): string => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };

  const teamId = field("teamid");
  const location = field("location");
  // The directory is the authority; a missing record never rejects the print.
  const team = deps.teams.get(teamId);
  const teamName = field("teamname") || team?.displayName?.trim() || team?.name || teamId;
  const filename = field("original") || file.name;

  const forwardUrl = cfg.print.forwardUrl.trim();
  const at = new Date().toISOString();
  // Count before forwarding: the forward can hang, abort or fail, and the
  // submission must still be in the log afterwards.
  deps.log.append({
    teamId,
    orgId: team?.orgId ?? null,
    teamName,
    seat: team?.seat ?? null,
    filename,
    at,
    ip: callerIp(c),
    forwarded: false,
  });

  let forwarded = false;
  let upstreamText: string | null = null;
  if (forwardUrl !== "") {
    const body = new FormData();
    // Field names pinned to xcpc-tools' CodeHandler (handler/printer.ts).
    body.set("team", teamId);
    body.set("tname", teamName);
    body.set("filename", filename);
    body.set("location", location);
    body.set("lang", langOf(filename));
    // No `group`: the handler applies its own default grouping.
    body.set("file", file, filename);
    try {
      const res = await (deps.fetchImpl ?? fetch)(forwardUrl, {
        method: "POST",
        body,
        signal: AbortSignal.timeout(deps.forwardTimeoutMs ?? FORWARD_TIMEOUT_MS),
      });
      if (res.ok) {
        // Read the body first: a 200 whose body cannot be read is a failed relay.
        const text = await res.text();
        forwarded = true;
        upstreamText = text;
      } else {
        log.warn("print", `转发打印失败：上游返回 ${res.status}`);
      }
    } catch (err) {
      log.warn("print", "转发打印失败:", err instanceof Error ? err.message : err);
    }
  }

  if (forwarded) deps.log.markForwarded(at, teamId);

  // The CodeHandler replies with the print ID; DOMjudge shows print_command's
  // stdout to the team, which is the only place that ID is useful.
  if (forwarded) return c.text(upstreamText ?? "");
  return c.json({ ok: true });
}