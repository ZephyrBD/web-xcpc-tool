import { existsSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig, type Config } from "../config";
import type { JsonStore } from "../store/store";
import { readConfigBase, settingsPathFor } from "./settings";

/** Rows removed per named store plus the archived files deleted. */
export type PurgeReport = {
  counts: Record<string, number>;
  filesRemoved: number;
};

/** One store to empty; `name` is the key its row count appears under. */
export type PurgeTarget = { name: string; store: JsonStore<unknown> };

export type PurgeDeps = {
  dataDir: string;
  /**
   * The running config; readConfigBase falls back to it when the file on
   * disk is missing or unparseable.
   */
  liveCfg: Config;
  /** Every store to empty, in report order. */
  targets: PurgeTarget[];
  /**
   * Called after settings.json has been rewritten with an empty
   * balloon.contestId — the HTTP handler hands the result to
   * ConfigStore.replace so every request sees the reset and the poller stops.
   * Omitted by callers that only care about the files.
   */
  resetContestId?: (next: Config) => void;
};

/** Directories holding generated/archived print artifacts. */
const ARCHIVE_DIRS = ["printed"] as const;

function countFiles(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name));
    else if (entry.isFile()) count += 1;
  }
  return count;
}

/** Removes every archive dir recursively; returns the files deleted. */
function purgeArchiveDirs(dataDir: string): number {
  let removed = 0;
  for (const name of ARCHIVE_DIRS) {
    const dir = join(dataDir, name);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    removed += countFiles(dir);
    rmSync(dir, { recursive: true, force: true });
  }
  return removed;
}

/** Arrays count their rows, keyed maps their keys; anything else is 0. */
function rowCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === "object") return Object.keys(value).length;
  return 0;
}

/** The empty value of a store, matching the shape it holds (array or map). */
function emptyLike(value: unknown): unknown {
  return Array.isArray(value) ? [] : {};
}

/**
 * Clears balloon.contestId in settings.json with the same base/write sequence
 * as applySettingsPatch: the file on disk wins, a missing or unparseable one
 * falls back to the live config. The JWT secret comes from the file (index.ts
 * writes it at boot), and managers.json is not touched at all. Every other
 * setting (domjudge credentials, poll interval, print token) and secret.key
 * survive untouched.
 */
function resetContestId(settingsPath: string, liveCfg: Config): Config {
  const base = readConfigBase(settingsPath, liveCfg);
  const current = base as unknown as Config;
  base.balloon = { ...current.balloon, contestId: "" };
  const updated = parseConfig(base);
  const tmpPath = `${settingsPath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(updated, null, 2));
  renameSync(tmpPath, settingsPath);
  return updated;
}

/**
 * Wipes every store named in `targets` and clears the contest id so a different
 * contest can be configured. The list is the caller's: the set of pulled stores
 * changes as the tool evolves, and the purge must not keep a private copy of it.
 * `organizations.json` and the administrator accounts are never targets — they
 * survive a purge by design.
 *
 * settings.json and secret.key survive, so the same install keeps working and
 * only the contest-scoped data has to be re-pulled.
 */
export function purgePulledData(deps: PurgeDeps): PurgeReport {
  const counts: Record<string, number> = {};
  for (const { name, store } of deps.targets) {
    const value = store.load();
    counts[name] = rowCount(value);
    // JsonStore has no "absent" state: save([]) writes a file even when none
    // existed, so a purge on a fresh install leaves empty JSON stores behind.
    // Harmless (every reader has the same default), and keeps the live
    // instances in step with disk. An app purge aborted later by the settings
    // rewrite therefore still leaves the stores empty — a genuine partial state.
    store.save(emptyLike(value));
  }

  const filesRemoved = purgeArchiveDirs(deps.dataDir);
  const settingsPath = settingsPathFor(deps.dataDir);
  const updated = resetContestId(settingsPath, deps.liveCfg);
  deps.resetContestId?.(updated);

  return { counts, filesRemoved };
}
