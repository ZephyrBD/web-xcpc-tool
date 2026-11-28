# 部署指南

Web XCPC Tool 是**单个 Bun 进程**，没有数据库、不需要 nginx、也没有独立的前端构建：管理台的 Element Plus、Vue 与页面脚本都在编译时嵌进可执行文件，运行时只读 `data/` 下的 JSON。产物既可以是一份可执行文件，也可以直接从源码跑。

一个进程同时提供三块东西：

| 路径 | 内容 |
|---|---|
| `/wxt/manage/*` | 管理台页面与 `/wxt/manage/api/v2/*` 接口 |
| `/wxt/public/*`、`/wxt/print` | 队伍码登录、队伍选择、打印回调 |
| `/wxt/{管理员账号}/{识别Token}/...` | 按管理员角色分流的 DOMjudge 网关：`super` 原样转发，`org` 只返回本组织数据 |
| `/`（除 `/wxt` 外全部） | DOMjudge 页面流量的反向代理 |

组织维度的运维手册（令牌、下游 URL、打印、角色分工）见 `docs/operators/org-gateway.md`。

## 前置条件

### 安装 Bun

Windows（PowerShell）：

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
```

Linux / macOS：

```bash
curl -fsSL https://bun.sh/install | bash
```

安装后重新打开终端，`bun --version` 确认可用（Bun 1.x）。

### 获取代码

```bash
git clone https://github.com/ZephyrBD/web-xcpc-tool.git
cd web-xcpc-tool
```

## 从源码启动

```bash
cd apps/server
bun install
bun run dev        # 等价于 bun run src/index.ts
```

也可在仓库根目录 `bun install && bun run server`（内部 `--cwd apps/server`，工作目录同上）。

工作目录是 `apps/server`，运行时数据统一落在 `apps/server/data/`。旧版本遗留的 `data/data/` **不会自动迁移**：启动时只打一行 WARN，需要手动把文件移到 `data/` 下或删掉该目录。

启动后：

- 服务监听 `http://<host>:8080`，所有路由挂在 `/wxt` 下。
- 健康检查：`curl http://localhost:8080/wxt/health` → `{"ok":true}`。
- 管理台登录页：`http://localhost:8080/wxt/manage/login`。
- 首次启动会生成 `data/settings.json`、`data/secret.key` 与 `data/managers.json`（只有内置账号 `admin` / `admin`，首次登录**强制改密**）。

## 单文件交付（免装 Bun）

推送到 `v*` tag 会触发 release 工作流，用 `bun build --compile` 交叉编译出四个平台的单文件可执行程序：`windows-x64`、`linux-x64`、`linux-arm64`、`macos-x64`。zip 包里只有三样东西：可执行文件、本文件（`DEPLOY.md`）、`LICENSE`。**没有 `static/` 目录**——管理台资源是嵌进二进制的。

解压后在包根目录直接运行（Linux/macOS 先 `chmod +x`），首启会在包根目录生成 `data/`。

本地编译（版本号注入为 `dev-local`）：

```bash
cd apps/server && bun run compile     # 输出 dist/web-xcpc-tool(.exe)
```

编译期把 `import ... with { type: "file" }` 引用的资源一起打包，运行时从二进制内部读取，所以**离线可用、无需 CDN、不读 `node_modules`**。校验方式：断网启动，管理台页面的样式与脚本仍应 200。

## `data/` 下的文件

备份整个 `data/` 目录（含 `secret.key`）即可完整迁移到另一台机器；`settings.json` 与 `secret.key` 丢了，账号密码与所有已存凭据就解不开了。

