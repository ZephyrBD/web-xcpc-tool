# 设计：组织分流网关 + 多管理员（2026-11-27 修订）

## 背景

TS/Bun 版本（`apps/server`）现在把管理员固定成 `data/settings.json` 里的单个账号，气球镜像是「全场」一份，登录审批也是全场，代码打印走 DOMjudge 回调后在管理端网页生成 PDF。校赛引入组织维度后需要：多个管理员各自只看自己的组织（一个管理员可绑多个组织）；把 DOMjudge API 以一条稳定 URL 交给下游（xcpc-tools 的 DOMjudge 模式、发球终端）；工具自身不再执行任何打印动作，只统计打印次数。

## 目标

1. 删除自动打印代码与自动打印气球：PDF 生成、气球页打印、任务页一并删除；打印只保留一个**只计数**的转发端点。
2. 管理端全部改为服务端渲染 + Vue 岛屿的 Element Plus 页面；删除 `apps/admin` SPA；不新增前端设计文档。
3. 新增 `/wxt/{管理员账号}/{识别Token}/...` 网关，**全量透传** DOMjudge。
4. 默认只有一个超级管理员 `admin`（初始密码 `admin`），首次登录强制改密。
5. 超管：管理员增删（账号名创建时设定、此后不可改；密码；所属组织；启用/停用；重置该管理员的识别 Token）、全场登录请求与气球/打印统计、比赛登录时段、DOMjudge 连接、打印转发地址、清空比赛数据、从 DOMjudge 同步。
6. 管理员：可属多个组织；只看自己组织的登录请求、气球与打印数；可自助改密、重置自己的识别 Token。
7. 登录请求记录组织与座位号。
8. 队伍同步与比赛解耦：同步**全部**队伍，并记录每个队伍的组织、组别、座位、所在的全部比赛。

## 非目标

- 不做按组织过滤的读接口：网关是全量透传，`{管理员账号}` 只用于定位 token 与写审计，不是数据边界。
- 不做识别 Token 自动过期与轮换。
- 不修改 DOMjudge 自身配置；下游不携带 DOMjudge 凭据。
- 不做国际化。
- 不兼容旧 `apps/admin`；该目录直接删除。
- 不支持同时连接多个比赛。比赛连接始终只有一个；同步全部队伍是为了让管理员在单比赛视角下也能测到其它队伍。

## 反目标（技术上可行也算失败）

- 下游凭一个 token 能改到本工具的管理员、设置或数据（网关只透传到 DOMjudge）。
- 管理员从任何页面看到不属于自己组织的数据。
- 管理员绕过强制改密访问其它页面。
- 队伍码泄漏后能拿到 DOMjudge 管理员权限，或注入非 team 账号。

## 约束

- Bun + Hono，无数据库，`data/` 下 JSON 存储（tmp+rename 原子写入）；现场离线，不引入需原生编译的依赖。
- 全部路由挂在固定上下文路径 `/wxt`，不可配置。
- 队伍认证与站点根 DOMjudge 反向代理保持现有语义。
- Element Plus 与 Vue 用官方预构建产物（`index.full.min.js` + `index.css` + `vue.global.prod.js` + zh-cn 语言包），复制进仓库，不依赖 CDN、不在运行时读 `node_modules`。
- 单文件 `bun build --compile` 产物必须自带这些资源，因此资源以 `import ... with { type: "file" }` 或启动时从编译内嵌资源解出，不能依赖外部目录。

## 已决策（用户拍板）

| 决策 | 内容 |
| --- | --- |
| 组织标识 | `{组织}` = DOMjudge organization 的 `id`。组织全名由同步镜像提供，仅用于展示，不建本地组织表。 |
| 网关范围 | 全量透传：只校验 token 与管理员匹配，不按组织过滤数据。 |
| URL 形态 | `/wxt/{管理员账号名}/{识别Token}/...`，第 2 段起（去掉可选的 `api/v4`）整体透传到 `{baseUrl}/api/v4/...`。 |
| 管理员账号名 | 由超管创建时设定，此后不可修改（它是 URL 的一部分）。 |
| Token 归属 | 每个管理员一个，存 sha256。超管在「管理员管理」的详情 Dialog 里重置任意管理员的；管理员在「我的」里重置自己的。重置即时使旧值失效。 |
| 前端资源 | Element Plus + Vue 预构建产物复制进仓库。 |
| 打印数 | 保留一个只计数的转发端点（DOMjudge 无读打印队列的 API）。组织由提交的 `teamid` 反查同步表得到。 |
| 打印 token | 全局一个（`print.token`），`script/print.sh` 不需要改动。 |
| 比赛登录时段 | 全局一段 start/end，所有比赛共用。 |
| 统计归属 | 登录请求、气球、打印数全部收进「总览」，左侧导航只有五个 tab。 |
| 多比赛 | 只连接一个比赛；同步全部队伍仅为便于测试。 |
| 多账号登录 | 默认注入第一个仅具 `team` 权限的账号；存在多个时让队伍选择。 |
| 设计文档 | 写入 `docs/superpowers/specs/`。 |

