/**
 * The server-rendered admin console shell: one fixed HTML frame (sidebar nav,
 * `#app` mount point, the embedded page data and the vendored Element Plus
 * scripts) plus a small browser island per page. No template engine and no SPA
 * router — nav is plain `<a>` links, so every page is a real document load.
 */
import { compare } from "bcryptjs";
import { CONTEXT_PATH } from "../config";
import { MIN_PASSWORD_LENGTH, type Manager, type ManagerStore } from "../managers/store";

/**
 * Every page the shell can render, and therefore every island it may link
 * (`islands/${page}.js` — see assets.ts and islands.test.ts). The runtime list
 * exists so a test can check each page's island is actually registered; the
 * type is derived from it so the two can never drift apart.
 */
export const SHELL_PAGES = ["overview", "teams", "managers", "settings", "me", "password", "login"] as const;

export type ShellPage = (typeof SHELL_PAGES)[number];

type NavPage = "overview" | "teams" | "managers" | "settings" | "me";

type NavItem = {
  page: NavPage;
  label: string;
  href: string;
  /** Rendered only for a super admin. */
  superOnly?: boolean;
};

const NAV: readonly NavItem[] = [
  { page: "overview", label: "总览", href: `${CONTEXT_PATH}/manage` },
  { page: "teams", label: "队伍管理", href: `${CONTEXT_PATH}/manage/teams` },
  { page: "managers", label: "管理员管理", href: `${CONTEXT_PATH}/manage/managers`, superOnly: true },
  { page: "settings", label: "比赛连接与设置", href: `${CONTEXT_PATH}/manage/settings`, superOnly: true },
  { page: "me", label: "我的", href: `${CONTEXT_PATH}/manage/me` },
];

const ASSET_BASE = `${CONTEXT_PATH}/manage/assets`;