| 文件 | 内容 |
|---|---|
| `settings.json` | 全部设置（见下一节） |
| `secret.key` | AES-256-GCM 主密钥，加密本工具设置过的队伍账号密码。**不可外泄**；换了它，已存的账号密码全部作废 |
| `managers.json` | 管理员账号：用户名、bcrypt 密码哈希、sha256 识别 Token、角色、所属组织、启用状态、待改密标记 |
| `teams.json` | 从 DOMjudge 同步来的队伍（含 `external id`、名称、座位、组织） |
| `directory-accounts.json` | 队伍账号（按队伍 + 用户名），密码字段加密。文件名是历史遗留，**不是** `accounts.json` |
| `organizations.json` | 组织 |
| `contest-groups.json` | 比赛内的组别（组别名是比赛内的概念） |
| `contests.json` | 比赛 ID → 比赛名的缓存 |
| `team-codes.json` | 队伍码（只兑换到队伍，具体账号在登录时选） |
| `login-history.json` | 队伍登录历史 |
| `login-requests.json` | 登录时段外的待审批申请 |
| `balloon-tasks.json` | 气球任务镜像 |
| `print-log.json` | 打印提交计数（只计数，不落盘代码） |
| `gateway-audit.json` | 网关调用日志，保留最近 500 条（管理员、方法、路径、状态、时间、IP）；查询串里的识别 Token 会被替换成 `<识别Token>` |
| `logs/latest.log` | 运行日志，每次启动截断 |

`settings.json`、`secret.key`、`managers.json`、`organizations.json`、`contest-groups.json`、`contests.json` 与 `logs/` **不在**「清空比赛数据」的范围内（`contest-groups.json` 留着，组别名会在下一次同步时被新比赛的组别覆盖）；其余八个按比赛产生的文件会被清空。

## 配置（`data/settings.json`）

首启生成的默认值需要改这几项（**没有** `admin` 段——管理员账号在 `managers.json`，通过管理台维护）：

| 字段 | 说明 |
|---|---|
| `port` | 监听端口，默认 `8080` |
| `contextPath` | **固定常量** `/wxt`，不可配置。字段保留只为兼容旧文件：启动时自动重写回 `/wxt`，原值不同会打一行 INFO |
| `domjudge.baseUrl` | DOMjudge 站点地址，例如 `https://domjudge.example.com`；带路径前缀（如 `/demoweb`）也可以 |
| `domjudge.adminUser` / `domjudge.adminPassword` | DOMjudge 管理员凭据（对应 `etc/restapi.secret`），网关、同步、气球轮询都用它。**下游永远拿不到这对凭据** |
| `domjudge.timeoutSeconds` | DOMjudge API 请求超时秒数，默认 `10`；官方 demo 等慢站点建议调大（如 `65`） |
| `print.token` | 打印回调校验令牌（`org.domjudge.print-token` 头）。**全站一个**，不按管理员分流 |
| `print.forwardUrl` | 可选。**默认转发地址（兜底）**：只接收没有归属管理员的打印（队伍未知、队伍没有组织、组织未分配管理员）。已归属某个组织管理员的打印不会走到这里——管理员在「我的」里填了自己的 `printForwardUrl` 就发给它，留空就只计数。整体留空＝兜底只计数 |
| `balloon.contestId` | 气球镜像监听的比赛 ID；**写一次即锁定**，见下文 |
| `balloon.pollIntervalSeconds` | 气球轮询间隔秒数，默认 `30` |
| `teamLogin.start` / `teamLogin.end` | 队伍码登录时段（ISO 时间，留空不限）；时段外走管理员审批 |
| `jwt.secret` | 管理台与队伍 Cookie 的签名密钥，首启自动生成 |
| `jwt.ttlSeconds` | 会话有效期秒数，默认 `3600` |

`domjudge.adminPassword`、`print.token` 这类机密字段请优先用管理台改（保存时会一并写盘），**不要**手改 `settings.json`。

### 哪些设置要重启，哪些立即生效

管理台「设置」页保存后是**热生效**的：服务端只读内存中的运行时配置，每次请求都取最新值。下列改动**不用重启**：

- `domjudge` 整段（Base URL、管理员账号、超时秒数）；
- `print.token` 与 `print.forwardUrl`（后者只是无归属打印的兜底）；
- 各管理员的 `printForwardUrl`（存在 `managers.json`，每次打印提交都重读，保存即生效）；
- `teamLogin.start` / `teamLogin.end`（立即影响 `/wxt/public/verify`）；
- `balloon.contestId` / `balloon.pollIntervalSeconds`（按新值重新排期）。

**需要重启**的只有两项，因为它们在进程启动时就绑死了：

| 字段 | 不重启的后果 |
|---|---|
| `port` | 进程仍监听旧端口 |
| `jwt.secret` | 新旧密钥混用，现有管理台与队伍 Cookie 立即失效，需重新登录 |

修改这两项后重启服务并重新登录。

