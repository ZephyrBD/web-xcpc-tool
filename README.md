# Web XCPC Tool

[![CI](https://github.com/ZephyrBD/web-xcpc-tool/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ZephyrBD/web-xcpc-tool/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ZephyrBD/web-xcpc-tool)](https://github.com/ZephyrBD/web-xcpc-tool/releases)
[![License: GPL-2.0](https://img.shields.io/badge/license-GPL--2.0-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-1.x-f472b6.svg)](https://bun.sh)

<!-- CI 与 Release 徽章在仓库转为 public 后才能正常渲染；私有仓库下会显示 not found。License 与 Bun 为静态徽章，始终可用。 -->

一个面向 XCPC 校赛的赛事工具，为 CUIT 开发，对接 DOMjudge。它把 DOMjudge 按**组织**分流给多个下游，让每个组织只管自己的人和比赛数据，并把队伍登录、气球派送、代码打印计数收进一个管理台。

当前实现为 **TypeScript + Bun 单进程版本**（设计文档见 [docs/superpowers/specs/2026-11-07-ts-bun-rewrite-design.md](docs/superpowers/specs/2026-11-07-ts-bun-rewrite-design.md)，组织分流与多管理员见 [docs/superpowers/specs/2026-11-26-org-gateway-design.md](docs/superpowers/specs/2026-11-26-org-gateway-design.md)）。

功能要点：

- **组织分流网关**：一条 `/wxt/{管理员账号}/{识别Token}/...` 的 URL 对接 DOMjudge API，交给 xcpc-tools 的 DOMjudge 模式或发球终端。`role=super` 的 token 原样透传；`role=org` 的 token 只看到本组织的队伍、榜单、提交、气球、奖项与组别，比赛与题目元数据（比赛列表、state、problems、languages、judgement-types 等）原样放行，其余端点默认拒绝（写只放行气球 done/undone）。下游永远拿不到 DOMjudge 管理凭据，网关调用逐条记账。
- **多管理员**：超管建管理员并勾选其负责的组织，每个管理员只看自己组织范围内的队伍、账号、队伍码、气球与登录审批。识别 Token 以 sha256 存储，明文只在创建/重置时显示一次，重置即作废旧值。
- **队伍认证**：队伍码登录，时段（`teamLogin.start/end`）外走管理员审批；多账号队伍登录时看到账号选择页；免密注入的账号限定在 DOMjudge 里仍启用的范围内。
- **气球**：任务只来自 DOMjudge 的 `GET /api/v4/contests/{id}/balloons`，`done` 为唯一权威；消失的气球标记「已隐藏」而不是已派送。
- **打印**：只**计数**，不生成 PDF、不触发任何打印机；可按组织把提交转发给各自的外部 CodeHandler，无归属的打印才走设置页的默认地址。
- **比赛设置**：比赛 ID、气球轮询间隔、登录时段、DOMjudge 连接、打印令牌与转发地址都在「设置」页热生效；**比赛 ID 写一次即锁定**，换比赛只能「清空比赛数据」。
- **结构化日志**：单个 `data/logs/latest.log`（启动截断），DOMjudge 密码、打印令牌与管理员通过管理台新设的密码都脱敏为 `********`；首启那行 `admin / admin` 是公开的默认值，不在脱敏范围内，改密后重启即消失。

## 快速开始

```bash
git clone https://github.com/ZephyrBD/web-xcpc-tool.git
cd web-xcpc-tool/apps/server && bun install && bun run dev
```

打开 http://localhost:8080/wxt/manage/login ，用 `admin` / `admin` 首次登录并立即修改密码。部署到内网服务器、单文件交付与常驻配置见 [script/deploy/deploy.md](script/deploy/deploy.md)；令牌、下游 URL 与角色分工见 [docs/operators/org-gateway.md](docs/operators/org-gateway.md)。

## 目录结构

| 目录 | 内容 |
|---|---|
| `apps/server/` | TypeScript/Bun 后端（Hono + zod，无数据库，`data/` 下 JSON 存储）；管理页面由服务端渲染，Element Plus 与页面脚本从 `apps/server/vendor/` 在编译时嵌入 |
| `script/` | 运维产物：`print.sh`、部署文档与启动脚本、队伍/组织 JSON 生成脚本 |
| `docs/` | 设计文档、实施计划与运维手册 |

## 开发

单个 app（Bun 1.x）：

```bash
cd apps/server && bun install
bun test            # 测试与源码同目录 *.test.ts
bun run dev         # 启动（或仓库根目录 bun run server），首启自动生成 data/
curl localhost:8080/wxt/health   # => {"ok":true}
bun run compile     # 编译单文件可执行程序到 dist/
```

- HTTP 框架 Hono，校验 zod；禁用需要原生编译的依赖（现场离线）。
- 无数据库：`data/` 下 JSON 文件存储，tmp+rename 原子写入；队伍账号密码经 AES-256-GCM 加密，密钥是 `data/secret.key`。
- 管理台不读 CDN、不读运行时 `node_modules`：Element Plus、Vue 与页面脚本都在 `apps/server/vendor/` 与 `ui/islands/` 下，编译时嵌入。
- 所有路由挂在 `/wxt` 上下文路径下（固定不可配置）。运行时数据目录 = 进程当前工作目录下的 `data/`（在 `apps/server` 下启动即 `apps/server/data/`）。

## DOMjudge 集成前提

- 自建 DOMjudge 启用 `xheaders` 认证方式（`auth_methods` 包含 `xheaders`）时，队伍访问 `/login` 会自动注入 `X-DOMjudge-Login` / `X-DOMjudge-Pass` 实现免密登录；未启用时注入的头会被忽略，队伍看到 DOMjudge 自己的登录页（其余功能不受影响）。
- 服务端调用 DOMjudge REST API 使用 `etc/restapi.secret` 对应的管理员凭据，填在「设置」页的 DOMjudge 段。网关用它构造上游 `Authorization`，下游的请求头里那份会被丢弃。
- 打印回调 `POST /wxt/print` 接收 multipart 表单（`file` + `original` + `teamid` 等），要求请求头 `org.domjudge.print-token` 与「设置」页的打印令牌一致。它**只计数**；转发按队伍的组织路由到该组织管理员的 `printForwardUrl`，只有无归属的打印才用 `print.forwardUrl` 兜底。DOMjudge 打印命令见 `script/print.sh`。
- 管理台 `/wxt/manage/api/v2/*` 的写操作有同源校验：nginx 终止 TLS 时必须同时转发 `Host` 与 `X-Forwarded-Proto`，否则保存操作会 403（nginx 示例见 deploy.md）。

## License

GPL-2.0（见 [LICENSE](LICENSE)），对本仓库全部代码生效。