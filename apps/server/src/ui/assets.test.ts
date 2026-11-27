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