> `domjudge.baseUrl` 指的是 **DOMjudge 本身**的地址；队伍从站点根路径 `http://<host>:<port>/` 进站（反代到 DOMjudge），队伍码登录入口是 `/wxt/public/verify`，管理台在 `/wxt/manage`。三条链路不要混。

### DOMjudge 免密登录（X-Headers）前提

队伍访问 DOMjudge 的 `/login` 时，本工具自动注入 `X-DOMjudge-Login`（用户名）与 `X-DOMjudge-Pass`（base64 密码）请求头实现免密登录。前提：DOMjudge 的 `auth_methods` 必须包含 `xheaders`（改后重启 domserver），否则注入的头被忽略，考生看到普通登录页（工具其余功能不受影响）。

注入匹配 `/login` 的最终路径段，因此 `domjudge.baseUrl` 带路径前缀（登录页为 `/demoweb/login`）时同样生效。

注入的账号来自队伍码登录时签发的 token；签发时已排除 DOMjudge 里 `enabled: false` 的账号。**镜像的启用状态只在下一次同步时刷新**，所以停用队伍账号后要在「设置」页点一次「立即同步」，否则同步之前该队已存密码的账号仍可登录。

## 账号与强制改密

首启时 `managers.json` 里只有 `admin` / `admin`，带「首次登录必须改密」标记。启动横幅会提示这一对账号。**这一行也会原样写进 `data/logs/latest.log`**——`admin` 只有 5 个字符，落在脱敏的 6 字符下限之外，而且它是公开的默认值；改密之后重启就不再出现这一行。外发日志前留意：

```
11 09:12:04   startup [I] Web XCPC Tool <version>
11 09:12:04   startup [I] 服务    http://localhost:8080/wxt/manage
11 09:12:04   startup [I] 账号    admin / admin（首次登录需修改密码）
11 09:12:04   startup [I] DOMjudge https://domjudge.example.com
11 09:12:04   startup [I] 气球    未启用（未配置赛题 ID）
11 09:12:04   startup [I] 网关    http://localhost:8080/wxt/{管理员账号}/{识别Token}/
```

（每行一次独立的 logger 调用；未配置 baseUrl 时 `DOMjudge` 行显示 `未配置`，未配置比赛 ID 时 `气球` 行显示 `未启用（未配置赛题 ID）`。网关行是占位形式——真实 Token 只在管理台新建管理员时显示一次。）

登录后会被强制跳到 `/wxt/manage/password` 改密，改完才能访问其他页面。之后新增管理员、重置识别 Token 都在「管理员」页做，密码由各管理员自己改（`/wxt/manage/me`）。

**忘记超管密码没有找回入口**：只能停机后回滚 `data/` 备份，或删掉 `data/managers.json` 重启（会重新播种 `admin` / `admin`，同时丢掉全部管理员与识别 Token，下游 URL 全部失效）。

## 运行日志

- 位置：`<工作目录>/data/logs/latest.log`（`apps/server/data/logs/latest.log`）。只保留一个文件，**每次启动清空**；需要留档请自行定期复制。
- 格式：每行 `{日} {时:分:秒} {模块名右对齐 9 格} [{级别}] {消息}`，级别 `D`/`I`/`W`/`E`/`C`。多行消息（堆栈）续行缩进到消息起始列。

  ```
  11 09:12:04   startup [I] Web XCPC Tool <version>
  11 09:14:23   balloon [E] poll failed for contest 3: DOMjudge API error: ... (status 0)
  ```

- 颜色：只有**终端输出**带 ANSI 16 色（时间戳灰、`I` 青、`W` 黄、`E` 红、`C` 加粗亮红）；日志文件永远纯文本。`NO_COLOR=1` 关闭、`FORCE_COLOR=1` 强制开启（写进 systemd 的日志收集建议关掉）。
- 脱敏：DOMjudge 管理员密码、打印令牌，以及管理员通过管理台新设的密码，在日志文件里写成 `********`。长度不足 6 个字符的值不参与脱敏（首启那行 `admin / admin` 正属于这一类，见上）。

## 比赛设置、清空与气球

管理台「设置」页第一张卡管三件事：比赛 ID、气球轮询间隔、队伍登录时段。

