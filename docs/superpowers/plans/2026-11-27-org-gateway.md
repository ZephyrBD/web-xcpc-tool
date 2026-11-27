# 组织分流网关 + 多管理员 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: 用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现本计划。步骤用复选框（`- [ ]`）跟踪。

**Goal:** 把 `apps/server` 从「单管理员 + 全场气球 + 自动打印 PDF」改造成「多管理员按组织隔离 + 服务端渲染管理台 + 全量透传网关 + 只计数打印转发」。

**Architecture:** 身份与组织归属来自 `data/managers.json`（管理员账号名即 URL 第 2 段，每管理员一个 sha256 token）；队伍目录由 DOMjudge 一次性同步进 `teams.json` / `accounts.json`（比赛无关）；网关 `/wxt/{manager}/{token}/...` 剥掉可选的 `api/v4` 后整体透传；管理台页面在 `/wxt/manage/*`、JSON 接口在 `/wxt/manage/api/v2/*`，页面由 Hono 直接输出 HTML，数据以 JSON 内嵌，交互由少量无构建的 Vue 岛屿（Element Plus UMD）承担。

**Tech Stack:** Bun 1.4、Hono 4、zod、bcryptjs、Element Plus 2.14 UMD（随仓库提交）、Vue 3 global build、`bun test`。

**Spec:** `docs/superpowers/specs/2026-11-26-org-gateway-design.md`

## Global Constraints

- 全部路由挂在固定 `/wxt`，不可配置（`CONTEXT_PATH`）。
- 不新增任何 npm 依赖；`apps/server/package.json` 的 `dependencies` 保持 `bcryptjs`、`hono`、`zod`（`pdfkit` 在本计划中被移除）。
- 前端资源以 `import ... with { type: "file" }` 引用并随仓库提交，禁止 CDN、禁止运行时读 `node_modules`。
- 所有持久化走 `JsonStore`（`<dataDir>/*.json`，tmp+rename 原子写）。
- 每个任务结束必须 `bun test apps/server` 全绿、`bunx tsc -p apps/server/tsconfig.json --noEmit` 干净。
- UI 文案中文；不引入国际化框架。
- **路由注册顺序**：`createApp` 末尾的 `registerFallbacks(...)`（`/manage/*` 404 兜底 + 网关通配）永远保持在最后；Task 10–14 的新页面/API 路由一律插在它的注释插入点之上。Hono 实测：兜底会吞掉其后注册的一切 `/manage/*`；`app.use` 只对其后注册的路由生效。这条在每个后续任务的验收里都要成立。
- 管理员账号名只能由超管在创建时设定，之后不可修改。
- 管理台 JSON 接口一律带版本段：`/wxt/manage/api/v2/*`（`API_VERSION` 常量在 `admin/auth.ts`）。页面与静态资源不带版本；无版本或旧版本的 API 路径一律 404，不做别名。
- **提交策略**：本计划整体算**一个开发任务**，中途不 commit（即使某个 Task 自洽）。每个 Task 末尾只做验证；全部 15 个 Task 完成后，由用户在根 AGENTS.md 的要求下**手动确认**，再一次性提交。各 Task 末尾的"提交"字样仅表示"该任务达到可提交质量"，不构成立即提交的指令。

## 依赖注入的统一规则

`createApp` 的 `Deps`（`server.ts:35`）现在一律是"可选字段 + 内部按 `dataDir` 建默认实例"。本计划新增的每个 store 都照这条走，**不要**改成必填参数、也不要从 `index.ts` 手动逐个传：

```ts
// Deps 里加的都是这一种形状
managers?: ManagerStore;  teamsDir?: TeamDirectory;  accountsDir?: AccountDirectory;
orgsDir?: OrgDirectory;   groupsDir?: GroupDirectory; codes?: TeamCodeStore;
printLog?: PrintLog;      audit?: GatewayAudit;
// createApp 内部
const managers = deps?.managers ?? new ManagerStore(join(dataDir, "managers.json"));
```

理由：现有 `server.test.ts` 全部靠 `createApp({ dataDir: tmp })` 起一个完整应用，只要默认构造是自足的，新 store 就不会逼着改几十处测试的调用点。例外只有一个——`SecretBox`：`AccountDirectory.setPassword` 和 `TeamStore` 都要它，而它读 `secret.key`，所以 `createApp` 里建一次（`ensureKeyFile(join(dataDir, "secret.key"))`）并共享，`index.ts` 不必另建。

## 现有路由的去向（`server.ts:127-622`）

实现前先按这张表清点，避免新旧路由并存（并存会导致同一个能力有两个入口，且鉴权中间件只覆盖其中一个）。路径前缀的改名在 Task 3 一次做完，其余到各自任务落地：

| 现有注册                                                                            | 处置            | 新位置                                                                 |
| ------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------- |
| `GET /health`                                                                   | 保留            | 不变                                                                  |
| `GET /public/verify`、`/wait`、`/status`、`/claim`                                 | 保留并扩展         | 加 `/public/verify/pick`                                             |
| `POST /print`                                                                   | 保留            | 处理器换成 `handlePrintSubmit`                                           |
| `POST /admin/api/login`                                                         | 迁             | `${MANAGE_API_PREFIX}/login`                                        |
| `GET /admin/api/print-tasks`、`POST :id/ack`、`GET :id/pdf`、`GET :id/source-html` | **删除**        | 无（PDF 链路整体移除）                                                       |
| `GET /admin/api/balloon-tasks`、`POST :id/ack`                                   | 保留            | `${MANAGE_API_PREFIX}/balloon-tasks`（迁路径，逻辑不动）                      |
| `GET /admin/api/teams`                                                          | 重写            | `${MANAGE_API_PREFIX}/teams`（按组织过滤）                                 |
| `POST /admin/api/teams/sync`                                                    | 迁             | `${MANAGE_API_PREFIX}/settings/sync`（超管）                            |
| `GET` / `PUT /admin/api/settings`                                               | 迁             | `${MANAGE_API_PREFIX}/settings`（收紧为超管）                              |
| `POST /admin/api/data/purge`                                                    | 迁             | `${MANAGE_API_PREFIX}/data/purge`                                   |
| `GET /admin/api/team-codes`、`POST /generate`、`GET /export`、`POST /provision`    | **删除**，能力重新落到 | `${MANAGE_API_PREFIX}/teams/:id/code`、`/teams/bulk`、`/teams/export` |
| `GET /admin/api/login-history`                                                  | 保留            | `${MANAGE_API_PREFIX}/login-history`（字段随 `teamId` 改名）               |
| `GET /admin/api/login-requests`、`POST :id/decision`                             | 保留            | `${MANAGE_API_PREFIX}/login-requests*`（加组织过滤）                       |
| `GET /admin/api/events`                                                         | 保留            | `${MANAGE_API_PREFIX}/events`                                       |
| `GET *`（SPA 托管）                                                                 | **删除**        | 裸 `/wxt` 302 到 `/manage`；`/dj/*` 404                                |

`POST /admin/api/team-codes/provision`（旧的"一键给所有队伍建 DOMjudge 账号并设密码"）没有对应新路由，它的职责并入 Task 12 的 `runBulk(full)` + `resetTeamPassword`——批量重置走同一套 `DjClient.findTeamUser` 守卫，不再单独实现一遍。

## 数据文件归属

`data/` 下每个文件的写入者、读者、清空行为，实现时按这张表对齐（顺序即 purge `targets` 的最终顺序减去非持久项）：

| 文件                        | Store               | 写入者            | 读者                  | purge 清空 |
| ------------------------- | ------------------- | -------------- | ------------------- | -------- |
| `managers.json`           | `ManagerStore`      | 管理员管理页、我的页     | 登录、网关、scope         | **否**    |
| `organizations.json`      | `OrgDirectory`      | 同步             | 页面显示组织名             | **否**    |
| `directory-teams.json`    | `TeamDirectory`     | 同步             | 队伍页、scope、打印、verify | 是        |
| `directory-accounts.json` | `AccountDirectory`  | 同步、重置密码        | 账号列、verify、根代理注入    | 是        |
| `contest-groups.json`     | `GroupDirectory`    | 同步             | 组名显示                | 是        |
| `team-codes.json`         | `TeamCodeStore`     | 单队重置、批量        | verify              | 是        |
| `login-requests.json`     | `LoginRequestStore` | verify、审批      | 总览                  | 是        |
| `login-history.json`      | `LoginHistoryStore` | 验证成功           | 总览/历史               | 是        |
| `balloons.json`           | 现有 balloon 快照       | BalloonService | 总览、气球页              | 是        |
| `print-log.json`          | `PrintLog`          | `/print`       | 总览                  | 是        |
| `gateway-audit.json`      | `GatewayAudit`      | 网关             | 设置页                 | 是        |
| `settings.json`           | `ConfigStore`       | 设置页            | 全局                  | **否**    |
| `secret.key`              | —                   | 首次启动           | `SecretBox`         | **否**    |

被 delete 的旧文件：`settings.json` 的 `admin` 块（保留文件本身）、`team-passwords.json`（不迁移、直接弃用，无需显式删除——文件存在也不会再被读取）。Task 12 摘掉旧 `teamsStore` 后，`teams.json` 从"原始 `DjTeam[]`"变为 `TeamRecord[]`：直接删掉旧文件、留一次重新同步即可（内容全是 DOMjudge 拉下来的，无用户输入）。

## Review Focus

1. **管理员账号名进入 URL 第 2 段**：含 `/`、`..`、空格、`%`、大小写混用或等于保留首段 `public`/`manage`/`print`/`health` 时，必须被创建校验拒绝；`admin` 本身**允许**（它就是默认超管账号名），因此管理台绝不能再用 `/wxt/admin/*`。
2. **网关路径形状**：`/{token}/api/v4/x`、`/{token}/x`、`/{token}/api/v4`（无尾路径）、带 query、带尾斜杠，四种都必须落到上游同一个 `api/v4/x`，不能出现双 `/api/v4/`。
3. **token 校验**：停用的管理员、被重置过的旧 token、格式合法但不存在的 token，三者都必须 401，且响应体不得泄漏是哪一种。
4. **密码可见性**：详情 Dialog 看密码必须重新输入当前管理员的密码；明文不得写进日志、不得出现在任何 GET API 的响应里。
5. **同步的脏数据**：DOMjudge 返回 `organization_id` 指向不存在组织、`group_ids` 含未在连接比赛的 groups 里出现的组、同一队伍在多个比赛重复出现、`location.description` 缺失——四种都必须有确定行为而不是抛错或静默错标。
6. **接口版本段**：`/wxt/manage/api/v2/*` 之外的任何 API 形状（无版本、旧版本、大小写变体）必须 404，不能因为兜底逻辑意外落到网关或被当成页面。

---

### Task 1: 提交前端资源并替换静态托管

**Files:**

- Create: `apps/server/vendor/README.md`
- Create: `apps/server/vendor/element-plus/index.full.min.js`（复制）、`index.css`（复制）、`vue.global.prod.js`（复制）、`zh-cn.min.js`（复制）
- Create: `apps/server/src/ui/assets.ts`
- Create: `apps/server/src/ui/assets.test.ts`
- Create: `apps/server/src/assets.d.ts`（`*.js` / `*.css` 的资产声明，否则 `tsc` 报 TS7016）
- Modify: `apps/server/src/server.ts`（删除 `resolveStaticDir`、`staticDir` dep、`app.get("*")` 里的 SPA 托管块）
- Modify: `apps/server/src/server.test.ts`（删除依赖 `resolveStaticDir` 的用例）
- Modify: `.github/workflows/release.yml:65,107-109`

**Interfaces:**

- Produces: `serveAdminAsset(name: string): Response | null`，`assetPathOf(name: string): string | null`，`ADMIN_ASSET_NAMES: readonly string[]`（初始为四个 vendor 资源；Task 10 会追加 `islands/*.js`）；路由 `GET /wxt/manage/assets/:name{.+}`（regex 参数才能带斜杠，见 Step 6）。

- 资源来源分两类：vendor 资源（`apps/server/vendor/**`）与页面岛屿（`apps/server/src/ui/islands/*.js`），两者都用 `import ... with { type: "file" }` 引用，编译后都在 `B:/~BUN/root/` 下可读。`assets.ts` 用一张 `Record<string, string>`（asset 名 → 文件路径）统一白名单。

- [ ] **Step 1: 复制资源到手**

源：`apps/admin/node_modules/element-plus/dist/index.full.min.js`、`.../dist/index.css`、`.../dist/locale/zh-cn.min.js`、`apps/admin/node_modules/vue/dist/vue.global.prod.js`。目标目录 `apps/server/vendor/`，文件名改为 `element-plus/index.full.min.js`、`element-plus/index.css`、`element-plus/zh-cn.min.js`、`vue/vue.global.prod.js`。

- [ ] **Step 2: 写 vendor/README.md**

内容固定四行：四个文件各自的来源包与版本（Element Plus 2.14.8 / Vue 3）、MIT 许可、刷新方法（`cp` 四条命令，源路径写 `apps/admin/node_modules`，并注明该目录已删除、刷新前需临时装一次）、禁止手工编辑。

- [ ] **Step 3: 写失败的测试 `assets.test.ts`**

