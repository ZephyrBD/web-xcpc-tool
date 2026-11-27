import { basename } from "node:path";
import { JsonStore } from "../store/store";

/**
 * One gateway call, written whether it succeeded or not. The path is the
 * upstream-facing path (no manager/token segments) with every token candidate
 * redacted, so the token never lands in the JSON file — neither in a URL
 * segment nor repeated in the query string.
 */
export type GatewayCall = {
  /** Manager name as claimed by the URL; the segment is kept even on a 401. */
  manager: string;
  method: string;
  path: string;
  /**
   * Upstream status, the gateway's own for a refused call (401/400/502), or
   * 499 when the caller closed the connection before upstream answered.
   */
  status: number;
  at: string;
  ip: string | null;
};

/**
 * Rows kept. A busy contest xcpc-tools install calls the API continuously, so
 * every append rewrites the whole file under JsonStore; 500 rows keeps that
 * rewrite cheap (a 5000-row file was ~730 KB and ~1.6 ms per call, and a
 * Windows rename once failed with EPERM) while still showing recent history.
 * No in-memory buffer: a buffer would refill the file after the admin purge.
 */
const DEFAULT_CAP = 500;

/**
 * Append-only audit of gateway calls, newest first. The ring buffer keeps the
 * JSON from growing without bound; the underlying store is exposed so the
 * admin purge can clear it like every other target.
 */
export class GatewayAudit {
  /** Underlying store; exposed so purge can clear it like every other target. */
  readonly store: JsonStore<GatewayCall[]>;
  /** File name only, for the write-failure warning (never the row). */
  readonly file: string;
  private readonly cap: number;

  constructor(filePath = "gateway-audit.json", cap: number = DEFAULT_CAP) {
    this.store = new JsonStore<GatewayCall[]>(filePath, []);
    this.file = basename(this.store.path);
    this.cap = cap;
  }

  /** Prepends one row and drops the oldest beyond the cap. */
  append(row: GatewayCall): void {
    this.store.update((cur) => [row, ...cur].slice(0, this.cap));
  }

  /** Newest first. */
  list(): GatewayCall[] {
    return this.store.load();
  }

  clear(): void {
    this.store.save([]);
  }
}