- **比赛 ID 写一次即锁定**：保存后该字段只读；重复保存同一个值始终允许，保存**不同**的值会被拒绝（HTTP 403，提示先清空比赛数据）。原因：气球任务、打印记录、队伍同步都按比赛 ID 归属，静默切比赛会把两场数据混在一起。
- **唯一解锁方式＝清空比赛数据**：「设置」页底部危险区，输入确认词「清空」后点按钮（`POST /wxt/manage/api/v2/data/purge`），返回各文件条数。
  **清空**：队伍、队伍账号、队伍码、登录历史、登录审批、气球任务、打印记录、网关调用日志。
  **保留**：`settings.json` 其余设置、`secret.key`、`managers.json`、`organizations.json`、`contest-groups.json`、`contests.json` 与 `logs/`——清空后管理台与下游 URL 仍可用（组别名会在下一次同步时被新比赛的组别覆盖）。
  清空会把 `balloon.contestId` 置空并停止轮询；填入新比赛 ID 保存后自动重新开始。
- **清空与同步互斥**：正在同步时点清空会得到 409（`sync-in-flight`）且不动任何数据——否则在飞的同步会在清空之后把队伍表写回来。等同步结束再点。
- **气球数据来源**：只来自 `GET /api/v4/contests/{id}/balloons`，不自行从 judgements/submissions 合成。DOMjudge 是唯一权威，`done` 双向同步。
- **「已隐藏」语义**：某轮轮询没返回的气球不标成已派送，保留状态并标「已隐藏」——封榜期间 DOMjudge 会隐藏气球。隐藏中的气球退出派送队列，重新返回后恢复。注意单次空响应（例如 DOMjudge 短暂异常）会让当轮全部任务变「已隐藏」。
- **标记已派送只接受最近一轮出现过的气球**：其余返回 404 `balloon not found`，不写盘也不向上游发请求。
- **排障 `balloon [E] poll failed ... The operation timed out`**：几乎总是网络/防火墙问题（本机安全软件 RST 掉连接）。先在服务器主机上 `curl` 一下 `domjudge.baseUrl`；只有 bun 被拦时可以起一个本地 node 中继或走代理。`baseUrl` 可在「设置」页热改。
- **升级旧数据（气球）**：本版的气球任务 id 就是 DOMjudge 的 `balloonId`。旧数据里由判题结果合成的行（缺 `balloonId`）永远匹配不上，启动时全部丢弃并打一行 INFO（`已丢弃 N 条旧版气球任务`）。升级可以什么都不做，也可以先清空数据，或停机删掉 `data/balloon-tasks.json`。

## Linux：systemd 常驻

`/etc/systemd/system/web-xcpc-tool.service`：

```ini
[Unit]
Description=Web XCPC Tool
After=network.target

[Service]
Type=simple
User=xcpc
WorkingDirectory=/opt/web-xcpc-tool/apps/server
ExecStart=/home/xcpc/.bun/bin/bun run src/index.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

> 源码布局下 `WorkingDirectory` 必须是 `apps/server`：`data/` 相对工作目录解析。
> `ExecStart` 的 bun 路径按 `which bun` 调整。
> 用单文件包部署时，`WorkingDirectory` 改为包根目录、`ExecStart` 指向可执行文件。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now web-xcpc-tool
systemctl status web-xcpc-tool
```

## Windows：常驻

两种任选：

- **NSSM**：`nssm install web-xcpc-tool "C:\Users\<you>\.bun\bin\bun.exe" "run src/index.ts"`，AppDirectory 设为 `<仓库>\apps\server`。
- **计划任务**：开机触发运行 `script\deploy\start.ps1`。

## 启动脚本（可选）

`script/deploy/start.sh`（Linux/macOS）与 `script/deploy/start.ps1`（Windows）会检查 Bun、安装依赖、前台启动服务：

```bash
bash script/deploy/start.sh                  # Linux/macOS
powershell -File script/deploy/start.ps1     # Windows
```

## 现场核对清单