```ts
import { describe, expect, test } from "bun:test";
import { ADMIN_ASSET_NAMES, serveAdminAsset } from "./assets";

describe("serveAdminAsset", () => {
  test("returns the element-plus bundle with a javascript content type", async () => {
    const res = serveAdminAsset("element-plus/index.full.min.js");
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect((await res!.text()).length).toBeGreaterThan(1_000_000);
  });
  test("returns the stylesheet and the zh-cn locale", () => {
    expect(serveAdminAsset("element-plus/index.css")?.headers.get("content-type"))
      .toBe("text/css; charset=utf-8");
    expect(serveAdminAsset("element-plus/zh-cn.min.js")?.status).toBe(200);
  });
  test("unknown and traversal names return null", () => {
    expect(serveAdminAsset("../../etc/passwd")).toBeNull();
    expect(serveAdminAsset("element-plus/nope.js")).toBeNull();
    // 只断言这四个都已登记；不要断言长度——Task 10 会追加 islands/*.js，
    // 写死长度会让那次追加变成一次莫名其妙的红。
    for (const n of ["element-plus/index.full.min.js", "element-plus/index.css",
                     "element-plus/zh-cn.min.js", "vue/vue.global.prod.js"]) {
      expect(ADMIN_ASSET_NAMES).toContain(n);
    }
  });
});
```

- [ ] **Step 4: 运行确认失败**

`cd apps/server && bun test src/ui/assets.test.ts` → FAIL「Cannot find module ./assets」。

- [ ] **Step 5: 实现 `assets.ts`**

用 `import epJs from "../../vendor/element-plus/index.full.min.js" with { type: "file" };` 等四行取得路径（`bun build --compile` 会把它解到 `B:/~BUN/root/` 下，`readFileSync` 可读）。`ADMIN_ASSET_NAMES` 是四个白名单字符串；`serveAdminAsset` 只在名字命中白名单时 `readFileSync` 并返回带 content-type、`cache-control: public, max-age=86400` 的 `Response`，否则 `null`。测试环境（`bun test`）下路径是真实磁盘路径，同样走 `readFileSync`。

`assets.d.ts` 的内容只有在写一个 `declare module "*.js" { const p: string; export default p }` 加 `declare module "*.css"` 时才够——已在临时工程验证：**没有它，`tsc` 对这四条 import 一律报 TS7016**（找不到声明）；加了之后 `tsc --noEmit` 干净，`bun build --compile` 也正常。注意不要用 `allowJs: true` 绕过：那会把岛屿 JS 拉进 TS 检查并引入新的类型错误。

- [ ] **Step 6: 注册路由并删掉静态托管**

`server.ts` 里加 `app.get("/manage/assets/:name{.+}", ...)`——必须用 Hono 的 regex 参数（实测 `:name` 只匹配单段，`element-plus/index.css` 会 404；加上 `{.+}` 才能带斜杠）。它不挂任何鉴权中间件（资源本身无数据），位置随意，只要不在 `${MANAGE_API_PREFIX}/*` 的中间件作用域内。删除 `resolveStaticDir`、`Deps.staticDir`、`import` 里不再使用的 `existsSync`/`readFileSync`/`statSync`/`extname`/`sep`，以及 `app.get("*")` 整块。

删掉 `app.get("*")` 会连带丢掉现在由 SPA 兜底提供的"访问 `/wxt/` 得到管理台首页"这条行为，所以一并补两条：

- `app.get("/", (c) => c.redirect("/manage", 302))` —— 裸 `/wxt`（以及在 `/wxt/` 带尾斜杠）跳管理台；未登录时 `requireAdmin` 会把它继续送到 `/manage/login`。
- `app.get("/dj/*", (c) => c.notFound())` —— 收窄原来藏在 SPA 兜底里的 `//dj`、`/DJ/` 判断。`proxy.ts` 的 `makeRootDispatch` 在 `server.ts` 的 fetch 之外先跑，`/dj` 本来就到不了这里，这条只是让直连的旧书签明确 404。

`/wxt/` 的重定向**必须**是显式的根路由：网关 `/:manager/:token/*` 是两段通配，`/wxt/foo` 只有一段，不匹配，一旦没有根路由就会静默 404。

- [ ] **Step 7: 更新 release.yml**

删除 `if [ -d apps/server/static ]` 那行；把 release notes 的「每个 zip 内含：…static/（管理端前端）…」与「静态目录解析顺序…」两句改为「可执行文件单文件自带管理台资源，无需 static 目录」。

- [ ] **Step 8: 全量验证**

`bun test apps/server` 全绿（`server.test.ts` 中引用 `resolveStaticDir` 的用例一并删除）；`bunx tsc -p apps/server/tsconfig.json --noEmit` 干净；`cd apps/server && bun build --compile src/index.ts --outfile dist/t.exe` 后运行 `dist/t.exe`，`curl -I localhost:<port>/wxt/manage/assets/element-plus/index.css` 返回 200 与 363452 字节附近的 content-length。

---

### Task 2: ManagerStore（管理员 + 识别 Token）

**Files:**

- Create: `apps/server/src/managers/store.ts`
- Create: `apps/server/src/managers/store.test.ts`

**Interfaces:**

- Produces:
  
  ```ts
  export type ManagerRole = "super" | "org";
  export type Manager = {
  username: string; passwordHash: string; role: ManagerRole;
  orgIds: string[]; enabled: boolean; mustChangePassword: boolean;
  tokenSha256: string; createdAt: string;
  };
  export function isValidManagerName(name: string): boolean;
  export function generateToken(): string;          // 32 字符，无歧义字符集
  export function hashToken(token: string): string; // sha256 hex
  export class ManagerStore {
  constructor(filePath: string);
  list(): Manager[];
  get(username: string): Manager | null;
  hasSuper(): boolean;
  create(input: { username: string; password: string; role: ManagerRole; orgIds: string[] }):
    { ok: true; manager: Manager; token: string } | { ok: false; reason: "exists" | "bad-name" | "weak-password" };
  update(username: string, patch: { password?: string; orgIds?: string[]; enabled?: boolean }): Manager | null;
  remove(username: string): boolean;
  resetToken(username: string): { token: string; tokenSha256: string } | null;
  findByToken(token: string): Manager | null;
  bootstrapDefault(): void;
  }
  ```

- [ ] **Step 1: 写失败的测试**

```ts
test("bootstrapDefault creates admin/admin and is idempotent", () => {
  const s = new ManagerStore(path);
  s.bootstrapDefault();
  const m = s.get("admin")!;
  expect(m.role).toBe("super");
  expect(m.mustChangePassword).toBe(true);
  expect(m.enabled).toBe(true);
  expect(compareSync("admin", m.passwordHash)).toBe(true);
  const token = m.tokenSha256;
  s.bootstrapDefault();
  expect(s.list()).toHaveLength(1);
  expect(s.get("admin")!.tokenSha256).toBe(token);
});
test("findByToken returns the enabled manager and null for a disabled one", () => { /* create, capture token, then update({enabled:false}) */ });
test("resetToken invalidates the previous token immediately", () => { /* old token → null; new token → manager */ });
test("create rejects duplicate names and reserved route names", () => {
  expect(s.create({ username: "public", password: "abcdef", role: "org", orgIds: [] }))
    .toEqual({ ok: false, reason: "bad-name" });
  expect(s.create({ username: "a/b", password: "abcdef", role: "org", orgIds: [] }))
    .toEqual({ ok: false, reason: "bad-name" });
  expect(s.create({ username: "admin", password: "abcdef", role: "org", orgIds: [] }))
    .toEqual({ ok: false, reason: "exists" });
  expect(s.create({ username: "mod", password: "ab", role: "org", orgIds: [] }))
    .toEqual({ ok: false, reason: "weak-password" });
});
test("remove refuses to delete the last super admin", () => { /* remove("admin") → false */ });
```

`isValidManagerName` 规则固定为：`/^[a-z0-9][a-z0-9_-]{1,31}$/` 且不在保留集 `public`、`manage`、`print`、`health` 内。`create` 的校验顺序固定为「先 exists、再 bad-name、再 weak-password」——所以重复的 `admin` 报 `exists` 而不是 `bad-name`。`admin` 可以正常用作账号名（默认超管就叫 `admin`），因为管理台已经整体搬到 `/wxt/manage/*`，`/wxt/admin/*` 从此完全属于网关。

- [ ] **Step 2: 运行确认失败** `bun test src/managers/store.test.ts`

- [ ] **Step 3: 实现 `store.ts`**

`password` 走 `hashSync(password, 10)`，长度 ≥ 6；`orgIds` 去重保序；`createdAt` 为 ISO；token 明文只在 `create`/`resetToken`/`bootstrapDefault` 的返回值里出现，存 `hashToken(token)`；`bootstrapDefault` 仅在 `list().length === 0` 时创建 `admin`/`admin`/`super`/`mustChangePassword: true`。`remove` 在目标是最后一个 `role === "super"` 时返回 `false`。

- [ ] **Step 4: 运行确认通过**

---

### Task 3: 鉴权切换到 ManagerStore，移除 settings.json 的 admin 块

**Files:**

- Modify: `apps/server/src/admin/auth.ts`
- Modify: `apps/server/src/config.ts`（删 `admin` 分支、`ensureAdminPassword`；保留 `ensureJwtSecret`）
- Modify: `apps/server/src/admin/settings.ts`（删 `admin` patch 分支与 `safeSettingsView.admin`）
- Modify: `apps/server/src/index.ts`（`ensureAdminPassword` → `ManagerStore.bootstrapDefault`；banner）
- Modify: `apps/server/src/server.ts`（全部 `/admin/api/*` 注册与中间件改为 `/manage/api/v2/*`）
- Test: `apps/server/src/admin/auth.test.ts`、`apps/server/src/config.test.ts`、`apps/server/src/admin/settings.test.ts`、`apps/server/src/index.test.ts`、`apps/server/src/server.test.ts`

**Interfaces:**

- Consumes: Task 2 的 `ManagerStore`。

- Produces:
  
  ```ts
  export const ADMIN_COOKIE = "cxtool-admin";
  /** JSON API 版本段。页面与资源不带版本；只有 /manage/api/<ver>/* 是接口。 */
  export const API_VERSION = "v2";
  export const MANAGE_API_PREFIX = `/manage/api/${API_VERSION}`;
  export function createAdminLoginHandler(managers: () => ManagerStore, cfg: () => Config, deps?: Partial<Deps>, limiter?: LoginRateLimiter): MiddlewareHandler;
  export function requireAdmin(managers: () => ManagerStore, cfg: () => Config): MiddlewareHandler;
  export function requireSuper(managers: () => ManagerStore): MiddlewareHandler;   // 依赖 requireAdmin 已 set
  /** 页面用：mustChangePassword 时 302 到 /wxt/manage/password。 */
  export function requirePasswordChangedPage(): MiddlewareHandler;
  /** 接口用：mustChangePassword 时 403 { error: "must-change-password" }。 */
  export function requirePasswordChangedApi(): MiddlewareHandler;
  export type AdminVars = { Variables: { manager: Manager } };
  export function currentManager(c: Context): Manager;   // throw 500 if unset
  export async function adminAuthHeaders(cfg: Config, managers: ManagerStore, username?: string): Promise<Record<string, string>>;
  ```

- [ ] **Step 1: 写失败的测试**

`auth.test.ts` 覆盖：`admin`/`admin` 能登录并拿到 cookie；密码错 401；同一个 `admin` 在 `mustChangePassword` 为真时访问 `/manage/api/v2/settings` 得到 403 且 body 为 `{ error: "must-change-password" }`（登录和 `/manage/api/v2/password` 不受限）；禁用管理员登录 401；`role: "org"` 的管理员访问 `/manage/api/v2/managers` 得 403。

`config.test.ts` 断言 `parseConfig({})` 不再有 `admin` 键、`print.forwardUrl` 默认为空串。

`settings.test.ts` 断言 `settingsPatchSchema` 拒绝含 `admin` 的 patch（`.strict()`），`safeSettingsView` 不含 `admin` 与任何密码。

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 改 `config.ts`**

删除 `admin` schema 分支与 `ensureAdminPassword`、`generateAdminPassword`、`PASSWORD_ALPHABET`；`print` 分支变为 `{ token: z.string().default(""), forwardUrl: z.string().default("") }`。

- [ ] **Step 4: 改 `auth.ts`**

登录体 `{ username, password }` → `managers().get(username)`，`!manager || !manager.enabled || !compare(...)` 一律同一句 `LOGIN_FAILED`；JWT `sub` 用 `manager.username`，TTL 仍取 `cfg().jwt.ttlSeconds`（`sessionTtlSeconds` 随 `admin` 块一起消失）。`requireAdmin` 在解出 `sub` 后 `managers().get(sub)`，缺失或 `enabled === false` 也 401，然后 `c.set("manager", manager)`。

`mustChangePassword` 用两个中间件分开，避免"一个中间件猜请求种类"：

- `requirePasswordChangedPage()`：`mustChangePassword` 为真 → 302 `Location: /wxt/manage/password`；否则放行。只挂在页面路由上（`/manage`、`/manage/teams` 等）。
- `requirePasswordChangedApi()`：`mustChangePassword` 为真 → 403 `{ error: "must-change-password" }`；否则放行。挂在 `${MANAGE_API_PREFIX}/*` 的 group 上，但登录与改密两个路由在 group 之外单独注册，天然不受限。

版本段是**本步唯一新增的常量**（连同 Task 2 的 `ManagerStore` 一起在 Task 3 落地）。所有路由注册与比较都用 `${MANAGE_API_PREFIX}` 拼，不写死 `/manage/api/v2`，以后升 `API_VERSION` 只改一处。同一步里把 `server.ts` 里所有 `/admin/api/...` 的注册路径改成 `${MANAGE_API_PREFIX}/...`，并补一条 404 测试：`GET /manage/api/teams` 与 `GET /manage/api/v1/teams` 都必须 404（不留无版本别名、不认旧版本）。