## 实现者的判断（可推翻）

- **上游凭据**：网关用 `domjudge.adminUser/adminPassword` 访问上游；下游永远拿不到 DOMjudge 凭据。
- **Token 位置**：URL 段优先，其次 `Authorization`（裸值或 `Bearer`），再次 `Cookie`（xcpc-tools 会把 token 同时写进 Authorization 与 Cookie）。
- **无组织队伍**：仍同步并标记 org 为空；超管可见，管理员不可见；同步结果单独报数量，不静默丢弃。
- **密码可见性**：DOMjudge 从不返回密码，所以「看原密码」只能解密本工具自己设置过的密码；在 DOMjudge 后台改过的账号显示「未知」，不猜测。
- **队伍身份键**：一律用 DOMjudge team 的 `external id`（`GET /teams` 的 `id`）。账号、网关、打印日志都按它关联。旧的 `team-passwords.json`（按 `icpc_id` 键、单密码单用户名）无法表示多账号，直接弃用重建，不迁移。
- **打印数语义**：计的是**提交次数**，不是打印页数——转发端点能观察到的只有提交。
- **管理台命名空间**：管理台全部页面与 API 在 `/wxt/manage/*`，`/wxt/admin/*` 完全留给网关（`admin` 是默认超管账号名，必然要占这段）。旧 `/wxt/admin/*` 不留跳转。
- **管理台接口版本段**：JSON 接口一律 `/wxt/manage/api/v2/*`（`API_VERSION` 一处常量）。页面与静态资源不带版本；无版本或旧版本路径 404，不做别名。
- **管理员账号名保留集**：只有固定路由首段 `public`、`manage`、`print`、`health` 不可用作账号名，其余放开。

## 数据模型

```ts
// data/managers.json —— 取代 settings.json 的 admin 块
type Manager = {
  username: string;          // 主键；URL 第 2 段；创建后不可改
  passwordHash: string;      // bcrypt
  role: "super" | "org";
  orgIds: string[];          // role === "super" 时为空
  enabled: boolean;
  mustChangePassword: boolean;
  tokenSha256: string;       // 识别 Token 摘要；明文只在创建/重置时显示一次
  createdAt: string;
};

// data/teams.json —— 由同步写入，按 teamId 键
type TeamRecord = {
  id: string;                // DOMjudge external id
  icpcId: string | null;
  name: string;
  displayName: string | null;
  orgId: string | null;      // organization_id
  groupIds: string[];        // 组别
  seat: string | null;       // location.description
  contestIds: string[];      // 所在比赛（可能多个）
  members: string[];
};

// data/accounts.json —— 由同步写入，按 teamId 分组
type TeamAccount = {
  username: string;          // DOMjudge 用户名
  userId: string;
  roles: string[];
  enabled: boolean;
  passwordEnc: string | null; // 仅记录本工具设置过的密码（secretbox）
};

// data/team-codes.json —— 识别码，按 teamId 键
type TeamCode = { teamId: string; code: string };

// data/print-log.json（有上限，环形保留）
type PrintRow = { teamId: string; orgId: string | null; teamName: string;
  seat: string | null; filename: string; at: string; ip: string | null;
  forwarded: boolean; };

// data/gateway-audit.json（有上限，环形保留）
type GatewayCall = { manager: string; method: string; path: string;
  status: number; at: string; ip: string | null; };

// data/organizations.json —— 同步镜像，仅展示
type DjOrganization = { id: string; shortname?: string; name: string;
  formal_name?: string };

// data/login-requests.json 增加字段
// orgId: string | null; orgName: string | null; seat: string | null;
// accountUsername: string | null;

// data/balloon-tasks.json 增加字段（现值只有 teamName/location，按组织统计需要 id）
// teamId: string | null;   // 老行缺失按 null → 仅超管可见
```

`settings.json` 保留 `port`、`domjudge`、`jwt`、`teamLogin`、`balloon.contestId/pollIntervalSeconds`、`print.token`，新增 `print.forwardUrl`。移除 `admin.*`。

## 网关

```
GET|POST|PUT|PATCH|DELETE  /wxt/{管理员账号}/{token}/api/v4/{rest}  →  {baseUrl}/api/v4/{rest}
GET|POST|PUT|PATCH|DELETE  /wxt/{管理员账号}/{token}/{rest}         →  {baseUrl}/api/v4/{rest}
```

两条形状都接受，因为下游会自己拼 `api/v4`：xcpc-tools 用 `new URL('./api/v4/contests', config.server)`，所以它配置的 `server` 必须以 `/{token}/` 结尾，实际请求落到 `.../{token}/api/v4/contests`；手写 `curl` 的调用方通常直接写 `.../{token}/contests`。两种都剥掉可选的 `api/v4` 前缀再拼上游。

