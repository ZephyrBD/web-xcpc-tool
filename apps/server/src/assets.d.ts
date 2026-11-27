/**
 * Asset imports (`import x from "./file.js" with { type: "file" }`) resolve to
 * the copied file's path, a string. tsconfig has no `allowJs` (which would drag
 * the browser-only island scripts into `tsc`), so the two shapes `ui/assets.ts`
 * uses are declared here instead.
 */
declare module "*.js" {
  const path: string;
  export default path;
}

declare module "*.css" {
  const path: string;
  export default path;
}
