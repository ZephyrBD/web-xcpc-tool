import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { setDataDir } from "./store/store";
import { warnLegacyDataDir } from "./store/dataRoot";
import { ensureJwtSecret, loadConfig, writeDefaultConfig, normalizeContextPathFile, CONTEXT_PATH } from "./config";
import { createApp } from "./server";
import { ManagerStore } from "./managers/store";
import { SseBus } from "./sse/bus";
import { BalloonService, type BalloonTask } from "./balloon/service";
import { DjClient } from "./domjudge/client";
import { SecretBox, ensureKeyFile } from "./store/secretbox";
import { JsonStore } from "./store/store";
import { AccountDirectory } from "./directory/accounts";
import { ContestDirectory } from "./directory/contests";
import { GroupDirectory, OrgDirectory } from "./directory/orgs";
import { TeamDirectory } from "./directory/teams";
import { makeRootDispatch } from "./domjudge/proxy";
import { getVersionInfo } from "./version";
import { ConfigStore } from "./store/configStore";
import { GatewayAudit } from "./gateway/audit";
import { initLogger, log, registerSecret } from "./log/logger";

/**
 * Single data root, relative to the process cwd (so `bun run dev` in
 * apps/server and a root-level launch each get their own checkout-local dir).
 * Every path below is anchored to it — via `setDataDir` or an explicit
 * `storePath(...)` — so there is exactly one `data/`, never `data/data/`.
 */
const DATA_ROOT = "data";
const STORE_DIR = resolve(DATA_ROOT);
const storePath = (name: string): string => join(STORE_DIR, name);

mkdirSync(DATA_ROOT, { recursive: true });
// One log file per run: truncated here, appended to by every module via `log`.
initLogger({ logFilePath: storePath(join("logs", "latest.log")) });
// Older builds could leave stores one level deeper; nothing is migrated —
// the operator moves or deletes the directory by hand (one WARN at startup).
warnLegacyDataDir(DATA_ROOT);
const CONFIG_PATH = storePath("settings.json");
if (!existsSync(CONFIG_PATH)) {
  writeDefaultConfig(CONFIG_PATH);
}
const cfg = loadConfig(CONFIG_PATH);
// The mount is the constant /wxt: rewrite a stale settings.json value so the
// file and the running config agree (parseConfig logged the one INFO line).
normalizeContextPathFile(CONFIG_PATH);
cfg.jwt.secret = ensureJwtSecret(cfg, CONFIG_PATH);
// Accounts live in managers.json, not settings.json. A fresh install gets
// admin/admin with mustChangePassword set; the operator must change it on the
// first login, and the banner below says so without printing any password.
// createApp seeds the same file when no store is injected (idempotent); this
// instance exists so the banner can report what is actually there.
const managers = new ManagerStore(storePath("managers.json"));
managers.bootstrapDefault();
// The DOMjudge admin password travels in an Authorization header the proxy
// builds; a proxy/DOMjudge error that echoes it must never land in the log
// file in clear. Registering it here and on every change below keeps that true
// for a password set through the admin UI too.
registerSecret(cfg.domjudge.adminPassword);
// Both are settings secrets: the file log masks them however they reach a line.
registerSecret(cfg.print.token);

// Runtime config store: every request reads `configStore.current`, and the
// admin settings PUT calls replace() so edits apply without a restart.
// Long-lived services (e.g. balloon polling) hook replace() through onChange.
const configStore = new ConfigStore(cfg);

// Absolute, so resolvePath returns store paths untouched (no second join).
setDataDir(STORE_DIR);