**中间件必须写在路由之前**：Hono 实测 `app.use("/manage/api/*", mw)` 只对注册在其后的路由生效——反过来放，那些路由就是完全未鉴权的，而且不会报错。所以本步的顺序固定为：

```ts
app.post(`${MANAGE_API_PREFIX}/login`, createAdminLoginHandler(managers, cfg, deps));
app.use(`${MANAGE_API_PREFIX}/*`, requireAdmin(managers, cfg));
app.use(`${MANAGE_API_PREFIX}/*`, requirePasswordChangedApi());
// 之后才是其余所有 ${MANAGE_API_PREFIX}/* 路由
```

登录与改密两个路由**在 `app.use` 之前**注册，这就是它们不受 `mustChangePassword` 限制的实现方式（不是靠中间件里判断路径）。

- [ ] **Step 5: 改 `settings.ts` / `index.ts`**

`settingsPatchSchema` 用 `.strict()`；`safeSettingsView` 去掉 `admin`；`index.ts` 建 `ManagerStore(storePath("managers.json"))` 并 `bootstrapDefault()`，banner 改为打印 `账号    admin / admin（首次登录需修改密码）`，其余行保留。

`SseBus` 的频道名 `"admin"` **保持不变**（`server.ts`、`balloon/service.ts:526`、`print` 回调用它，改名会牵动四个测试文件，且它对浏览器不可见——`/manage/api/v2/events` 的订阅方在服务端）。只改路由路径，不改频道标识。

- [ ] **Step 6: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 4: 队伍目录与比赛无关的同步（组织 / 组别 / 座位 / 多比赛 / 多账号）

**Files:**

- Create: `apps/server/src/directory/teams.ts`、`apps/server/src/directory/accounts.ts`、`apps/server/src/directory/orgs.ts`
- Create: `apps/server/src/directory/sync.ts`、`apps/server/src/directory/sync.test.ts`
- Modify: `apps/server/src/domjudge/client.ts`（新增 `getOrganizations`、`getGroups`、`getAllTeams`、`getUsers`）
- Modify: `apps/server/src/admin/purge.ts`（改成通用 store 列表）
- **Modify（不删）**: `apps/server/src/store/teams.ts`、`apps/server/src/teams/sync.ts` —— 这两个文件**只在 Task 12 的最后一步删除**。本任务先用新的 `directory/` 与它们并存：旧 store 继续服务 `verify.ts`、`proxy.ts`、`/print`、`/manage/api/v2/teams`，新目录只被同步写入。理由：`store/teams.ts` 的消费者分布在后继五个任务里，若在此删除，Task 5–11 期间整个仓库编译不过，每个任务的验收都会红。

**Interfaces:**

- Consumes: `DjClient`。
- Produces:
  
  ```ts
  export type TeamRecord = { id: string; icpcId: string | null; name: string; displayName: string | null;
  orgId: string | null; groupIds: string[]; seat: string | null; contestIds: string[]; members: string[] };
  export type TeamAccount = { username: string; userId: string; roles: string[]; enabled: boolean; passwordEnc: string | null };
  export type DjOrg = { id: string; name: string; shortname?: string; formal_name?: string };
  export type DjGroup = { id: string; name: string };
  export type GroupDirectory = { load(): DjGroup[]; replace(rows: DjGroup[]): void; nameOf(groupId: string): string | null };
  export type SyncSource = {
  getOrganizations(): Promise<DjOrg[]>; getAllTeams(): Promise<DjTeam[]>;
  getContests(): Promise<DjContest[]>; getTeams(cid: string): Promise<DjTeam[]>;
  getGroups(cid: string): Promise<DjGroup[]>; getUsers(): Promise<DjUser[]>;
  };
  export class TeamDirectory { load(): TeamRecord[]; replace(rows: TeamRecord[]): void; get(teamId: string): TeamRecord | null; orgOf(teamId: string): string | null; }
  export class AccountDirectory { replace(map: Record<string, TeamAccount>): void; all(): Record<string, TeamAccount>; byTeam(teamId: string): TeamAccount[]; setPassword(teamId: string, username: string, plain: string): void; passwordOf(teamId: string, username: string): string | null; firstTeamRole(teamId: string): TeamAccount | null; }
  export class OrgDirectory { load(): DjOrg[]; replace(rows: DjOrg[]): void; nameOf(orgId: string | null): string | null; }
  export type SyncReport = { organizations: number; teams: number; accounts: number; contests: number; teamsWithoutOrg: number };
  export async function syncDirectory(src: SyncSource, dirs: { teams: TeamDirectory; accounts: AccountDirectory; orgs: OrgDirectory; groups: GroupDirectory }, contestId: string): Promise<SyncReport>;
  export function purgePulledData(deps: {
  dataDir: string;
  liveCfg: Config;
  targets: Array<{ name: string; store: JsonStore<unknown> }>;
  resetContestId?: (next: Config) => void;
  }): { counts: Record<string, number>; filesRemoved: number };
  ```

`SyncSource` 的方法名必须与 `DjClient` 的**新增**名字一致：`getAllTeams()`（无 `cid`）是新增的，`getTeams(cid)` 是既有方法——计划只给 `SyncSource` 写 `getAllTeams()`，不要写 `getTeams()`，否则 `DjClient` 的现行签名 `getTeams(contestId: string)` 与它冲突（TS 会因参数个数不兼容报错）。`byIcpcId` 不提供：`icpcId` 改名后已无调用方，真要按它查找会重新引入一个不可靠的键。

- [ ] **Step 1: 写失败的测试 `sync.test.ts`**

固定三支队伍：`t1`（org `o1`，`group_ids: ["1", "99"]`，其中 `99` 不在连接比赛的 groups 里，seat `A-101`，出现在 c1 和 c2）、`t2`（`organization_id` 指向不存在的 `o9`，无 location）、`t3`（无 org，`group_ids: []`）。三个账号挂在 `t1`（两个 team 角色、一个 jury）。连接比赛 `c1` 的 groups 只有 `[{ id: "1", name: "正式组" }]`。

```ts
test("syncs org, group, seat and every contest a team belongs to", async () => {
  const report = await syncDirectory(source, dirs, "c1");
  // t2 指向不存在的 o9、t3 无组织 → 两者都算 without-org
  expect(report).toMatchObject({ organizations: 2, teams: 3, accounts: 3, contests: 2, teamsWithoutOrg: 2 });
  const t1 = dirs.teams.get("t1")!;
  expect(t1).toMatchObject({ orgId: "o1", groupIds: ["1", "99"], seat: "A-101", contestIds: ["c1", "c2"] });
  expect(t1.name).toBe("Team One");
});
test("a team whose organization is missing keeps the raw id and counts as without-org", () => {
  expect(dirs.teams.get("t2")!.orgId).toBe("o9");
  expect(dirs.orgs.nameOf("o9")).toBeNull();
  expect(dirs.teams.get("t2")!.seat).toBeNull();
});
test("accounts are grouped per team and the first team-role account wins", () => {
  expect(dirs.accounts.byTeam("t1")).toHaveLength(3);
  expect(dirs.accounts.firstTeamRole("t1")!.username).toBe("team1");
  expect(dirs.accounts.byTeam("t2")).toHaveLength(0);
});
test("a team listed by two contests is not duplicated", () => { expect(dirs.teams.load()).toHaveLength(3); });
test("a group id absent from the connected contest's groups keeps its raw id and shows no name", async () => {
  const t1 = dirs.teams.get("t1")!;
  expect(t1.groupIds).toEqual(["1", "99"]);
  expect(dirs.groups.nameOf("1")).toBe("正式组");
  expect(dirs.groups.nameOf("99")).toBeNull();
});
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 扩展 `DjClient`**

新增 `getOrganizations(): Promise<DjOrg[]>`（`GET organizations`）、`getAllTeams(): Promise<DjTeam[]>`（`GET teams`，无 cid）、`getGroups(cid): Promise<DjGroup[]>`（`GET contests/{cid}/groups`）、`getUsers(): Promise<DjUser[]>`（`GET users`）。每场的队伍列表直接复用现有 `getTeams(contestId)`，不再包一层 `getContestTeams` 别名。`DjTeam` 增加 `group_ids?: string[]`。

- [ ] **Step 4: 实现三个目录类**

`TeamDirectory.replace` 直接覆盖数组（同步是全量）。`AccountDirectory.replace` 存成 `Record<string, TeamAccount>`（key = `${teamId}\u0000${username}`），`byTeam` 筛前缀，`firstTeamRole` 取 `roles.length > 0 && roles.every(r => r === "team")` 的第一个。`setPassword` 用注入的 `SecretBox` 加密到 `passwordEnc`。`GroupDirectory` 与 `OrgDirectory` 同构：`replace` 覆盖、`nameOf` 未命中返回 `null`（不抛错）。

- [ ] **Step 5: 实现 `syncDirectory`**

顺序：organizations → teams（无 cid）→ contests → 每个 contest 的 teams 建 `contestIds` → groups（只在 `contestId` 里取，组名缓存供显示）→ users。`teamsWithoutOrg` 计 `orgId` 为 `null` **或** 组织镜像里没有的。任何单个 contests/groups/users 请求失败只降级该项并记录 warn，不整次失败；organizations 与 teams 失败则抛错。

**`users` 失败是唯一不能"留空"的一项**：`accounts` 里的 `passwordEnc` 是本地生成的（DOMjudge 的 `GET /users` 从不返回密码），把它降级成 `{}` 等于一次瞬时网络抖动就永久抹掉全部已设置密码。所以 `getUsers()` 失败时**跳过 `accounts.replace`**（保留上一份 `directory-accounts.json`）、记 warn、`report.accounts` 报 0，且必须有测试：先成功同步一次并 `setPassword`，再让 `getUsers` 抛错重跑 `syncDirectory`，断言 `passwordOf` 仍返回原密码、`report.accounts === 0`。`contests`/`groups` 失败才可以留空，它们不承载本地数据。

- [ ] **Step 6: 接上新同步，旧 store 保持可用**

`index.ts` 里建 `TeamDirectory` / `AccountDirectory` / `OrgDirectory` / `GroupDirectory`，把同步改为**一次拉取、就地写两份**（不重复请求上游）：

```ts
// syncDirectory 已经拿到 contests/{cid}/teams 的原始数组；把它同时喂给旧 store
const report = await syncDirectory(djClient, dirs, contestId);
teamsStore.save(dirRawTeams(dirs.teams.load()));  // TeamRecord[] → DjTeam[] 的最小映射
```

`dirRawTeams` 只需把 `{id, icpcId, name, displayName, orgId, seat, members}` 映回 `DjTeam` 的 `{id, icpc_id, name, display_name, organization_id, location: {description}, members}`——旧消费者（`verify` 的名称查找、`proxy` 的 `findTeamUser`、`BalloonService.refresh`、队伍页）用到的字段仅此而已。

新目录落 `directory-teams.json`、`directory-accounts.json`、`organizations.json`、`contest-groups.json`——**故意不复用 `teams.json`**：它现在存的是原始 `DjTeam[]`，与 `TeamRecord[]` 形状不同，共用文件名会在双写期互相覆盖（后写者赢，`verify` 或队伍页会安静地拿到错误的形状）。Task 12 摘掉旧 store 时，把 `directory-teams.json` 定名回 `teams.json`。

- [ ] **Step 7: 重写 purge 为通用 store 列表**

计数改为遍历 `targets`（数组长度 → 对象长度），返回 `counts: Record<string, number>`；不再有 `passwords`/`teamCodes` 专名。`ARCHIVE_DIRS` 只剩 `printed`——`pdf/` 随 PDF 链路一起消失，`filesRemoved` 保留（`printed/` 里是旧版本历史遗留的源码副本，清空数据时一并删）。`resetContestId` 与归档目录清理保持不变。同步更新 `purge.test.ts`。

- [ ] **Step 8: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 5: 识别码 store 与批量操作（增量 / 全部重置）

**Files:**

- Create: `apps/server/src/directory/codes.ts`、`apps/server/src/directory/codes.test.ts`
- Create: `apps/server/src/directory/bulk.ts`、`apps/server/src/directory/bulk.test.ts`

**Interfaces:**

- Produces:
  
  ```ts
  export class TeamCodeStore {
  get(teamId: string): string | null;
  set(teamId: string, code?: string): string;        // 省略则生成 12 位无歧义码
  findByCode(code: string): { teamId: string; code: string } | null;
  clear(): void;
  all(): Record<string, string>;
  }
  export type BulkMode = "incremental" | "full";
  export type BulkPlan = { teamIds: string[]; codes: number; passwords: number };
  export function planBulk(mode: BulkMode, teams: TeamRecord[], codes: TeamCodeStore, accounts: AccountDirectory): BulkPlan;
  ```

- [ ] **Step 1: 写失败的测试**

```ts
test("incremental plans only teams missing a code or a team-role password", () => { /* t1 已有码无密码、t2 无码、t3 齐全 → plan 含 t1、t2 */ });
test("full plans every team that has a team-role account", () => { /* → 全部 ids, codes === ids.length, passwords === ids.length */ });
test("a code generated twice for different teams is unique", () => { /* 生成 500 个，Set 大小 500 */ });
test("codes are looked up case-insensitively", () => { /* findByCode("ABCDEF...".toLowerCase()) 命中 */ });
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现**

`codes.ts` 复用 `store/teams.ts` 里的字符集与长度（`23456789abcdefghjkmnpqrstuvwxyz`，12 位），键为 teamId。`planBulk` 只做计划，不写盘。