1. `curl http://localhost:8080/wxt/health` 返回 `{"ok":true}`。
2. 浏览器打开 `http://<host>:8080/wxt/manage/login`，用 `admin` / `admin` 登录，按提示改密。
3. 「设置」页填 DOMjudge 连接（baseUrl、管理员账号密码）→ 保存 → 填比赛 ID 与轮询间隔 → 保存 → 点「立即同步」；`data/logs/latest.log` 应出现同步结果与 `balloon` 轮询记录。这个 DOMjudge 账号至少要有 `api_reader`、`api_writer`、`api_source_reader` 与 `jury`（或 `balloon`）角色，理由见 `docs/operators/org-gateway.md` §7.1。
4. DOMjudge 管理端把队伍进站/外链 BaseURL 指向本工具站点根路径 `http://<host>:<port>/`（除 `/wxt` 外的路径都反代到 DOMjudge）。
5. 「管理员」页新建一个组织管理员，勾选组织，**抄下识别 Token**（只显示一次），把 `/wxt/{账号}/{Token}/` 交给下游；用 `curl` 打一次 `…/api/v4/contests` 确认 200。
6. 「队伍码」页生成/投屏队伍码；用一台队伍机器在 `/wxt/public/verify` 输码登录（多账号队伍会看到选择页）。
7. 打印：DOMjudge 管理端 → Configuration settings → `print_command` 填
   `/绝对路径/script/print.sh [location] [teamname] [teamid] [file] [original]`
   （占位符就是 DOMjudge 自己的替换语法，顺序必须如此，脚本按位置读；`PRINT_API`、`API_TOKEN` 改成你的部署值）。提交一次，确认「总览」的打印计数 +1 且**没有出纸**；需要转发时，组织管理员在自己的「我的 → 打印转发」里填地址（超管也可在管理员详情里代填），无归属的打印才由「设置」页的默认 `forwardUrl` 兜底。完整配置与权限见 `docs/operators/org-gateway.md` §7。
8. 升级安装沿用旧 `data/` 时，先确认管理员账号与下游 URL 可用；需要换比赛则先「清空比赛数据」再填新 ID。

## 安全说明

- 管理台登录 Cookie 未设 `Secure`：现场是受信任局域网内的纯 HTTP，加了 `Secure` 浏览器在 HTTP 下不会送达。要暴露到局域网之外，请在前面加一层 TLS 反向代理。Cookie 带 `HttpOnly` 与 `SameSite=Strict`，路径限定在 `/wxt/`。
- 识别 Token 以 sha256 存储，明文只在新建/重置时显示一次；重置即作废旧值。
- 网关只注入上游凭据，丢弃下游的 `Authorization`、`Cookie`、`Host`；`role=super` 的响应原样透传，`role=org` 的名单/榜单/提交/气球/奖项/组别在服务端按组织裁剪，比赛与题目元数据原样放行，范围外 404、未列出的其它端点 403，失败时 502 而不是退回未过滤数据。响应不缓存。
- DOMjudge 管理员密码只在服务端用于构造 `Authorization`，不下发给下游，也不写进日志。
- 打印转发地址由组织管理员自己填写，等于允许他把队伍代码 `POST` 到任意 http(s) 地址（含内网）。只把组织管理员交给可信的人；转发不跟随 3xx 跳转，CodeHandler 的成功响应会原样显示在队伍的打印对话框里。

### 同源校验与 nginx

管理台所有写操作（`/wxt/manage/api/v2/*` 的 POST / PUT / PATCH / DELETE，例如保存设置、清空数据、重置 Token）都会校验请求来源，防止别的网页借管理员浏览器悄悄清空比赛数据：

- 请求带 `Origin`（没有则看 `Referer`）时，其 scheme + host 必须与本服务一致，否则 403 `{"error":"cross-origin forbidden"}`；两者都不带的调用（curl、服务端脚本）放行。
- 期望 host 取 `Host`、`X-Forwarded-Host` 与请求 URL 自身 host；期望 scheme 取 `X-Forwarded-Proto`（有则用），否则取请求 URL 协议。

因此 **nginx 反代必须同时转发 Host 与 X-Forwarded-Proto**，否则 TLS 终结时协议对不上，保存操作全部 403：

```nginx
proxy_set_header Host              $http_host;
proxy_set_header X-Real-IP         $remote_addr;
proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host  $http_host;
```

仓库不提供 nginx conf 模板，自建反代（nginx、Caddy、Traefik、云负载均衡）按上面这些头配，尤其 **Host + X-Forwarded-Proto**。