const ROLE_LABEL: Record<Manager["role"], string> = {
  super: "超级管理员",
  org: "组织管理员",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Page data as embedded JSON. `<` is escaped so a value can never close the
 * `<script>` tag early (`</script>` needs the '<'); this is the HTML-script
 * equivalent of JSON escaping and stays valid JSON.
 */
function embeddedJson(value: unknown): string {
  return JSON.stringify(value ?? null).replaceAll("<", "\\u003c");
}

function navHtml(manager: Manager, page: ShellPage): string {
  const items = NAV.filter((item) => !item.superOnly || manager.role === "super")
    .map((item) => {
      const active = item.page === page;
      return `<a href="${item.href}"${active ? ' class="active" aria-current="page"' : ""}>${item.label}</a>`;
    })
    .join("\n      ");
  return `<aside class="sidebar">
    <div class="brand">Web XCPC Tool</div>
    <nav class="nav">
      ${items}
    </nav>
    <div class="sidebar-foot">
      <span class="who">${escapeHtml(manager.username)}</span>
      <span class="role">${ROLE_LABEL[manager.role]}</span>
    </div>
  </aside>`;
}

const SHELL_STYLE = `
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f5f7fa;color:#1f2430}
.layout{display:flex;min-height:100vh}
.sidebar{width:220px;flex:0 0 220px;display:flex;flex-direction:column;background:#002633;color:#d9f1f7;padding:20px 14px}
.brand{font-weight:700;font-size:17px;letter-spacing:.4px;color:#fff;padding:0 8px 18px}
.nav{display:flex;flex-direction:column;gap:4px}
.nav a{color:#b9dbe6;text-decoration:none;padding:10px 12px;border-radius:8px;font-size:14px;transition:background .15s,color .15s}
.nav a:hover{background:#007399;color:#fff}
.nav a.active{background:#007399;color:#fff;font-weight:600}
.sidebar-foot{margin-top:auto;display:flex;flex-direction:column;gap:2px;padding:14px 8px 0;border-top:1px solid rgba(255,255,255,.12);font-size:13px}
.sidebar-foot .who{color:#eaf7fb;font-weight:600}
.sidebar-foot .role{color:#7fb5c6;font-size:12px}
.main{flex:1;padding:28px;min-width:0}
.panel-card{background:#fff;border-radius:14px;padding:26px 26px 22px;max-width:620px;box-shadow:0 6px 24px rgba(31,36,48,.07);border-top:3px solid #007399}
.panel-card h1{margin:0 0 8px;font-size:20px}
.panel-card h2{margin:26px 0 10px;font-size:16px;color:#002633}
.panel-hint{margin:0 0 16px;font-size:13px;color:#5b6472;line-height:1.6}
.panel-card .el-alert{margin-bottom:14px}
.panel-submit{margin-top:4px;width:100%}
.token-alert{margin-top:14px}
.token-text{display:block;margin-top:6px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:14px;word-break:break-all;color:#7a4b00}
.overview{max-width:1180px}
.overview h1{margin:0 0 8px;font-size:20px}
.stat-row{margin:14px 0 18px}
.stat-card{border-top:3px solid #007399}
.stat-label{font-size:13px;color:#5b6472}
.stat-value{margin-top:6px;font-size:28px;font-weight:700;color:#002633;line-height:1.2}
.section-card{margin-bottom:18px}
.section-card .el-card__header{font-weight:600;color:#002633}
.downstream-pre{margin:10px 0 12px;padding:12px 14px;background:#002633;color:#d9f1f7;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;line-height:1.7;overflow:auto;white-space:pre}
.teams{max-width:1180px}
.teams h1{margin:0 0 8px;font-size:20px}
.teams .section-card{margin-bottom:18px}
.teams-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.teams-actions{display:flex;flex-wrap:wrap;gap:8px}
.teams-empty{padding:18px 0}
.teams-dialog{max-width:calc(100vw - 32px)}
.tag-row{display:inline-flex;flex-wrap:wrap;gap:4px;vertical-align:middle}
.code-text{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;word-break:break-all}
.code-cell{color:#002633}
.contest-cell{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.row-actions{display:flex;flex-wrap:wrap;gap:6px}
.detail-subtitle{margin:18px 0 8px;font-size:14px;color:#002633}
.code-editor{display:flex;flex-wrap:wrap;gap:8px}
.code-editor .el-input{flex:1 1 220px}
.password-select{width:100%;margin-bottom:12px}
.secret-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.reveal-form{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.reveal-error{flex:0 0 100%;font-size:12px;color:#c45656}
.token-input{margin-bottom:4px}
.token-input .el-input__inner{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:#002633}
.token-actions{margin-top:12px;align-items:center}
.copy-hint{margin:0;font-size:12px;color:#5b6472}
.settings{max-width:1180px}
.settings h1{margin:0 0 8px;font-size:20px}
.settings .section-card{margin-bottom:18px}
.time-row{display:flex;gap:12px;flex-wrap:wrap}
.time-row .el-form-item{flex:1 1 240px}
.danger-card{border-top:3px solid #c45656}
.purge-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.purge-word{flex:0 1 240px}
.purge-counts{margin-top:10px}
.purge-count{display:inline-block;margin-right:10px;font-size:13px;color:#002633}
.login-main{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.login-card{width:100%;max-width:380px}
@media (max-width:820px){
  .layout{flex-direction:column}
  .sidebar{width:100%;flex:none;flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 14px}
  .brand{padding:0 8px 0 0}
  .nav{flex-direction:row;flex-wrap:wrap}
  .sidebar-foot{margin:0 0 0 auto;border:0;padding:0 8px}
  .main{padding:18px}
}
`;

/**
 * The one HTML frame for every console page. `manager === null` is the login
 * page: no sidebar at all, so no admin nav leaks to a logged-out visitor.
 * `data-page` on `<body>` is how the shell marks the current page (the island
 * scripts do not route, they only fill `#app`).
 */
export function renderShell(opts: {
  page: ShellPage;
  title: string;
  manager: Manager | null;
  data: unknown;
}): Response {
  const { page, title, manager } = opts;
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Web XCPC Tool - ${escapeHtml(title)}</title>
<link rel="stylesheet" href="${ASSET_BASE}/element-plus/index.css">
<style>${SHELL_STYLE}</style>
</head>
<body data-page="${page}">
${manager ? `<div class="layout">\n${navHtml(manager, page)}\n<main id="app" class="main"></main>\n</div>` : `<main id="app" class="login-main"></main>`}
<script id="page-data" type="application/json">${embeddedJson(opts.data)}</script>
<script src="${ASSET_BASE}/vue/vue.global.prod.js"></script>
<script src="${ASSET_BASE}/element-plus/index.full.min.js"></script>
<script src="${ASSET_BASE}/element-plus/zh-cn.min.js"></script>
<script src="${ASSET_BASE}/islands/${page}.js"></script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Pages carry the signed-in username; a shared/proxy cache must not keep them.
      "cache-control": "no-store",
    },
  });
}

/**
 * The only place `mustChangePassword` is ever cleared: an account proves it
 * knows the current password and chooses a new one. The update call is
 * unconditional on success — skipping it would leave the bootstrap
 * `admin/admin` permanently unable to use the console (see the API gate).
 */
export async function changeOwnPassword(
  managers: ManagerStore,
  username: string,
  current: string,
  next: string,
): Promise<{ ok: true } | { ok: false; reason: "bad-current" | "weak-password" | "same" }> {
  const manager = managers.get(username);
  // Unknown is reported as a bad current password: the caller is an
  // authenticated manager, and the shape has no other reason for "not found".
  if (!manager) return { ok: false, reason: "bad-current" };
  if (!(await compare(current, manager.passwordHash))) return { ok: false, reason: "bad-current" };
  if (next.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: "weak-password" };
  if (next === current) return { ok: false, reason: "same" };
  managers.update(username, { password: next, mustChangePassword: false });
  return { ok: true };
}