`incremental` 的判定逐条落到字段上：`codes.get(teamId) == null` → 缺码；`accounts.firstTeamRole(teamId) == null` 或 `passwordOf(teamId, that.username) == null` → 缺密码。任一成立即进 `teamIds`；`codes`/`passwords` 分别记需要生成的数量，二者可能不等（例如有码但无密码的队伍 `codes +1` 不成立、`passwords +1` 成立）。`full` 则把**所有有 team 角色账号的队伍**都收进来，`codes = passwords = teamIds.length`。

- [ ] **Step 4: 运行确认通过（提交须等全部任务完成后统一确认）**

---

### Task 6: 登录请求带组织/座位，verify 支持多账号选择

**Files:**

- Modify: `apps/server/src/auth/loginRequests.ts`（`icpcId` 改名 `teamId`；新增 `orgId`、`orgName`、`seat`、`accountUsername`）
- Modify: `apps/server/src/auth/token.ts`（`TeamTokenPayload` 增加 `account: string | null`）
- Modify: `apps/server/src/admin/loginHistory.ts`（`icpcId` 同样改名 `teamId`，保持与登录请求同键）
- Modify: `apps/server/src/domjudge/verify.ts`
- Modify: `apps/server/src/pages/teamPages.ts`（新增 `verifyAccountPickerPage`）
- Modify: `apps/server/src/server.ts`（`/public/verify` 三态分支 + `/public/verify/pick`）
- Test: `apps/server/src/auth/loginRequests.test.ts`、`apps/server/src/auth/token.test.ts`、`apps/server/src/domjudge/verify.test.ts`、`apps/server/src/pages/teamPages.test.ts`

**Interfaces:**

- Produces:
  
  ```ts
  // LoginRequest 形状（auth/loginRequests.ts）
  export type LoginRequest = {
  id: string;
  teamId: string;            // 原 icpcId 改名：DOMjudge external id
  teamCode: string;
  teamName: string;
  orgId: string | null;
  orgName: string | null;
  seat: string | null;
  accountUsername: string | null;   // 窗口外创建时留 null，claim 时补
  ip: string | null;
  requestedAt: string;
  status: LoginRequestStatus;
  decidedAt: string | null;
  };
  // auth/token.ts
  export type TeamTokenPayload = { role: "team"; sub: string; account: string | null };
  export async function signTeamToken(secret: string, ttlSeconds: number, sub: string, account?: string | null): Promise<string>;
  export async function verifyTeamToken(secret: string, token: string): Promise<TeamTokenPayload | null>;
  // domjudge/verify.ts
  export type VerifyResult =
  | { ok: true; token: string; account: string }
  | { ok: false; reason: "bad-code" | "outside-window" }
  | { ok: false; reason: "waiting"; request: LoginRequest }
  | { ok: false; reason: "choose-account"; teamId: string; accounts: Array<{ username: string; label: string }> };
  export async function verifyTeamCode(code, deps: {
  codes: TeamCodeStore; teams: TeamDirectory; accounts: AccountDirectory; orgs: OrgDirectory;
  cfg: Config; now?: Date; requests?: LoginRequestStore;
  context?: { ip?: string | null; teamNameOf?: (teamId: string) => string; orgNameOf?: (orgId: string | null) => string | null; onRequestCreated?: (r: LoginRequest) => void };
  account?: string;   // 已在选择页选定的账号名
  }): Promise<VerifyResult>;
  export function verifyAccountPickerPage(teamName: string, accounts: Array<{ username: string; label: string }>, next: string | null): Response;
  ```
  
  `verifyTeamToken` 对旧 token（无 `account` 字段）返回 `account: null`，不失败——这是唯一保留的向后兼容点，因为 cookie 可能跨版本存活。

- [ ] **Step 1: 写失败的测试**

```ts
test("single team-role account signs a token carrying that account", async () => {
  const r = await verifyTeamCode(CODE, deps());
  expect(r.ok).toBe(true);
  expect((await verifyTeamToken("s", r.token))!.account).toBe("team1");
});
test("two team-role accounts ask the caller to pick, and picking signs the chosen one", async () => {
  const first = await verifyTeamCode(CODE, deps({ accountsTwoTeamRoles: true }));
  expect(first).toMatchObject({ ok: false, reason: "choose-account" });
  const second = await verifyTeamCode(CODE, deps({ accountsTwoTeamRoles: true, account: "team2b" }));
  expect(second.ok).toBe(true);
});
test("a jury account is never choosable and never injected", async () => { /* firstTeamRole / picker list 只含 team 角色 */ });
test("the approval request records org, org name and seat", async () => {
  const r = await verifyTeamCode(CODE, deps({ outsideWindow: true }));
  expect(r.ok).toBe(false);
  expect(r.reason).toBe("waiting");
  expect((r as any).request).toMatchObject({ orgId: "o1", orgName: "清华大学", seat: "A-101" });
});
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现**

`LoginRequestStore.create` 四个新字段一律显式写入（可为 `null`）。`verifyTeamCode` 顺序：窗口 → 找码（`codes.findByCode`）→ 取 `TeamDirectory.get(teamId)` → 取 team 角色账号：0 个 → `bad-code`；1 个 → 直接签；>1 且未给 `account` → `choose-account`；>1 且给了但不在可选集 → `bad-code`。窗口外统一走 waiting，请求里带 org/seat，`accountUsername` 先留 `null`，claim 时再补。

- [ ] **Step 4: 接 HTTP 分支**

`/public/verify` 拿到 `choose-account` 时渲染选择页，表单 POST 到 `/public/verify/pick`（body：`teamId`、`account`、`code`、`next`），后者重新调 `verifyTeamCode` 并带上 `account`，成功即种 cookie 重定向。`/public/verify/claim` 里 `signTeamToken(..., consumed.teamId, consumed.accountUsername)`。

`LoginRequest` 的身份字段在此一并改名：`icpcId` → `teamId`（`LoginRequestStore` 的 `NewLoginRequest`、`create`、以及 pending 复用查找的键都随之换）。原因：teamId 是 DOMjudge external id，是多账号、网关、打印日志共用的唯一键；icpcId 可缺失且在同一团队只表示一个竞赛标签。顺带把 `teamName` 保留原名（仍是展示名）。这条改名必须在 Step 1 的测试里体现（`expect(request.teamId).toBe("t1")`）。

- [ ] **Step 5: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 7: 根代理按 token 的 account 注入登录

**Files:**

- Modify: `apps/server/src/domjudge/proxy.ts`（`forwardToDj` 与 `handleRootDjProxy` 的依赖从 `TeamStore` 改为 `AccountDirectory`）
- Modify: `apps/server/src/index.ts`、`apps/server/src/server.ts` 的传参
- Test: `apps/server/src/domjudge/proxy.test.ts`

**Interfaces:**

- Consumes: `verifyTeamToken` 返回的 `{ sub, account }`。

- Produces: `makeRootDispatch(serving, src, accounts: AccountDirectory)`；`handleRootDjProxy(req, src, accounts)`。

- [ ] **Step 1: 写失败的测试**

```ts
test("injects X-DOMjudge-Login/Pass from the token's account claim", async () => { /* /login 请求，命中 accounts.passwordOf */ });
test("injects nothing when the account claim is null", async () => { /* 无 x-domjudge-login 头 */ });
test("strips any client-supplied x-domjudge-login (no privilege escalation)", async () => { /* 请求自带该头，上游收到的仍是 token 决定的那个 */ });
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现**

`if (/(^|\/)login(\/|$)/.test(rest))` 分支里改为 `payload.account` 存在才注入；`passwordOf(payload.sub, payload.account)` 为 `null` 时不注入；客户端自带的 `x-domjudge-login`/`x-domjudge-pass` 无论注入与否都先设为 `undefined` 再按需写入。

**注入前还要过一次角色校验**：`payload.account` 必须属于 `payload.sub` 这支队伍的 team 角色账号集合（`roles` 非空且全为 `"team"`）；不是则不注入（等于未登录），**绝不**退化成"注入别的角色"或"注入 firstTeamRole"。Task 6 的审查发现过一条真实提权路径：窗口外创建请求时把表单里 POST 的账号名原样存进 `accountUsername`，管理员批准后 `/claim` 就把它签进 token 的 `account` 声明，于是一个只知道本队识别码的人可以把自己登成同队的裁判账号、乃至任意用户名。Task 6 已在两处堵住（创建时恒 `null`、claim 时校验后回退），本步的注入点校验是第三道，必须有一条测试：伪造一个 `account` 指向非 team 角色账号的 token 请求 `/login`，上游**收不到** `x-domjudge-login`。

- [ ] **Step 4: 运行确认通过（提交须等全部任务完成后统一确认）**

---

### Task 8: 打印只计数 + 转发，删除 PDF 链路

**Files:**

- Create: `apps/server/src/print/forward.ts`、`apps/server/src/print/forward.test.ts`
- Delete: `apps/server/src/print/callback.ts`、`callback.test.ts`、`pdf.ts`、`pdf.test.ts`、`pdfRoute.test.ts`、`format.ts`、`format.test.ts`、`sourceHtml.ts`、`sourceHtml.test.ts`、`sourceRoute.test.ts`、`queue.ts`、`queue.test.ts`（即 `src/print/` 目录整体删除，只留新建的 `forward.ts` 与 `forward.test.ts`）
- Modify: `apps/server/src/server.ts`（`/print` 处理器换成 `handlePrintSubmit`；`/manage/api/v2/print-tasks*` 四个路由全删）
- Modify: `apps/server/src/index.ts`、`apps/server/package.json`（删 `pdfkit`、`@types/pdfkit`）

**Interfaces:**

- Produces:
  
  ```ts
  export type PrintRow = { teamId: string; orgId: string | null; teamName: string;
  seat: string | null; filename: string; at: string; ip: string | null; forwarded: boolean };
  export class PrintLog {
  /** Underlying store; exposed so purge can clear it like every other target. */
  readonly store: JsonStore<PrintRow[]>;
  append(row: PrintRow): void; list(): PrintRow[]; clear(): void;   // 环形上限 5000
  }
  export async function handlePrintSubmit(c: Context, deps: {
  cfg: () => Config; teams: TeamDirectory; log: PrintLog;
  fetchImpl?: typeof fetch;
  }): Promise<Response>;
  ```

- [ ] **Step 1: 写失败的测试**

```ts
test("wrong or missing print token returns 403 and logs nothing", async () => { });
test("a submission logs org and seat resolved from teamid", async () => {
  // form: teamid=t1, teamname=Team One, location=A-101, original=main.cpp, file
  expect((await res.json()).ok).toBe(true);
  const row = log.list()[0]!;
  expect(row).toMatchObject({ teamId: "t1", orgId: "o1", seat: "A-101", filename: "main.cpp", forwarded: true });
});
test("without forwardUrl it counts and does not call upstream", async () => { /* fetch 未被调用，forwarded: false */ });
test("forwards CodeHandler field names and infers lang from the extension", async () => { /* body 里 team/tname/filename/lang === "cpp" */ });
test("an unknown teamid still counts with a null org", async () => { /* teamId 保留原文，orgId null */ });
test("a successful forward relays the upstream plain text and a failed one still says ok", async () => {
  /* 第一次 fetch 返回 "Code Print ID 12#34" → 响应体含该串；
     第二次 fetch 抛错 → 响应仍是 { ok: true }，forwarded: false */
});
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现**

鉴权用 `org.domjudge.print-token` 头对 `cfg().print.token`（空配置时一律 403）。`file` 缺失 → 400。

转发目标是 xcpc-tools 的 `print/{secretRoute}`（`xcpc-tools/packages/server/handler/printer.ts:168` 的 `CodeHandler`），字段名必须与它一致：`file`（原文件）、`team`（= teamid）、`tname`（= teamname）、`filename`（= original）、`location`（= location）、`lang`（由扩展名推：`c`/`cpp`/`py`/`txt`/`java`，其它给 `txt`）、`group`（暂不发，让对端按默认分组）。响应用 `FormData` 重建，不落盘 `file` 内容。

转发成功时**把上游的纯文本响应体原样返回给队伍**——`CodeHandler` 会回 `The code has been submitted. Code Print ID: 12#34`，DOMjudge 会把打印命令的 stdout 显示给队伍，这条信息才有用。转发失败只把 `forwarded` 记 `false` 并告警，同时返回 `{ ok: true }`：**不**让队伍看到失败，因为计数已经完成，而 400/500 会让队伍以为打印没提交、反复重试。未配置 `forwardUrl` 时只计数，同样返回 `{ ok: true }`。

- [ ] **Step 4: 移除 PDF 链路并让 purge 覆盖 print-log**

删 `/manage/api/v2/print-tasks*` 全部四个路由与 `handlePrintCallback` 引用；`pdfkit` 从 `package.json` 移除；`purge` 的 `targets` 增加 `{ name: "prints", store: printLog.store }`。

`index.ts` 与 `server.ts` 的 `Deps` 同时去掉 `printQueue`（`PrintQueue` 类型与 `printQueue` 字段一起删），否则 `bunx tsc` 会留下一个只被删掉的模块引用的死类型。`index.ts:66` 的 `new PrintQueue(storePath("print-tasks.json"))` 与传给 `createApp` 的那行一并删。

`purge.test.ts:72` 起的 `printQueue` 构造不要改成裸 `new JsonStore(join(dataDir, "print-tasks.json"), [])` 图省事——`print-tasks.json` 已不是本工具的持久文件，那样等于给一个已删除的概念发绿牌。把那几条断言改为指向 `prints`（`print-log.json`）。`admin/auth.test.ts` 里引用 `printQueue` 的地方同理删除。

