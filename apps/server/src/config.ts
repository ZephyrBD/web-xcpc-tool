import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { log } from "./log/logger";

/**
 * The tool's one and only mount point. The admin UI, team verify pages and the
 * print callback all live under it; every path outside it belongs to DOMjudge
 * (see makeRootDispatch). Not configurable: settings.json values other than
 * this are normalized at parse time.
 */
export const CONTEXT_PATH = "/wxt";

/** Empty string means "no restriction"; otherwise an ISO datetime. */
export const isoOrEmpty = z
  .string()
  .refine((s) => s === "" || !Number.isNaN(Date.parse(s)), {
    message: "must be an ISO datetime string or empty",
  });

const teamLoginSchema = z
  .object({
    start: isoOrEmpty.default(""),
    end: isoOrEmpty.default(""),
  })
  .default({ start: "", end: "" })
  .refine((v) => !v.start || !v.end || v.start < v.end, {
    message: "teamLogin.start must be before teamLogin.end",
  });

const configSchema = z.object({
  port: z.number().int().default(8080),
  /** Kept in settings.json for compatibility, but always normalized to CONTEXT_PATH. */
  contextPath: z.string().default(CONTEXT_PATH),
  domjudge: z
    .object({
      baseUrl: z.string().default(""),
      adminUser: z.string().default(""),
      adminPassword: z.string().default(""),
      timeoutSeconds: z.number().int().min(1).default(10),
    })
    .default({ baseUrl: "", adminUser: "", adminPassword: "", timeoutSeconds: 10 }),
  jwt: z
    .object({
      secret: z.string(),
      ttlSeconds: z.number().int().positive(),
    })
    .default({ secret: "", ttlSeconds: 3600 }),
  teamLogin: teamLoginSchema,
  print: z
    .object({
      token: z.string().default(""),
      /** Where a print request is forwarded (Task 7 wires the caller); empty = count only. */
      forwardUrl: z.string().default(""),
    })
    .default({ token: "", forwardUrl: "" }),
  balloon: z
    .object({
      contestId: z.string().default(""),
      pollIntervalSeconds: z.number().int().positive().default(30),
    })
    .default({ contestId: "", pollIntervalSeconds: 30 }),
});

export type Config = z.infer<typeof configSchema>;

/**
 * The stale-contextPath INFO is a startup fact, not a per-parse one: settings
 * PUTs re-parse the file on every save (readConfigBase/applySettingsPatch), and
 * with a stale value still on disk that would emit a line per request.
 */
let contextPathNoticeLogged = false;

/** Test seam: forget that the notice was emitted. */
export function resetContextPathNotice(): void {
  contextPathNoticeLogged = false;
}

/** Validates an arbitrary raw object against the full config schema. */
export function parseConfig(raw: unknown): Config {
  const parsed = configSchema.parse(raw);
  const configured =
    typeof raw === "object" && raw !== null
      ? (raw as { contextPath?: unknown }).contextPath
      : undefined;
  if (
    !contextPathNoticeLogged &&
    typeof configured === "string" &&
    configured !== CONTEXT_PATH
  ) {
    // The path is part of the router mount and cannot move at runtime; rather
    // than silently honoring a stale settings.json, keep /wxt and say so once.
    contextPathNoticeLogged = true;
    log.info("config", `contextPath "${configured}" is no longer supported; using ${CONTEXT_PATH}`);
  }
  return { ...parsed, contextPath: CONTEXT_PATH };
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) {
    return parseConfig({});
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseConfig(raw);
}

/**
 * Rewrites settings.json when it still carries a stale `contextPath`, so the
 * on-disk file matches the fixed mount. Returns true when the file changed.
 * Deliberately silent: `parseConfig` already logs the one INFO line for the
 * stale value, and startup loads the config before calling this. A missing or
 * unparseable file is left alone (the loader reports those separately).
 *
 * Writes through a tmp file + rename, like applySettingsPatch, so a crash can
 * never leave a half-written settings.json behind.
 */
export function normalizeContextPathFile(path: string): boolean {
  if (!existsSync(path)) return false;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (raw.contextPath === CONTEXT_PATH) return false;
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ ...raw, contextPath: CONTEXT_PATH }, null, 2));
  renameSync(tmpPath, path);
  return true;
}

export function writeDefaultConfig(path: string): void {
  writeFileSync(path, JSON.stringify(parseConfig({}), null, 2));
}

/** Generate and persist a JWT secret on first launch; returns the secret to use for this run. */
export function ensureJwtSecret(cfg: Config, configPath: string): string {
  if (cfg.jwt.secret) return cfg.jwt.secret;
  const secret = randomBytes(32).toString("hex");
  let raw: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      raw = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      raw = {};
    }
  }
  raw.jwt = { ...(typeof raw.jwt === "object" && raw.jwt !== null ? raw.jwt : {}), secret };
  writeFileSync(configPath, JSON.stringify(raw, null, 2));
  return secret;
}
