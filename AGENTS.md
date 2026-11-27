# AGENTS.md

Web XCPC Tool: a single Bun process that serves an admin console, a team-login flow, a balloon/print board and an org-partitioned DOMjudge gateway. TypeScript, Hono, zod, JSON files under `data/` — no database, no separate frontend build. GPL-2.0 headers required on source files that carry them.

## Layout

- **`apps/server/`** — the whole application. Every route is in `src/server.ts`; `src/index.ts` builds the process (stores, services, banner). `vendor/` holds Element Plus and Vue, embedded at build time; `src/ui/islands/` holds one plain browser script per page.
- **`script/`** — ops artifacts: `print.sh`, `deploy/` (deploy guide, start scripts), DOMjudge team/org JSON generators.
- **`docs/`** — `superpowers/specs/` (designs, authoritative), `superpowers/plans/` (task plans), `operators/` (what an operator follows).
- **`data/`** — runtime state, gitignored. Never hand-edit a store file; the app owns them (tmp+rename writes).

**The Java/Gradle tree, `vue/` and the `apps/admin` SPA are retired.** Do not revive them, and do not treat old plans or specs under `docs/superpowers/` that describe them as current.

## Commands

```bash
cd apps/server && bun install
bun test                                  # colocated *.test.ts
bun run dev                               # or: bun run --cwd apps/server src/index.ts
bunx tsc -p tsconfig.json --noEmit
bun run compile                           # single-file binary to dist/
```

CI (`.github/workflows/ci.yml`) runs exactly `bun install --frozen-lockfile`, `bun test`, `bunx tsc --noEmit` in `apps/server`. Keep all three green.

## Conventions

- 2-space indent, double quotes, English comments, Chinese user-facing copy. Trailing newline on new files.
- Admin pages are server-rendered HTML plus a Vue "island" script; no CDN, no runtime `node_modules` reads, no imports inside island scripts. `src/ui/islands.test.ts` fails when a page lacks a registered asset or an asset has no page.
- Every admin JSON route lives under `/wxt/manage/api/v2/*`; page routes under `/wxt/manage/*`. `MANAGE_API_PREFIX` is the one constant. Mutating routes need `requireSuper` unless an org admin is meant to use them, and the auth middleware applies the same-origin check.
- Tests are behavior-level: request through `createApp`, assert the response and the store, not internal calls.
- Scope-filter fixtures use the DOMjudge wire shape — `team_ids`, `team_id`, `organization_id`, `group_ids`, `balloonid` — never a DTO's camelCase spelling. A fixture with an invented key passes while the real payload leaks (the awards filter did exactly that).
- Secrets never leave the server: no password or print token in any response body (mask them), none in `#page-data`, none in logs (the logger has a secret registry).

## Configuration & runtime quirks

- `settings.json` (in `data/`) holds `port`, `contextPath` (fixed `/wxt`, rewritten at startup), `domjudge`, `print.token`/`print.forwardUrl`, `balloon.contestId`/`pollIntervalSeconds`, `teamLogin`, `jwt`. There is **no** `admin` block — accounts live in `managers.json`.
- Everything except `port` and `jwt.secret` is hot-reloaded through `ConfigStore`; those two are bound at process start.
- `balloon.contestId` is write-once: `assertContestIdMutable` allows the same value, rejects a different one, and only a data purge clears it.
- Stored password fields are AES-256-GCM through `SecretBox`, keyed by `data/secret.key`. Losing that file invalidates every stored account password.
- The print endpoint `/wxt/print` only records a count, then forwards to the covering manager's `printForwardUrl` (organisation owner first) or, for an uncovered print, to `print.forwardUrl`; this tool never prints and never generates PDFs.

## Where things live (`apps/server`)

- `managers/` — admin accounts: bcrypt hash, sha256 identification token, role (`super`/`org`), org scope, `enabled`, `mustChangePassword`, `printForwardUrl`. The anti-lockout guard is in `update`: it refuses a patch that would leave zero enabled supers.
- `directory/` — the DOMjudge mirror: `teams.ts`, `accounts.ts` (keyed `teamId`+`username`), `orgs.ts`, `groups.ts`, `contests.ts`, `sync.ts` (`syncDirectory` pulls every mirror in one pass and reports counts).
- `domjudge/` — `client.ts` (upstream API), `proxy.ts` (page traffic + `/login` xheaders injection), `verify.ts` (team-code login, account picker, `teamRoleAccounts`).
- `gateway/` — the `/wxt/{manager}/{token}/...` proxy: path shapes, token resolution (URL segment → `Authorization` → `Cookie`), header stripping, upstream credential injection, per-call audit. `scope.ts` holds the org route policy and payload filters; `handleGateway` relays `role: "super"` untouched and runs `runScoped` for every other role (fail-closed 403/404/502, balloon done/undone the only write).
- `print/` — `forward.ts` (`/wxt/print`: token check, count first, forward second) and `route.ts` (organisation → manager → URL, global fallback, overlap detection).
- `admin/` — JSON API handlers: auth (`requireAdmin`/`requireSuper`, same-origin), settings, purge, team actions, login history.
- `ui/` — `shell.ts` (page HTML + nav), `assets.ts` (embedded asset whitelist), `islands/` (one browser script per page).
- `store/` — `JsonStore` (atomic writes), `SecretBox`, data-dir helpers, logger.