- [ ] **Step 5: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 9: 透传网关 + 调用审计

**Files:**

- Create: `apps/server/src/gateway/gateway.ts`、`apps/server/src/gateway/gateway.test.ts`
- Create: `apps/server/src/gateway/audit.ts`
- Modify: `apps/server/src/server.ts`（注册 `app.all("/:manager/:token/*")`，位置见 Step 4）

**Interfaces:**

- Produces:
  
  ```ts
  export type GatewayCall = { manager: string; method: string; path: string; status: number; at: string; ip: string | null };
  export class GatewayAudit {
  /** Underlying store; exposed so purge can clear it like every other target. */
  readonly store: JsonStore<GatewayCall[]>;
  append(row: GatewayCall): void; list(): GatewayCall[]; clear(): void;   // 上限 5000
  }
  export type GatewayDeps = {
  managers: () => ManagerStore; cfg: () => Config; audit: GatewayAudit;
  fetchImpl?: typeof fetch;
  ipOf?: (c: Context) => string | null;
  };
  export async function handleGateway(c: Context, deps: GatewayDeps): Promise<Response>;
  export function gatewayUpstreamPath(rest: string): string;   // 剥掉可选 api/v4
  export function gatewayTokenOf(c: Context, tokenSegment: string): string;  // URL 段 > Authorization(Bearer/裸) > Cookie
  ```

- [ ] **Step 1: 写失败的测试**

```ts
test("both path shapes reach api/v4 once", () => {
  expect(gatewayUpstreamPath("/api/v4/contests")).toBe("/contests");
  expect(gatewayUpstreamPath("/contests")).toBe("/contests");
  expect(gatewayUpstreamPath("/api/v4")).toBe("/");
  expect(gatewayUpstreamPath("")).toBe("/");                       // Hono 对 /admin/TOK 给 undefined 的 rest
  expect(gatewayUpstreamPath("/api/v4/contests/3/balloons")).toBe("/contests/3/balloons");
});
test("a bare /wxt/{manager}/{token} reaches the api root instead of blowing up", async () => {
  /* fetch 收到的上游 URL 是 {baseUrl}/api/v4/ */
});
test("forwards method, body, query and status verbatim", async () => { /* POST /wxt/mod/T/api/v4/contests/3/balloons/7/done?x=1 */ });
test("upstream credentials are injected and the caller's are dropped", async () => { /* 上游 Authorization 是 Basic admin:pass */ });
test("an unknown manager, a disabled manager and a stale token all answer 401 with the same body", async () => { });
test("each call appends one audit row with the manager name and upstream status", async () => { });
test("the token may come from Authorization when the URL segment is wrong", async () => { /* Bearer 与裸值都命中 */ });
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现**

`gatewayTokenOf` 的优先级：URL 段先过 `findByToken`；失败再试 `authorization`（先剥 `Bearer `）与 `Cookie` 里同名值。上游 URL = `{baseUrl}/api/v4` + `gatewayUpstreamPath(rest)` + `new URL(c.req.url).search`。转发用 `fetch(..., { redirect: "manual", signal: AbortSignal.timeout(timeout) })`，请求头复制后删掉 `host`、`cookie`、`authorization`、`content-length`、hop-by-hop，写入 `Authorization: Basic <adminUser:adminPassword>`；响应头同样滤掉 hop-by-hop 与 `content-encoding`（body 已解压），状态与 body 原样。401 响应固定 `{ error: "unauthorized" }`。审计行无论成败都写。

**`rest` 可能是 `undefined`**：实测 Hono 4.9.7 下 `app.all("/:manager/:token/*")` 同样匹配 `/admin/TOK` 与 `/admin/TOK/`，此时 `c.req.param("*")` 是 `undefined`。所以 `rest = c.req.param("*") ?? ""`，`gatewayUpstreamPath("")` 返回 `"/"` —— 上游就是 `{baseUrl}/api/v4/`，正好是 DOMjudge 的 API 根（`curl /wxt/admin/TOK` 应当给出与 `curl {dj}/api/v4/` 一致的响应，而不是 500）。这条要写成第一条测试，因为它在真实调用里很容易先撞上。

- [ ] **Step 4: 注册路由**

顺序（Hono 按注册顺序匹配，已在临时 Hono 工程实测：**具体路由先注册者优先**，通配放最后兜底）：

1. 所有具体页面（`/manage`、`/manage/teams`、`/manage/login`、`/manage/assets/:name{.+}` 等）与 `${MANAGE_API_PREFIX}/*` 路由
2. `app.all("/manage/*", (c) => c.notFound())` —— 管理台拼错的地址快速 404，不让它掉进网关
3. `app.all("/:manager/:token/*", (c) => handleGateway(c, gatewayDeps))`

实测结果（顺序 1→2→3）：`/manage`、`/manage/login`、`/manage/api/v2/teams`、`/manage/assets/...`、`/public/verify` 全部命中各自处理器；`/manage/nope/deep` 是 404；`/admin/TOK/api/v4/contests` 与 `/mod/TOK/api/v4/contests` 都是网关。**把网关注册在最前面会整体失败**——`/manage/login`、`/public/verify` 会被当成 `manager`/`token` 两段吞掉。

补四条顺序测试：`GET /wxt/public/verify` 仍是队伍页；`GET /wxt/manage/teams` 仍是队伍页；`GET /wxt/manage/nope/deep` 404；`GET /wxt/admin/{token}/api/v4/contests` 是网关（超管账号名恰好为 `admin` 也能用）。purge 的 `targets` 增加 `{ name: "gateway-audit", store: audit.store }`。

**兜底必须真的在最后——这条要用一个标记隔开，不能靠"记得往中间插"**：

本任务是计划中第一个注册「匹配一切 `manage/*`」的兜底，而 Task 10–14 还要往 `createApp` 里继续加页面与 API 路由。Hono 实测：**先注册的 `app.all("/manage/*")` 会吞掉其后注册的所有 `/manage/*` 路由**（`/manage/login` 变成兜底的 404），所以兜底与网关一旦写在函数中间，后面每个任务都会被它挡住。同理 `app.use("/manage/api/*", requireAdmin)` **只对注册在其后的路由生效**——反过来放会留下未鉴权的接口。

因此 `createApp` 的末尾固定成这两行，并在它上面留一行醒目注释作插入点：

```ts
  // ==== 具体路由挂载到此为止：以下兜底与网关必须保持在最后 ====
  registerFallbacks(app, { gateway: gatewayDeps, manage: true });
  return app;
```

`registerFallbacks(app, deps)` 内部按顺序做两件事：`app.all("/manage/*", c => c.notFound())`、`app.all("/:manager/:token/*", c => handleGateway(c, deps.gateway))`。Task 10–14 一律把新路由插在那行注释**之上**，绝不改 `registerFallbacks` 的位置。同一条规则也适用于中间件：`app.use("/manage/api/*", requireAdmin(...))` 与 `requirePasswordChangedApi()` 必须在所有 `${MANAGE_API_PREFIX}/*` 路由之前注册（Task 3 就位，后续任务只需在它下面追加路由）。

管理台整体从 `/wxt/admin/*` 迁到 `/wxt/manage/*`（含页面、API、资源、cookie 路径），这是已拍板的决定：`admin` 要留给管理员账号名做 URL 第 2 段。旧 `/wxt/admin/*` 不留跳转。`ADMIN_COOKIE` 的 `Path` 保持 `/wxt/`（cookie 名不变即可，路径无需随页面调整）。

- [ ] **Step 5: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 10: 页面骨架、导航、登录页、改密页、我的

**Files:**

- Create: `apps/server/src/ui/shell.ts`、`apps/server/src/ui/shell.test.ts`
- Create: `apps/server/src/ui/islands/login.js`、`password.js`、`me.js`
- Create: `apps/server/src/ui/islands.test.ts`（语法闸门）
- Modify: `apps/server/src/ui/assets.ts`（把 `islands/*.js` 也纳入白名单）
- Modify: `apps/server/src/managers/store.ts`（`update` 的 patch 增加 `mustChangePassword?: boolean`）
- Modify: `apps/server/src/server.ts`（`GET /manage/login`、`/manage/password`、`/manage/me` 三个 HTML 路由 + `${MANAGE_API_PREFIX}/password`、`${MANAGE_API_PREFIX}/me/token`）

**Interfaces:**

- Produces:
  
  ```ts
  export type ShellPage = "overview" | "teams" | "managers" | "settings" | "me" | "password" | "login";
  export function renderShell(opts: { page: ShellPage; title: string; manager: Manager | null; data: unknown }): Response;
  export async function changeOwnPassword(managers: ManagerStore, username: string, current: string, next: string):
  Promise<{ ok: true } | { ok: false; reason: "bad-current" | "weak-password" | "same" }>;
  ```

- [ ] **Step 1: 写失败的测试 `shell.test.ts`**

```ts
test("a super admin sees all five nav items", async () => {
  const html = await renderShell({ page: "overview", title: "总览", manager: superAdmin(), data: {} }).text();
  for (const label of ["总览", "队伍管理", "管理员管理", "比赛连接与设置", "我的"]) expect(html).toContain(label);
  expect(html).toContain('data-page="overview"');
});
test("an org admin sees no 管理员管理 and no 比赛连接与设置", async () => {
  const html = await renderShell({ page: "teams", title: "队伍管理", manager: orgAdmin(), data: {} }).text();
  expect(html).not.toContain("管理员管理");
  expect(html).not.toContain("比赛连接与设置");
});
test("the shell links the vendored assets and embeds data as JSON", () => {
  /* 含 /wxt/manage/assets/element-plus/index.css、vue.global.prod.js、id="page-data" */
});
test("embedded JSON cannot break out of the script tag", () => {
  /* data 含 "</script><script>x" → 输出里该串被转义为 \u003c/script> */
});
```

- [ ] **Step 2: 写失败的语法闸门 `islands.test.ts`**

```ts
import { readFileSync } from "node:fs";
for (const name of ADMIN_ASSET_NAMES.filter((n) => n.startsWith("islands/"))) {
  test(`${name} parses as javascript`, () => {
    const file = assetPathOf(name);          // 由 assets.ts 导出
    expect(() => new Function(readFileSync(file, "utf8"))).not.toThrow();
  });
}
```

（岛屿是纯浏览器 `.js`，不进 TS 检查，用这条闸门兜住语法错误。）

- [ ] **Step 3: 运行确认失败**

- [ ] **Step 4: 实现 `shell.ts`**

输出固定结构：`<html lang="zh-CN">`、`<link href=/wxt/manage/assets/element-plus/index.css>`、左侧 `<aside>` 五项（`managers`/`settings` 仅 `role === "super"`）、`<main id="app">`、`<script id="page-data" type="application/json">{...}</script>`、`<script src=/wxt/manage/assets/vue/vue.global.prod.js>`、`<script src=/wxt/manage/assets/element-plus/index.full.min.js>`、`<script src=/wxt/manage/assets/element-plus/zh-cn.min.js>`、`<script src=/wxt/manage/assets/islands/{page}.js>`。JSON 用 `JSON.stringify(v).replaceAll("<", "\\u003c")`。导航用普通 `<a>`，不做 SPA 路由。

- [ ] **Step 5: 实现三个岛屿与改密 API**

**注册位置是硬约束**：`${MANAGE_API_PREFIX}/password` 与 `${MANAGE_API_PREFIX}/login` 必须注册在 Task 3 那个 `app.use(${MANAGE_API_PREFIX}/*, requirePasswordChangedApi())` **之前**（`server.ts` 里已有一行注释标出该位置）。放到之后，`admin/admin` 首次登录会拿到 403 而永远改不了密——和漏清 `mustChangePassword` 是同一个死锁，只是发生在中间件层。验收里那条"改密后同路径 200"的端到端测试正是用来兜住这个注册顺序的。

改密是 `mustChangePassword` 唯一能被清掉的地方，**这一步漏了它，`admin/admin` 首次登录后就永久卡在改密页**（`requirePasswordChangedApi` 对除登录/改密外的所有接口返回 403）。所以：

1. `ManagerStore.update` 的 patch 增加 `mustChangePassword?: boolean`（Task 2 的契约只到 `password`/`orgIds`/`enabled`，本步是唯一允许扩展它的地方）。
2. `changeOwnPassword` 成功路径固定为 `update(username, { password: next, mustChangePassword: false })` —— 一调用，不设条件分支。
3. `changeOwnPassword` 的四种返回必须各自有测试：`bad-current`（当前密码错）、`weak-password`（新密码 < 6）、`same`（新旧相同）、`ok: true` 且随后 `get(username).mustChangePassword === false`；再补一条端到端：同一个 store 上先建一个 `mustChangePassword: true` 的管理员，`/manage/api/v2/settings` 403，改密，再请求同路径 200。
4. 超管给下属管理员"设置密码"（Task 12 的 `PATCH .../managers/:username`）不改 `mustChangePassword` —— 那是重置别人的密码，不是本人完成强制改密。

`login.js`：读 page-data 的 `{ error?: string }`，`el-form` 两个输入 + 提交按钮 POST `/wxt/manage/api/v2/login`，成功 `location.href = "/wxt/manage"`，失败把返回的 `error` 显示出来。`password.js`：当前密码 + 新密码 + 确认，POST `/wxt/manage/api/v2/password`，成功跳 `/wxt/manage`。`me.js`：表单同 password，另有「重置我的识别 Token」按钮 POST `/wxt/manage/api/v2/me/token`，响应里的明文 token 一次性显示在 `el-alert` 里并提示「只显示这一次」。

- [ ] **Step 6: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 11: 总览页（下游地址、登录请求、气球、打印数）

**Files:**

- Create: `apps/server/src/ui/islands/overview.js`
- Modify: `apps/server/src/server.ts`（`GET /manage` 渲染 + `/manage/api/v2/overview`、`/manage/api/v2/login-requests/:id/decision`、`/manage/api/v2/balloon-tasks/:id/ack`）
- Create: `apps/server/src/admin/scope.ts`、`scope.test.ts`
- Modify: `apps/server/src/balloon/service.ts`（`BalloonTask` 增加 `teamId: string | null`）

**Interfaces:**

- Produces:
  
  ```ts
  export function visibleOrgIds(manager: Manager): string[] | null;   // super → null（全部）
  export function inScope(manager: Manager, orgId: string | null): boolean;
  export function downstreamConfig(manager: Manager, cfg: Config, origin: string): { server: string; yaml: string };
  ```
  
  `downstreamConfig` 返回 `server: "{origin}/wxt/{username}/"`（**不含** token），`yaml` 是一段可直接粘贴的 xcpc-tools 配置文本，token 位置留占位符。

- [ ] **Step 1: 写失败的测试 `scope.test.ts`**

```ts
test("a super admin has no org restriction", () => { expect(visibleOrgIds(superAdmin())).toBeNull(); });
test("an org admin only sees its own orgs, and null-org rows never", () => {
  const m = orgAdmin(["o1"]);
  expect(inScope(m, "o1")).toBe(true);
  expect(inScope(m, "o2")).toBe(false);
  expect(inScope(m, null)).toBe(false);
  expect(inScope(superAdmin(), null)).toBe(true);
});
```

- [ ] **Step 2: 写失败的 API 测试**

```ts
test("overview counts are scoped to the caller's orgs", async () => { /* 两支队伍分属 o1/o2，o1 管理员看到 1 而不是 2 */ });
test("an org admin cannot decide another org's login request", async () => { /* 403 */ });
test("balloon counts are scoped by the new teamId, and legacy rows without one are super-only", async () => {
  /* 一条 teamId=t1(org o1)、一条 teamId=t2(org o2)、一条老数据无 teamId
     → org 管理员 o1 只看 1；超管看 3 */
});
test("the overview JSON never contains a DOMjudge password", async () => { /* JSON.stringify(body) 不含 cfg.domjudge.adminPassword */ });
```

- [ ] **Step 3: 实现 `scope.ts` 与 overview API**

计数来源：登录请求 `LoginRequestStore.listAll()`、气球 `balloonTasks`、打印 `PrintLog.list()`，三者都按 `orgId` 过滤 `inScope`。

**气球必须先补一个 `teamId`**：`BalloonTask`（`balloon/service.ts:13`）只存 `teamName`/`location`，没有队伍 id，无法按组织过滤。所以本步先在 `BalloonTask` 上加 `teamId: string | null`，`pollOnce` 里用已有的 `teamById` 直接写入（`balloon/service.ts:442` 那里手上就有 `b.teamid`：更新分支补进 `base`、新建分支补进 `task`，并把 `task.teamId !== prev.teamId` 加进 `touched` 判断），`refresh()` 的 relabel 分支也一并补。旧行 `teamId` 缺失时按 `null` 处理 → 只有超管可见，这是保守方向（宁可少算，不可错算到别的组织）。

总览的 `balloons` 数字原来只算一跳（`teamName → teamId → orgId`），现在必须是两跳：先用 `tasks.map(t => t.teamId)` 查 `TeamDirectory.get`，再按 `orgOf` 过滤。`PrintRow` 与 `LoginRequest` 都已经带 `orgId`，无需再跳。

**光过滤总览是不够的：同一批数据的其它出口也必须一起过滤。** 映射表里 `login-requests*` 写着「加组织过滤」，但 Task 11 的 Files 只列了决策路由，这一条必须补上，否则组织隔离只是皮——组织管理员换一个路径就能读到全部数据：

- `GET ${MANAGE_API_PREFIX}/login-requests`、`GET ${MANAGE_API_PREFIX}/login-history`、`GET ${MANAGE_API_PREFIX}/balloon-tasks` 三条列表接口一律按 `inScope` 过滤（`login-history` 与气球经 `teamId` 查 `TeamDirectory` 得 `orgId`；历史行查不到队伍时按 `null` 处理，只有超管可见）。每条都要有「组织管理员只看到本组织行」的测试。
- `GET ${MANAGE_API_PREFIX}/events`（SSE）：`bus.publish("admin", "login-request", request)` 是**全频道广播**，一个组织管理员的流会收到别的组织的登录请求载荷（队名、组织、账号名）。订阅回调里必须按 `inScope(manager, e.data.orgId)` 逐条过滤，并为携带 `orgId` 的事件留出这条通用规则（后续气球/打印事件同理）。测试：两个管理员（超管 + 组织管理员）各订阅，发布一条另一组织的请求，组织管理员收不到。

**末尾斜杠不能 404**：`GET /manage` 与 `GET /manage/` 都必须命中同一个页面（用户手输 URL、反向代理补斜杠都很常见），`/manage/login`、`/manage/password`、`/manage/me` 同理。一条测试固定 `/manage/` 返回页面而不是 404。

气球已送/未送按 `status` 分组。响应形状：

```ts
{ downstream: { server: string; yaml: string }, loginRequests: LoginRequest[],
  balloons: { delivered: number; pending: number }, prints: { total: number; recent: PrintRow[] },
  teams: { total: number; withoutOrg: number } }