const bus = new SseBus();
// A getter keeps DOMjudge URL/credentials/timeout in step with the store.
const djClient = new DjClient(() => configStore.current.domjudge);
// One SecretBox (and one secret.key) for every encrypted field: the account
// directory's passwords use it. createApp defaults to the same file.
const secretBox = new SecretBox(ensureKeyFile(storePath("secret.key")));
// Contest-independent directory: `teams.json` holds TeamRecord rows (the raw
// DjTeam payload at this path from earlier builds is discarded by its shape
// guard, see directory/teams.ts). `contests.json` maps contest ids to names for
// the team page. Built here so the app and any future maintenance flow see the
// same files; createApp defaults to the same paths.
const teamsDir = new TeamDirectory(storePath("teams.json"));
const accountsDir = new AccountDirectory(storePath("directory-accounts.json"), secretBox);
const orgsDir = new OrgDirectory(storePath("organizations.json"));
const groupsDir = new GroupDirectory(storePath("contest-groups.json"));
const contestsDir = new ContestDirectory(storePath("contests.json"));
// Shared with BalloonService and the purge endpoint so all three see one file.
const balloonTasksStore = new JsonStore<BalloonTask[]>(storePath("balloon-tasks.json"), []);
// Gateway call audit: one file for the gateway writer and the admin reader
// (settings page, purge), never a second default behind createApp's back.
const gatewayAudit = new GatewayAudit(storePath("gateway-audit.json"));
const balloonService = new BalloonService({
  client: djClient,
  store: balloonTasksStore,
  bus,
  contestId: cfg.balloon.contestId,
  pollIntervalSeconds: cfg.balloon.pollIntervalSeconds,
  teams: [],
});

// Settings hot reload for the balloon poller: contestId/pollIntervalSeconds are
// the only balloon inputs that can change without a restart (pollOnce is
// untouched). A change stops and restarts the loop; an empty contestId leaves
// it stopped, exactly like start() at boot.
configStore.onChange((next) => {
  // A settings PUT or a purge can install a new DOMjudge admin password or a
  // new print token; the file log must mask them, so every rotated value joins
  // the secret list (registerSecret ignores empty and absurdly short values).
  registerSecret(next.domjudge.adminPassword);
  registerSecret(next.print.token);
  balloonService.reconfigure({
    contestId: next.balloon.contestId,
    pollIntervalSeconds: next.balloon.pollIntervalSeconds,
  });
});

let server: Bun.Server<never> | null = null;
const app = createApp(configStore, {
  dataDir: STORE_DIR,
  bus,
  djClient,
  teamsDir,
  accountsDir,
  orgsDir,
  groupsDir,
  contestsDir,
  balloonService,
  balloonTasks: balloonTasksStore,
  audit: gatewayAudit,
  server: { requestIP: (req) => server?.requestIP(req) ?? null },
});
// Mounting and the port are fixed at boot: Hono routes and Bun.serve cannot be
// re-pointed at runtime, so a port edit needs a restart (the admin settings
// page warns about this). Everything else hot-reloads. The mount path itself
// is the constant /wxt and is never configurable.
const serving = new Hono().route(CONTEXT_PATH, app);

// Everything outside /wxt is reverse-proxied straight to DOMjudge with the same
// team-token semantics; the admin UI keeps its own prefix untouched.
const fetch_ = makeRootDispatch(serving, () => configStore.current, accountsDir);

server = Bun.serve({
  fetch: fetch_,
  port: cfg.port,
});
balloonService.start();

/**
 * Startup banner: everything needed to reach the tool and log in, so a fresh
 * install never needs to hand-edit settings.json. It never prints a password or
 * token: the only credential it mentions is the built-in default pair, and
 * only while that pair is still waiting to be changed.
 */
const printBanner = (): void => {
  // getVersionInfo().hash is the full version string (build tag, env, or git hash).
  const version = getVersionInfo().hash;
  const base = `http://localhost:${cfg.port}${CONTEXT_PATH}`;
  const accounts = managers.list().map((m) => m.username);
  const bootstrapAdmin =
    accounts.length === 1 && accounts[0] === "admin" && managers.get("admin")?.mustChangePassword === true;
  log.info("startup", `Web XCPC Tool ${version}`);
  log.info("startup", `服务    ${base}/manage`);
  log.info(
    "startup",
    bootstrapAdmin
      ? "账号    admin / admin（首次登录需修改密码）"
      : `账号    ${accounts.join(" / ") || "未配置"}（密码由各管理员自行保管）`,
  );
  log.info("startup", `DOMjudge ${cfg.domjudge.baseUrl || "未配置"}`);
  log.info("startup", `气球    ${cfg.balloon.contestId || "未启用（未配置赛题 ID）"}`);
  // Placeholder only: a manager's real token is shown once, when it is created
  // or reset, and is never stored in a form this banner could print.
  log.info("startup", `网关    ${base}/{管理员账号}/{识别Token}/`);
};
printBanner();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    balloonService.stop();
    log.info("startup", `收到 ${signal}，正在退出`);
    process.exit(0);
  });
}
