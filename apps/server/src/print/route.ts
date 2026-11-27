import type { Manager } from "../managers/store";

/**
 * Where one print submission goes. The print request itself carries no manager
 * identity (DOMjudge calls `script/print.sh` with one global print token), so
 * the only possible routing key is the team's organisation: a print belongs to
 * whichever enabled `role=org` manager covers the team's org.
 *
 * "Owner first, global fallback last" is the rule:
 * - a covered org whose manager has no URL is counted only — it never falls
 *   back to the global address, so an org can deliberately stay local;
 * - the global address accepts only prints no manager covers (unknown team,
 *   team without an org, org without a manager);
 * - two covering managers with URLs is a conflict: count only and never guess,
 *   because a wrong CodeHandler prints on the wrong printer.
 */
export type PrintRoute =
  | { kind: "manager"; manager: string; url: string }
  | { kind: "conflict"; managers: string[] }
  | { kind: "hold"; manager: string | null }
  | { kind: "default"; url: string }
  | { kind: "none" };

/** Longest accepted forward URL; a CodeHandler route is far shorter. */
export const MAX_PRINT_FORWARD_URL = 2048;

export type PrintUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: "not-a-string" | "too-long" | "invalid" };

/**
 * Trims and validates one forward URL. Empty is a legitimate value (means "do
 * not forward"), not an error, so clearing an input can be saved.
 */
export function normalizePrintForwardUrl(raw: unknown): PrintUrlResult {
  if (typeof raw !== "string") return { ok: false, reason: "not-a-string" };
  const url = raw.trim();
  if (url === "") return { ok: true, url: "" };
  if (url.length > MAX_PRINT_FORWARD_URL) return { ok: false, reason: "too-long" };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "invalid" };
  }
  if (parsed.hostname === "") return { ok: false, reason: "invalid" };
  return { ok: true, url };
}

/**
 * The route for one print. `orgId` is the directory's organisation for the
 * posted team id, or null when the team is unknown — a null org has no covering
 * manager, so it takes the global fallback like any uncovered print.
 */
export function resolvePrintRoute(
  managers: Manager[],
  orgId: string | null,
  defaultUrl: string,
): PrintRoute {
  const covering =
    orgId === null
      ? []
      : managers.filter(
          (manager) => manager.enabled && manager.role === "org" && manager.orgIds.includes(orgId),
        );

  // A hand-edited store can hold anything; only a valid http(s) URL is a
  // forward target, so a corrupt value behaves like an empty one (count only).
  const carrying = covering
    .map((manager) => ({ manager, url: normalizePrintForwardUrl(manager.printForwardUrl) }))
    .filter(
      (entry): entry is { manager: Manager; url: { ok: true; url: string } } =>
        entry.url.ok && entry.url.url !== "",
    );
  if (carrying.length === 1) {
    const owner = carrying[0]!;
    return { kind: "manager", manager: owner.manager.username, url: owner.url.url };
  }
  if (carrying.length > 1) {
    return { kind: "conflict", managers: carrying.map((entry) => entry.manager.username) };
  }
  if (covering.length === 1) return { kind: "hold", manager: covering[0]!.username };
  // Several managers cover the org and none forwards: still theirs, but there is
  // no single owner to name (and no URL to use).
  if (covering.length > 1) return { kind: "hold", manager: null };

  const fallback = normalizePrintForwardUrl(defaultUrl);
  if (!fallback.ok || fallback.url === "") return { kind: "none" };
  return { kind: "default", url: fallback.url };
}

/** One org two enabled URL-carrying managers both cover. */
export type PrintConflict = { orgId: string; other: string };

/**
 * Conflicts the given record would create. Only enabled `role=org` managers with
 * a URL contend for an org; a super's URL is meaningless and a disabled manager
 * receives nothing, so neither conflicts. Saving an overlap is refused (409) so
 * the runtime `conflict` route stays a hand-edited-store case.
 */
export function printForwardConflicts(
  managers: Manager[],
  candidate: Pick<Manager, "username" | "role" | "orgIds" | "enabled" | "printForwardUrl">,
): PrintConflict[] {
  const candidateUrl = normalizePrintForwardUrl(candidate.printForwardUrl);
  if (candidate.role !== "org" || !candidate.enabled || !candidateUrl.ok || candidateUrl.url === "") {
    return [];
  }
  const out: PrintConflict[] = [];
  for (const other of managers) {
    if (other.username === candidate.username) continue;
    if (other.role !== "org" || !other.enabled) continue;
    // Same rule as routing: a corrupt stored address is not a forward target,
    // so it cannot be the other side of a real conflict either.
    const otherUrl = normalizePrintForwardUrl(other.printForwardUrl);
    if (!otherUrl.ok || otherUrl.url === "") continue;
    for (const orgId of candidate.orgIds) {
      if (other.orgIds.includes(orgId)) out.push({ orgId, other: other.username });
    }
  }
  return out;
}