```

- [ ] **Step 4: 下游地址的 token 处理**

明文 token 只在创建/重置那一刻存在，之后只剩 sha256，任何页面都无法复现。所以总览只给**模板**：`{:origin}/wxt/{:username}/<识别Token>/`，附一行说明「识别 Token 只在创建或重置时显示一次，请用你保存的那个值填进去」。创建/重置成功的响应里返回 `url`（含真实 token，例：`http://host/wxt/mod/AbC123.../`）与 `token`，由 `managers.js` 在 Dialog 里显示一次并提示「关闭后无法再次查看」。总览不再尝试显示已重置的值——这样「只显示这一次」是字面意义上成立的，也避免了重启即失效的内存缓存。

- [ ] **Step 5: 岛屿 `overview.js`**

`el-table` 两张（登录请求、最近打印），统计用四个 `el-card`，下游地址用 `<pre>` + 「复制」按钮（`navigator.clipboard`）。登录请求行有「同意」「拒绝」两个按钮 → POST 决策接口 → `location.reload()`。SSE：`new EventSource("/wxt/manage/api/v2/events")`，收到 `login-request` 时 500ms 防抖后 reload。

- [ ] **Step 6: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 12: 队伍管理页 + 详情 Dialog（多账号、多比赛、密码二次验证）

**Files:**

- Create: `apps/server/src/ui/islands/teams.js`
- Create: `apps/server/src/admin/teamActions.ts`、`teamActions.test.ts`
- Modify: `apps/server/src/server.ts`（`GET /manage/teams` + `/manage/api/v2/teams`、`/manage/api/v2/teams/:id/code`、`/manage/api/v2/teams/:id/password`、`GET /manage/api/v2/teams/bulk`（只算计划）、`POST /manage/api/v2/teams/bulk`（执行）、`/manage/api/v2/teams/:id/reveal`、`/manage/api/v2/teams/export`）

**两条来自 Task 4 审查的约束，必须在本步落实**：

1. **`/manage/api/v2/teams` 及所有批量/导出接口一律走 `TeamDirectory` + `inScope`，不再读旧 `teamsStore`**。Task 4 让旧 `teams.json` 装下了**全站**队伍（`getAllTeams()` 的结果），所以在摘掉它之前，`team-codes/provision {all:true}`、`generate {all:true}`、`export`、`unassigned` 这些"全量"操作会命中整个 DOMjudge 实例的每一支队伍，而不只是当前 Connected contest——对 `provision` 来说那是给全站队伍批量重置上游密码。本步必须把"全量"重新定义为"本管理员可见范围内、且属于某场比赛的队伍"，并有测试：两个组织各一支队伍，组织管理员执行 `all:true` 只影响本组织那一支。
2. **目录查询要有缓存**：`OrgDirectory.nameOf` / `GroupDirectory.nameOf` / `TeamDirectory.get` / `TeamCodeStore.get` 现在每次调用都重读并 `JSON.parse` 整个文件。队伍页是每行渲染，500 支队伍 × 每行 2–3 次查询 = 上千次文件读。本步在四个类里加"`replace`/写操作时缓存、读取走缓存"的实现（保持公开签名不变），并在 `sync.test.ts` 或目录自己的测试里加一条：`replace` 之后外部改动文件不影响已加载的结果，直到下一次 `replace`。`AccountDirectory.all()` / `TeamCodeStore.all()` 返回的是内部对象本身，调用方只能读不能改（需要改时写明是拷贝）。

**Interfaces:**

- Produces:
  
  ```ts
  export async function resetTeamPassword(deps: { accounts: AccountDirectory; client: DjClient }, teamId: string, username: string):
  Promise<{ ok: true } | { ok: false; reason: "no-such-account" | "not-team-role" | "upstream-failed" }>;
  export type BulkResult = { ok: true; affected: number; skipped: number } | { ok: false; reason: "no-teams" };
  export async function runBulk(mode: BulkMode, deps: { teams: TeamDirectory; codes: TeamCodeStore; accounts: AccountDirectory; client: DjClient }): Promise<BulkResult>;
  ```

- [ ] **Step 1: 写失败的测试**

```ts
test("resetTeamPassword refuses an account whose roles are not exactly ['team']", async () => { /* → { ok:false, reason:"not-team-role" }，且 client.putUserPassword 未被调用 */ });
test("resetTeamPassword stores the new password encrypted for reveal", async () => { /* passwordOf 返回新值 */ });
test("incremental bulk only touches planned teams and reports the count", async () => { });
test("full bulk leaves affected + skipped === plan size, with an upstream PUT failure counted as skipped", async () => {
  /* t1 正常 → affected 1；t1 的 PUT 报错时 → skipped 1；无 team 角色账号的队伍不进计划（见 Step 2） */
});
test("a team row carries code, accounts and contest list", async () => { /* GET /manage/api/v2/teams 的 row 形状 */ });
test("an org admin gets only its org's teams, and teams without org are super-only", async () => { });
test("reveal rejects a wrong admin password and returns 403", async () => { /* POST /reveal {password:"wrong"} */ });
test("reveal returns the plaintext only on success and never writes it to the log", async () => { });
test("export CSV requires no reveal but omits passwords", async () => { /* 列：队伍名、组织、组别、座位、识别码、账号 */ });
test("bulk preview and bulk run apply the same org scope", async () => { /* org 管理员预览 1 支 → 执行 affected 1，不是 3 */ });
test("a full-scope bulk run over an empty directory answers no-teams instead of writing", async () => { });
```

- [ ] **Step 2: 实现 `teamActions.ts`**

`resetTeamPassword` 复用现有 `DjClient.findTeamUser` 的角色守卫（只允许 `roles` 非空且全为 `"team"`），成功后 `accounts.setPassword(teamId, username, plain)`。

`runBulk(mode, deps)` 里 `client` **不是可选的**——批量重置密码必须真的调 DOMjudge，没有 `client` 就无从重置。`skipped` 的含义收窄成"计划内但密码重置失败"（上游 `putUserPassword` 报错），这样 `affected + skipped === plan.teamIds.length` 恒成立、可以断言。

**增量的密码部分与 `full` 的不含账号队伍，两处语义以 Task 5 的实现为准**（Task 5 已有测试钉住，不要在本步反向改）：

- 增量**包含**密码：`planBulk("incremental")` 会把"缺码"或"缺 team 角色密码"任一成立的队伍收进计划，`codes`/`passwords` 各自计数。`skipped` 在增量下同样可以为非零（上游 PUT 失败），不是"恒为 0"。
- `full` **只收有 team 角色账号的队伍**，没有账号的队伍根本不进计划。它们连 `verify` 都过不了（登录必须选中一个 team 角色账号），重置识别码对它们没有意义。所以 `full` 下 `codes === passwords === teamIds.length`。不要按"把无账号队伍算作 skipped"去写测试——那与 `planBulk` 的契约冲突。

- [ ] **Step 3: 实现团队 API 的 scope 过滤**

所有 `/manage/api/v2/teams*` 走 `inScope(c.get("manager"), team.orgId)`；`reveal` 额外要求请求体里的密码与 `compare(current, manager.passwordHash)` 相符。

- [ ] **Step 4: 实现 `teams.js`**

主表列：名称、组织、组别（组名用 `el-tag`）、座位、比赛、识别码、账号数。行内三个按钮：「重置识别码」「重置密码」（多账号时先弹一个 `el-select` 选账号，只列 team 角色）、「详情」。顶部两个批量按钮，点击后先 `GET /manage/api/v2/teams/bulk?mode=incremental|full` 拿计划预览，**返回的是计数而不是 id 列表**（`{ teams, codes, passwords }`，三个整数）：界面只需要"要改几支、几个码、几个密码"，把 id 列表发给浏览器只会引入"预览的 id"和"执行时重新算的 id"两份真相。服务端按当前管理员的组织范围裁剪后计数，`POST /manage/api/v2/teams/bulk` 执行时用**同一条** scope 过滤重算，否则管理员会看到「要改 3 支」却只改到自己组织的 1 支。详情 Dialog 逐行渲染账号（用户名、密码按钮、角色标签）与比赛。密码按钮打开一个内嵌小表单输入当前管理员密码 → POST `/reveal` → 成功后把明文替换掉按钮；Dialog 关闭时清空。

