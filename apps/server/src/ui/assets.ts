/**
 * Admin-console browser assets, embedded at build time.
 *
 * Every file is referenced with `import ... with { type: "file" }`, so Bun's
 * bundler copies it next to the output (a compiled binary unpacks it under
 * `B:/~BUN/root/`, a dev run points at the checkout); `readFileSync` reads
 * either form. Nothing is fetched from node_modules or a CDN at runtime.
 */
import { readFileSync } from "node:fs";
import epJs from "../../vendor/element-plus/index.full.min.js" with { type: "file" };
import epCss from "../../vendor/element-plus/index.css" with { type: "file" };
import epLocale from "../../vendor/element-plus/zh-cn.min.js" with { type: "file" };
import vueGlobal from "../../vendor/vue/vue.global.prod.js" with { type: "file" };
// Page islands: plain browser scripts, one per shell page (see ui/shell.ts).
import overviewIsland from "./islands/overview.js" with { type: "file" };
import loginIsland from "./islands/login.js" with { type: "file" };
import passwordIsland from "./islands/password.js" with { type: "file" };
import meIsland from "./islands/me.js" with { type: "file" };
import teamsIsland from "./islands/teams.js" with { type: "file" };
import managersIsland from "./islands/managers.js" with { type: "file" };
import settingsIsland from "./islands/settings.js" with { type: "file" };

/**
 * The whole whitelist: asset name (URL segment(s)) → on-disk path. Only these
 * names are ever served, so a traversal or a made-up name cannot reach a file.
 */
const ASSETS: Record<string, string> = {
  "element-plus/index.full.min.js": epJs,
  "element-plus/index.css": epCss,
  "element-plus/zh-cn.min.js": epLocale,
  "vue/vue.global.prod.js": vueGlobal,
  "islands/overview.js": overviewIsland,
  "islands/login.js": loginIsland,
  "islands/password.js": passwordIsland,
  "islands/me.js": meIsland,
  "islands/teams.js": teamsIsland,
  "islands/managers.js": managersIsland,
  "islands/settings.js": settingsIsland,
};

/** Every servable asset name, in registration order. */
export const ADMIN_ASSET_NAMES: readonly string[] = Object.keys(ASSETS);

/** Path of a whitelisted asset, or null when the name is not registered. */
export function assetPathOf(name: string): string | null {
  return Object.hasOwn(ASSETS, name) ? ASSETS[name] : null;
}

/** Content type by extension; every vendored asset is js or css. */
function contentTypeOf(name: string): string {
  return name.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8";
}

/**
 * Response for a whitelisted asset, or null so the caller can answer 404.
 * Vendors only change when the bundle is refreshed, hence the day-long cache.
 */
export function serveAdminAsset(name: string): Response | null {
  const path = assetPathOf(name);
  if (path === null) return null;
  try {
    const body = readFileSync(path);
    return new Response(body, {
      headers: {
        "content-type": contentTypeOf(name),
        // Explicit: Hono answers a HEAD by rebuilding the GET response with a
        // null body, which would otherwise lose the length Bun computes.
        "content-length": String(body.byteLength),
        "cache-control": "public, max-age=86400",
      },
    });
  } catch {
    // Embedded file missing (a broken build): 404 beats a 500 stack trace.
    return null;
  }
}