- 解析 `{管理员账号}` → 必须存在且 `enabled`；解析 token → sha256 命中该管理员的记录；否则 `401`。不区分「账号不存在」「已停用」「token 错误」。
- 方法、请求头（去掉 hop-by-hop、`Host`、`Cookie`、`Authorization`）、请求体、响应状态与响应体、响应头（除 hop-by-hop）原样转发；只注入上游 `Authorization`。
- 每个请求记一条 `GatewayCall`。
- 不缓存、不解析响应体、不按组织裁剪。

客户端配置（总览里给模板，token 位置留占位符——明文只在创建/重置时显示一次）：

```yaml
server: http://<host>/wxt/<管理员账号>/<识别Token>/
token: <识别Token>
```

## 打印计数转发

```
POST /wxt/print   头部 org.domjudge.print-token: <print.token>
表单：file, original, location, teamname, teamid
```

校验 token → 由 `teamid` 在同步表里查出 org/seat → 记一条 `PrintRow` → 若配置了 `print.forwardUrl`，把表单按 xcpc-tools `CodeHandler` 的字段名转发（`teamid→team`、`teamname→tname`、`original→filename`、`location` 原样、`lang` 由扩展名推断）。**不落盘代码、不生成 PDF**。`forwardUrl` 为空时只计数不转发。

## 页面（服务端渲染 + Vue 岛屿，Element Plus）

左侧导航固定五项。

| 路径 | 角色 | 内容 |
| --- | --- | --- |
| `/wxt/manage/login` | 所有人 | 登录 |
| `/wxt/manage/password` | 已登录 | 改密码；`mustChangePassword` 时其它页面重定向到此 |
| `/wxt/manage` | 已登录 | 总览：下游地址模板与配置片段、登录请求列表与审批、气球已送/未送、打印数。超管全场，管理员仅本组织 |
| `/wxt/manage/teams` | 已登录 | 队伍表：名称、组织、组别、座位、比赛、识别码、账号。行内：重置识别码、重置密码、详情 Dialog；批量：增量生成、全部重置 |
| `/wxt/manage/managers` | 超管 | 管理员列表；详情 Dialog：启用/停用、所属组织、改密码、查看账号、重置识别 Token（明文只显示这一次） |
| `/wxt/manage/settings` | 超管 | 比赛连接、DOMjudge 连接、登录时段、打印 token 与转发地址、清空数据、立即同步 |
| `/wxt/manage/me` | 已登录 | 改自己密码、重置自己的识别 Token |

队伍详情 Dialog：名称、组织、组别、座位、识别码（可编辑）；账号逐行（用户名、密码、角色、启用）；比赛逐行。查看密码需重新输入当前管理员密码，成功后该 Dialog 内解密显示，关闭即清空；本工具没设置过的密码显示「未知（非本工具设置）」。

接口统一在 `/wxt/manage/api/v2/*`（页面本身不带版本），版本常量只有一处，升版时旧路径直接 404。

批量语义：**增量** = 只为缺失识别码/密码的队伍生成；**全部重置** = 重新生成每个队伍的识别码与密码。两者都先显示将影响多少队伍，确认后执行。

队伍侧 `/wxt/public/verify*` 与站点根 DOMjudge 反代语义不变；唯一变化是成功签发 token 时把所选账号写入 `account` claim。

## 同步

`POST /wxt/manage/api/v2/settings/sync`（超管）：

1. `GET /organizations` → `organizations.json`。
2. `GET /teams`（不带 `cid`，返回全部启用队伍）→ org、`group_ids`、`location.description`。
3. `GET /contests` → 比赛列表；逐个 `GET /contests/{cid}/teams` 建 team→contest 映射（`Team::getContests()` 是 `#[Serializer\Exclude]`，team 载荷里没有）。
4. `GET /groups` 或各比赛的 `groups` → 组别名称。
5. `GET /users` → 按 `team_id` 分组为账号列表。

报告组织数、队伍数、账号数、无组织队伍数。设置比赛 ID 时自动同步一次（沿用现行为）。

## 清空数据

清空队伍表、账号表、识别码、登录历史、登录请求、气球任务、打印日志、网关审计；重置气球比赛 ID。**保留**管理员及其 token、组织镜像、登录时段、DOMjudge 连接、打印设置。

## 验收

- 网关：两种路径形状都通；方法/体/状态原样；不泄漏 DOMjudge 凭据；错 token 401；停用的管理员 401；审计有行。
- 鉴权：超管全局、管理员仅本组织；`mustChangePassword` 时除改密页全部重定向；查看密码需二次输入。
- 同步：队伍带 org/组别/座位/多比赛；账号按队伍分组且可多个；无组织队伍计数正确。
- 登录：单账号直接签发；多账号出现选择页，token 的 `account` claim 生效。
- 打印：计数行带 org 与座位；未配置 `forwardUrl` 时只计数不报错。
- 清理：清空后管理员与 token 仍在，下游 URL 依旧可用。
- 构建：`bun test apps/server` 全绿；`bunx tsc --noEmit` 干净；单文件编译后页面能加载 Element Plus 资源（无外网）。