- [ ] **Step 5: 摘掉旧 store 与旧同步（本计划唯一删除旧模型的落点）**

到这一步，`verify.ts`、`proxy.ts`、`/print`、队伍接口都已改吃 `directory/`，才可以删除 `apps/server/src/store/teams.ts`、`apps/server/src/teams/sync.ts` 及其测试，并去掉 Task 4 Step 6 加的那次双写（`teamsStore.save(dirRawTeams(...))` 与 `team-passwords.json` 一起消失）。同时把 `directory-teams.json` 定名回 `teams.json`（旧文件直接删、重新同步一次）。

**换文件名时不要相信旧文件**：`teams.json` 在此之前装的是 `DjTeam[]`（`id`/`name`/`organization_id`/`group_ids`），改名后同一路径会被 `TeamDirectory` 按 `TeamRecord[]` 读出来——字段名不同，不会报错，只会得到一批 `orgId` 缺失、`contestIds` 不存在的半成品行，而它们仍然有 `id` 和 `name`，看起来是有效数据。`TeamDirectory` 构造时须丢弃"不像 TeamRecord"的内容（例如缺 `contestIds` 数组或 `groupIds` 数组的行），当作空目录，等下一次同步重建。一条测试钉住：旧形状的 `teams.json` 被加载后 `load()` 是空的，不是一个字段错位的数组。

**比赛列要显示比赛名，不是 id**：`syncDirectory` 本来就 `getContests()` 拉了整张比赛表（Task 4），只是把名字丢掉了，队伍行里只剩 `contestIds`。队伍页 500 行里每行显示「比赛：2」这种数字，管理员要靠记忆翻译。本步加 `apps/server/src/directory/contests.ts`（`ContestDirectory`：`ContestRecord = { id, name }`，与其它目录一样"写时刷新、读走缓存"，公开签名 `load`/`get`/`replace`），由 `syncDirectory` 在拉完 contests 后 `replace`。队伍行把 `contestIds: string[]` 换成 `contests: Array<{ id: string; name: string }>`（名字取自 `ContestDirectory`，缺失时回落成 `id`），岛屿的表格与详情都按名字渲染。`contests.json` **不进 purge 的八项**——它是比赛元数据，和 organizations 一样在清空后必须还在；Task 15 的部署文档要把它列进数据文件清单。`getContests()` 失败时**保留下次同步前的旧目录**（不 `replace([])`），与 Task 4 给 `accounts` 定的"`getUsers` 失败即跳过 `replace`"同一条规则：一次上游抖动不该把界面上所有比赛名变成光秃秃的 id。

删完后 `bunx tsc` 必须零错——若还有引用，说明前面某个消费者漏迁，回到对应任务补，不要保留旧 store 当兼容层。

**旧接口一并删除，不要只删 store 留路由**：`GET ${MANAGE_API_PREFIX}/team-codes`、`POST .../team-codes/generate`、`GET .../team-codes/export`、`POST .../team-codes/provision`、`POST .../teams/sync` 这五条是旧模型的入口，全部读 `teamsStore`；新队伍页的 `teams`、`teams/bulk`、`teams/export`、`teams/:id/code|password` 已覆盖它们的每一件事。留着它们等于在隔离墙上留一扇没有 `inScope` 的后门（`export` 还会吐出解密后的上游密码）。`/teams/sync` 的接替者是 Task 14 的 `/settings/sync`，中间几轮没有同步入口是可接受的——旧管理台已删，没有调用方。对应测试（`adminApi.test.ts` 的 team-codes 部分、`server.test.ts` 与 `directory/sync.test.ts` 里的 `/teams/sync`）随之删除或改写，不许改成跳过。

- [ ] **Step 6: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 13: 管理员管理页（超管）

**Files:**

- Create: `apps/server/src/ui/islands/managers.js`
- Modify: `apps/server/src/server.ts`（`GET /manage/managers` + `/manage/api/v2/managers*`，全部 `requireSuper`）

**Interfaces:**

- Produces：`GET /manage/api/v2/managers` → `{ managers: Array<{ username; role; orgIds; orgNames: string[]; enabled; mustChangePassword; createdAt; hasToken: boolean }>, orgs: Array<{ id: string; name: string }> }`；`POST /manage/api/v2/managers`；`PATCH /manage/api/v2/managers/:username`；`DELETE /manage/api/v2/managers/:username`；`POST /manage/api/v2/managers/:username/token` → `{ token: string }`。

- [ ] **Step 1: 写失败的测试**

```ts
test("an org admin gets 403 on every managers API", async () => { });
test("creating a manager returns the username but never the password hash", async () => { });
test("the same username cannot be created twice", async () => { /* 409 */ });
test("resetting a manager's token returns plaintext once and breaks the old URL", async () => {
  /* 旧 token 的网关请求 401，新 token 200 */
});
test("the last super admin cannot be deleted", async () => { /* DELETE admin → 403 */ });
test("the manager list never contains tokenSha256", async () => { });
```

- [ ] **Step 2: 实现 API**

`POST` 体 `{ username, password, role, orgIds }`，返回 `{ manager, token }`（`token` 是明文识别 Token，只此一次；无 `passwordHash`、无 `tokenSha256`）。`PATCH` 只接受 `{ password?, orgIds?, enabled? }`——账号名不可改，出现 `username` 字段即 400。禁用或删除当前登录自己时 400（防止超管把自己锁在外面）。

- [ ] **Step 3: 实现 `managers.js`**

列表 + 「新建管理员」Dialog（账号名、初始密码、角色、组织多选；创建成功后 `ElMessageBox` 显示一次识别 Token 全文与完整下游 URL）。行内「详情」Dialog：启用开关、组织多选、改密码、重置识别 Token（确认后一次性显示）、删除（`el-popconfirm`）。「查看账号」区域展示账号名（只读，注明不可修改）、角色、创建时间、Token 状态（已配置/未配置）。

**本步的七条落地决定**（前六条是接口形状，第七条是这条页面上最容易重复上游览页踩过的坑）：

1. **页面路由也要 `requireSuper`，但不要给组织管理员一个 403 死胡同**：非超管访问 `/manage/managers` 一律 302 到 `/manage`；匿名 302 到 `/manage/login`；待改密 302 到 `/manage/password`。测试断言 302，不是 403 页面。
2. **`POST` 返回 `{ manager, token }`**——明文 token 只此一次，因为岛屿要展示完整下游 URL。**下游 URL 由浏览器拼**（`location.origin + CONTEXT_PATH + "/wxt/" + username + "/" + token + "/"`）：服务端不知道自己反代之后的对外 origin，猜一个只会拼出打不通的地址。
3. **`role: "super"` 时 `orgIds` 强制为 `[]`**（超管本来就全场可见，存着组织 id 等于宣告一个不存在的过滤器）。`PATCH { orgIds }` 打到超管上 → 400。
4. **`PATCH` 只接受 `{ password?, orgIds?, enabled? }`**；带 `username`（哪怕值相同）→ 400，账号名不可改是设计前提。密码短于 `MIN_PASSWORD_LENGTH` → 400 `weak-password`（不能让存储层的"静默保留旧密码"变成调用方看到的行为）。`role` 不可 patch（创建时定）。停用自己 → 400。
5. **`DELETE`**：未知用户名 404；最后一个超管 403（存储层对两种情况都返回 `false`，所以先 `get` 一次把二者分开）；删自己 → 400。删掉一个管理员后，他原来的识别 Token 自然失效——用一条测试打真网关证明。
6. **`orgNames` 解析不到时回落成 id**，不许渲染成空（组织镜像没同步过时，界面要显示"o7"这样的 id，而不是一列空白让人以为是数据丢了）。
7. **明文 token 的生命周期与队伍页的"查看密码"是同一类 bug**：只在 create/reset 的响应和那次弹窗里出现，弹窗关闭时必须从组件状态里清掉；写入 `#page-data`、写进 URL、写进日志都不允许。响应迟到（弹窗已关、或已换到另一个管理员）必须丢弃——照搬队伍页那个 `detailEpoch` 的做法，不要重新发明。

- [ ] **Step 4: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 14: 比赛连接与设置页（超管）

**Files:**

- Create: `apps/server/src/ui/islands/settings.js`
- Modify: `apps/server/src/server.ts`（`GET /manage/settings` + 现有 `/manage/api/v2/settings` PUT 收紧为超管 + `/manage/api/v2/settings/sync`、`/manage/api/v2/data/purge`）

**本步的三条路由全部必须 `requireSuper` —— 包括 `data/purge`**：`POST ${MANAGE_API_PREFIX}/data/purge` 会清空 teams/accounts/team-codes/login-history/login-requests/balloons/prints/gateway-audit 全部八个 store，是本项目唯一能让一个组织管理员"一键抹掉全站数据"的入口。计划早先只写了 `settings` 收紧，漏了 purge；这条补上，并且测试要显式覆盖：`role: "org"` 的管理员 POST `/manage/api/v2/data/purge` 得 403 且目标 store 一条都没少（不能只断言状态码）。`settings/sync` 与 `gateway-audit` 同理。
- Modify: `apps/server/src/admin/settings.ts`（新增 `print.forwardUrl`、`balloon.contestId` 保持 write-once）

**Interfaces:**

- Produces：`settingsPatchSchema` 增加 `print.forwardUrl`；`safeSettingsView` 增加 `print.forwardUrl`、`print.tokenMasked`。

- [ ] **Step 1: 写失败的测试**

```ts
test("an org admin cannot read or write settings", async () => { /* GET/PUT 均 403 */ });
test("contestId stays write-once after being set", async () => { /* 第二次不同值 → 403 */ });
test("forwardUrl is saved and echoed back, but the print token is only masked", async () => { });
test("sync reports organizations, teams, accounts and teamsWithoutOrg", async () => { });
```

- [ ] **Step 2: 实现**

PUT 里删掉 `admin.password` 分支与 `newPassword` 校验（密码改由管理员管理页处理）；`assertContestIdMutable` 保留；`contestId` 首次落值时后台同步改调 `syncDirectory(client, dirs, contestId)`。

purge 的 `targets` 到此为止应**恰好**是这八项（顺序即响应里 `counts` 的顺序）：`teams`、`accounts`、`team-codes`、`login-history`、`login-requests`、`balloons`、`prints`、`gateway-audit`。不包含 managers、organizations、settings、secret.key——这四者在清空后必须继续可用，并由一条测试固定住（清空后 `/wxt/{admin}/{token}/api/v4/contests` 仍 200）。

- [ ] **Step 3: 实现 `settings.js`**

四张 `el-card`：比赛连接（contestId、轮询间隔、立即同步按钮）、DOMjudge 连接（baseUrl、adminUser、adminPassword——留空表示不改）、登录时段（两个 `el-date-picker` type=datetime）、打印（token、转发地址）。底部「清空比赛数据」危险区：`ElMessageBox.confirm` 输入确认词「清空」后才 POST `/manage/api/v2/data/purge`，成功后显示 `counts` 明细。另加一张只读的「网关调用」卡：最近 50 条 `GatewayCall`（管理员、方法、路径、状态、时间、IP），数据来自 `GET /manage/api/v2/gateway-audit`（本步一并实现，仍为 `requireSuper`）。

**本步的落地决定：**

