# vendor/ —— 管理台用的第三方浏览器资源

- 来源与版本：`element-plus/index.full.min.js`、`element-plus/index.css`、`element-plus/zh-cn.min.js` 来自 `element-plus@2.14.8`（`dist/` 与 `dist/locale/`）；`vue/vue.global.prod.js` 来自 `vue@3.5.45`（`dist/`）。
- 许可：两者均为 MIT（Element Plus © 2020-PRESENT Element Plus；Vue © 2018-present Yuxi (Evan) You），全文见各自 npm 包的 `LICENSE`。
- 刷新方法：`apps/admin` 已删除，源文件从一份临时安装里取。在仓库根目录执行（版本号按需改）：

```bash
tmp=$(mktemp -d)
(cd "$tmp" && npm i --no-save element-plus@2.14.8 vue@3.5.45)
cp "$tmp/node_modules/element-plus/dist/index.full.min.js" apps/server/vendor/element-plus/
cp "$tmp/node_modules/element-plus/dist/index.css"          apps/server/vendor/element-plus/
cp "$tmp/node_modules/element-plus/dist/locale/zh-cn.min.js" apps/server/vendor/element-plus/
cp "$tmp/node_modules/vue/dist/vue.global.prod.js"         apps/server/vendor/vue/
rm -rf "$tmp"
```

刷完把上方的版本号改成实际值，并跑一次 `bun test`（`islands.test.ts` 与 `shell.test.ts` 会检查资源登记表）。

- 禁止手工编辑这些文件：它们是上游产物，改动会在下次刷新时被覆盖；要改行为请改岛屿脚本或服务端代码。