1. **`print.forwardUrl` 不是机密，所以"清空"必须能表达**：`token` 是 write-only（空串 = 不改），`forwardUrl` 不是——配置里它默认 `""` 且注释写明 "empty = count only"，运维真的会想把它关掉。语义钉死：**字段缺席 = 不改；出现且为 `""` = 清空（只计数不转发）；出现且非空 = 设为该值**。schema 用 `forwardUrl: z.string().optional()`，`applySettingsPatch` 按 `!== undefined` 合并（不能照抄 token 那句 truthy 判断，否则空串永远清不掉）。`safeSettingsView` 回显 `print.forwardUrl`（明文，不是机密）与 `print.tokenMasked`。一条测试钉住：设地址 → 回显 → 提交 `""` → 回显为空。
2. **`GET/PUT /settings`、`POST /settings/sync`、`POST /data/purge`、`GET /gateway-audit` 全部 `requireSuper`**。组织管理员的 403 测试要断言 store **一条都没少**（打之前记下每个 store 的条数/字节，打之后比对），不能只断言状态码——purge 是本项目唯一能"一键抹掉全站数据"的入口。
3. **`settings/sync` 与"首次落 contestId 的后台同步"共用同一个在飞锁**：已有同步在跑时 `settings/sync` 回 **409** + `reason: "sync-in-flight"`（中文消息），不排第二个队、不静默返回上一次的报告——两份相同的 `SyncReport` 会让管理员以为刚才那次成功了。首次落值的后台同步保持现在的行为（warn 日志），只是内部从 `syncTeamsAndRefresh` 改为 `syncDirectory(client, dirs, contestId)`，让队伍/组织/组别/账号/比赛名一次同步齐。
4. **`settings` 页面路由的组织管理员同样 302 到 `/manage`**（匿名 → login，待改密 → password），与 Task 13 的页面一个处理。导航项本来就 `superOnly`，但直接敲 URL 的人不该看见 403 死胡同。
5. **清空之后 `contestId` 解锁**：这是 `assertContestIdMutable` 空串放行的既有语义，purge 把 `balloon.contestId` 重置为 `""`。一条测试走完整链路：设 A 比赛 → `PATCH B` 得 403 → purge → 设 B 成功。
6. **"清空后仍可用"那条测试不要打上游**：计划原文说清空后 `/wxt/{admin}/{token}/api/v4/contests` 仍 200，但那是 DOMjudge 的响应，测试里没有真上游。改成两层断言：① 八个 store 清空，而 `managers.json`/`organizations.json`/`contests.json`/`settings.json` 内容**不变**；② 用测试里已有的 DJ 客户端桩请求比赛列表拿到 200 且桩被调用，证明网关链路本身没被 purge 打断。
7. **purge 与在飞的目录同步必须互斥（复核发现，阻塞项）**：`POST /data/purge` 原本完全不看 `teamSyncInFlight`，于是一次 `/settings/sync` 可以在清空**之后**把 `teams.json`/`directory-accounts.json` 重新写回来——界面刚说"已清空"，比赛数据又回来了，决定 6 的两层断言（清空 + 快照不变）在这种时序下都被绕过。**修法：`/data/purge` 在 `teamSyncInFlight` 置位时回 409 `reason: "sync-in-flight"`，与 `settings/sync` 同一句话、同一个锁，不排队、不清一半**；测试用一个阻塞的假客户端：发起 sync → 挂住 → purge → 409 且八个 store 一条没少 → 放开 sync → 再 purge 得 200。界面上两个按钮也要互相禁用（`syncing` 时禁用清空按钮，`purge.running` 时禁用「立即同步」），不能只靠服务端拦。
8. **内层 schema 也要 `.strict()`**：现在只有外层 `.strict()`，内层是默认 strip，于是 `{print: {forwardUr: "…"}}` 这种拼错字段的请求回 **200「已保存」而一个字节都没写**——恰恰是 `forwardUrl` 的"清空"最怕这种静默丢弃。四个 section（`domjudge`/`balloon`/`print`/`teamLogin`）各加 `.strict()`，拼错字段一律 400。
9. **后台同步被跳过时要让运维看见，不要只写日志**：`PUT /settings` 里那次"首次落 contestId"的后台同步若因在飞锁被跳过，响应带一个标记（如 `backgroundSync: "skipped"`），页面提示"设置已保存，但数据表未刷新，请点「立即同步」"——「已保存，立即生效」不能覆盖一张实际没刷新的表。顺带一条提示：`contestId` 为空时同步只刷队伍/组织/比赛/账号，**组别名称为空**，页面上写明"未设置比赛 ID 时组别名称不同步"，不要让它看起来像一次完整同步。

- [ ] **Step 4: 全量验证（提交须等全部任务完成后统一确认）**

---

### Task 15: 更新部署与项目文档

**Files:**

- Modify: `script/deploy/deploy.md`
- Modify: `README.md`
- Modify: `AGENTS.md`
- Modify: `apps/server/src/index.ts`（bootstrap banner 增加网关行）
- Create: `docs/operators/org-gateway.md`

**Interfaces:** 无新代码接口；产出可执行的操作说明。

- [x] **Step 1: 写 `docs/operators/org-gateway.md`**

内容固定五节：① 首次启动与 `admin`/`admin` 强制改密；② 给下游一条 URL 的完整示例（xcpc-tools `config.server.yaml` 的 `server`/`token`/`contestId` 三行 + 尾斜杠的坑）；③ DOMjudge 的 `print_command` 指向 `script/print.sh`，并说明它只计数；④ 管理员与组织的分工（超管建管理员并选组织，管理员只看自己组织）；⑤ 重置 token 后下游必须同步更新。

- [x] **Step 2: 改 `deploy.md`**

删掉「构建管理端前端 / 复制 static」段落，改为单文件交付说明；补 `data/` 下的实际文件清单，**按代码里的真实文件名写，不要按记忆里的名字写**：`settings.json`、`secret.key`、`managers.json`、`teams.json`、`directory-accounts.json`、`organizations.json`、`contest-groups.json`、`contests.json`、`team-codes.json`、`login-history.json`、`login-requests.json`、`balloon-tasks.json`、`print-log.json`、`gateway-audit.json`、`logs/`；并写明「备份 `data/` 与 `secret.key` 即可完整迁移」。其中两处是本次计划里改名/新增的：队伍文件从 `directory-teams.json` 定名为 `teams.json`，账号文件仍叫 `directory-accounts.json`（名字是历史遗留，**不要**在文档里改写成 `accounts.json`——文档跟代码，不是反过来），`contests.json` 是本轮新增的比赛名缓存。**`deploy.md` 里残留的「清空打印任务」「清理 `pdf/`」两处（约第 139 行）必须一并删掉**——Task 8 已把 PDF 链路整体删除，留着会让运维去找一个不存在的目录。

- [x] **Step 3: 改 `README.md` 与 `AGENTS.md`**

`AGENTS.md` 的「Where things live」补 `managers/`、`directory/`、`gateway/`、`ui/` 四个目录的一句话职责；`README.md` 的功能列表去掉打印 PDF，加入网关与多管理员。

- [x] **Step 4: banner 增加网关示例行**

`banner` 里加一行：`网关    http://localhost:{port}/wxt/{管理员账号}/{识别Token}/`（真实值不可得，写占位并注明在管理台创建管理员时获得）。

- [x] **Step 5: 全量验证（提交须等全部任务完成后统一确认）**

---

## 最终整支审查的裁决（对 Task 8/12/15 与清理轮生效）

整支审查（快照 717d484，191 文件）结论 NEEDS_FIX，六条。下面每条都是裁定而非建议；1、2、4、5、6 必须改，3 按裁定收窄。

1. **识别码最短 6 位（Task 12 补，阻塞）**：`POST /manage/api/v2/teams/:id/code` 在任何队伍占用该值时回 409「该识别码已被其他队伍使用」，而手填识别码没有下限——组织管理员可以把自己队伍的码连续设成 2 位字符串（1296 次请求）探测出**别的组织**的识别码，再用 `/wxt/public/verify?code=` 直接登进那支队（复核用真实 cookie 复现，拿到 `sub: t2` 的队伍 token）。修法：`normalizeManualCode` 增加 `MANUAL_CODE_MIN_LENGTH = 6`，不足回 400「识别码至少 6 个字符」；`teams.js` 的输入框补下限提示；一条测试钉住 3 位手填码是 400、6 位正常保存。已存在的短码不迁移（开发阶段），由「全部重置」或清空重来。
2. **审计里的路径必须去掉识别 Token（Task 8 补，阻塞）**：`handleGateway` 用 `gatewayUpstreamPath(rest) + search` 记路径，下游只要把 Token 放进查询串（`?token=…`）就会以明文落进 `gateway-audit.json`，与 `audit.ts` 首行「token never lands in the JSON file」直接矛盾（已复现）。修法：`tokenCandidates` 只算一次，鉴权与审计脱敏共用；记录前把每个候选值（原文与 `encodeURIComponent` 两种形态）替换为 `<识别Token>`。一条测试：`?token=<真 Token>` 调用后文件里不含该值，其余查询参数保留。**复核追加：同一条消息还会经 `上游请求失败`/`调用方已断开` 两行日志落进 `data/logs/latest.log`（那里打印的是上游 URL），所以这两行也必须用同一个脱敏后的 URL；测试要覆盖上游失败路径的日志，而不只是审计文件。**
3. **审计按 500 条截断，写失败要响（Task 8 补）**：现在每次调用整文件重写 5000 条（实测 ~1.6 ms / ~730 KB；Windows 上还真的抛过 `EPERM rename`，而 `record()` 把失败静默吞掉）。裁定**不做**内存缓冲（会引入「清空后缓冲又刷回来」的第二类问题，与 Task 14 第 7 条同类）：`DEFAULT_CAP` 由 5000 降到 500；`record()` 写入失败改为记一条 warn（只写文件名与错误，不写行内容）。真正的 append-only 日志留作后续，不在本轮做。`deploy.md` 注明「最近 500 条」。
4. **文档里的脱敏描述必须与代码一致（Task 15 补，阻塞）**：`registerSecret` 只登记了 `domjudge.adminPassword`，所以首启那行 `账号 admin / admin（首次登录需修改密码）` 是**原样写进** `data/logs/latest.log` 的；文档里「日志文件里是脱敏的」是错的。两件事一起做：① 代码侧补登记——`registerSecret(cfg.print.token)` 在启动时登记、并在 `configStore.onChange` 里随新值登记；管理员密码在创建与改密时（路由拿到明文那一处）登记。② 文档改成实话：会被写成 `********` 的是 DOMjudge 管理员密码、打印令牌与管理员新设密码；**首启那一行含初始 admin/admin 的提示会原样进日志**（默认值，改密后重启不再出现）。不要登记 5 字符的 `admin`——`registerSecret` 的 6 字符下限正是为了避免把 `admin` 这个词在日志里到处打码。
5. **deploy.md 的清空清单漏了 `contest-groups.json`（Task 15 补）**：清空目标是八个 store，`organizations.json`、`contests.json`、`contest-groups.json` 都保留（组别名在下一次同步时被新比赛覆盖）。「保留」与「其余八个」两处都补上 `contest-groups.json`，并注明 `logs/` 不在清空范围。
6. **运维手册的 YAML 示例自相矛盾（Task 15 补）**：`token:` 占位符还写着「管理台里给这个管理员设置的密码」，而正文第 2 条说的是填识别 Token、并警告不要填密码——照抄示例就是把管理台密码写进明文配置文件。占位符改成 `<识别Token>`；§4 补一句手填识别码至少 6 位（对应第 1 条）。

清理轮（同一批改，低成本、不改行为边界）：`settings.js` 同步失败按 `err.status === 409` 分档（409 用 warning，其余用 error，`announce` 类型白名单放开到 `warning|error`）；`/manage/password` 对非强制改密的管理员 302 到 `/manage/me`（自助改密在「我的」页已有表单）；`overview.js` 删掉死状态 `loading`；`managers.js` 创建成功而对话框已关闭时补一句「账号已创建，但识别 Token 未显示，请在详情中重置以查看」；网关 `DROP_REQUEST` 加 `x-forwarded-for`/`x-real-ip`（下游不能借网关把上游写入记到伪造 IP 上）；`deploy.md` 的「队伍码（兑换后指向队伍与账号）」改为「只兑换到队伍，账号在登录时选」。

裁定「留下」：五处重复（三人角色判据、display-name、Basic auth、IP 辅助）不在收尾轮重构；`AdminVars` 未用与岛屿硬编码 `/wxt` 留着（挂载点是常量）；`firstTeamRole` 不看 `enabled` 是管理流的有意设计；气球 `teamId` 可选、`refresh()` 名字最多旧 30 秒、`eventInScope` fail-closed 均为已记录的失败关闭行为；`?token=` 在 `/events` 上也认（Cookie 才是 UI 路径，TTL 相同）。需要单独一轮：登录历史记录「实际使用的账号」（现在没有该字段，要改 store 结构）；审计改 append-only 日志。

---

## 收尾检查

全部任务完成后：

- `bun test apps/server` 全绿；`bunx tsc -p apps/server/tsconfig.json --noEmit` 干净。
- `cd apps/server && bun build --compile src/index.ts --outfile dist/web-xcpc-tool`，在空目录里运行，确认 `/wxt/manage/login` 能加载 Element Plus 样式（`curl` 检查 CSS 与 JS 均 200），且断网可用。
- 手工走一遍：`admin`/`admin` 登录 → 强制改密 → 设置比赛 ID 与 DOMjudge 连接 → 同步 → 建一个组织管理员并记下下游 URL → 用 `curl` 打网关两种路径形状 → 用队伍码登录（多账号队伍看到选择页）→ 打印脚本提交一次并确认总览计数 → 清空数据后确认管理员与下游 URL 仍可用。**没有真上游时的替代**：起一个本地假 DOMjudge（测试里已有的假客户端不够——这里要的是 HTTP，所以用 bun 起一个返回 teams/contests/users 的桩，`baseUrl` 指过去），把流程走完并截图；"同步"这一环因此验的是网关自己把数据落盘、界面把它显示出来，而不是 DOMjudge 的 API 兼容性。做不到的部分如实写进交付说明，不许把"没验"写成"验过了"。
- **真机验证 `auth_methods=xheaders`**（Task 7 只在 mock 上游上验过）：对一台配了 `xheaders` 的真实 DOMjudge 走一次队伍登录，确认上游认到的身份就是 token 里的 `account`，而不是客户端自己带的 `x-domjudge-login`；同时确认下游 xcpc-tools 经网关取榜单/提交都正常。**这一条在本机做不了**（需要一台真 DOMjudge），交付时作为"待你环境确认"的唯一一项列出，写清楚要跑什么、看什么，不许含糊带过。
- **`teamRoleAccounts` 必须排除 `enabled: false` 的账号**（Task 7 遗留，已裁定：**排除**）。理由：DOMjudge 的 `enabled` 是运维在比赛中途封禁一支队伍的开关，而本地存过密码的账号能绕过它——那等于网关把上游的裁决作废了，是这个项目里最不该出现的一类洞。改的是 `domjudge/verify.ts` 里那一处共享函数（`byTeam().filter(roles 全是 team)` 上再加 `&& account.enabled`），三处消费者（选择页/签 token、`proxy.ts` 注入前复查、`server.ts` 的 picked 账号解析）同时生效，然后补测试：禁用账号不出现在选择页、不被签进 token、即使 token 里带着它也不被注入。**顺带一条运维文档义务**：真相是镜像里的 `enabled` 只在下一次同步时刷新，所以"停用某队账号"之后必须立刻点一次「立即同步」，否则在下次同步之前网关仍会放行该队已存密码的账号——这句话写进 `docs/operators/org-gateway.md`，不要留给运维去猜。