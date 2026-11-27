/* Console overview island. Loaded by the /manage shell page. */
(function () {
  "use strict";

  /** Server-provided page data; a malformed block must not break the page. */
  var data = {};
  try {
    data = JSON.parse(document.getElementById("page-data").textContent) || {};
  } catch (err) {
    data = {};
  }

  var API = "/wxt/manage/api/v2";
  /** One reload per burst: a poll can publish several balloon rows at once. */
  var REFRESH_DEBOUNCE_MS = 500;

  var app = Vue.createApp({
    data: function () {
      return {
        username: typeof data.username === "string" ? data.username : "",
        error: "",
        notice: "",
        downstream: { server: "", yaml: "" },
        loginRequests: [],
        balloons: { delivered: 0, pending: 0 },
        prints: { total: 0, recent: [] },
        teams: { total: 0, withoutOrg: 0 },
        deciding: "",
      };
    },
    computed: {
      pendingCount: function () {
        return this.loginRequests.filter(function (row) {
          return row.status === "pending";
        }).length;
      },
    },
    mounted: function () {
      this.load();
      this.subscribe();
    },
    methods: {
      load: function () {
        var self = this;
        fetch(API + "/overview", { credentials: "same-origin" })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (body) {
                if (!res.ok) throw new Error(body.error || "加载总览失败");
                return body;
              });
          })
          .then(function (body) {
            self.downstream = body.downstream || { server: "", yaml: "" };
            self.loginRequests = body.loginRequests || [];
            self.balloons = body.balloons || { delivered: 0, pending: 0 };
            self.prints = body.prints || { total: 0, recent: [] };
            self.teams = body.teams || { total: 0, withoutOrg: 0 };
          })
          .catch(function (err) {
            self.error = err && err.message ? err.message : "网络异常，请稍后再试";
          });
      },
      /** Approve/reject one request; the page reloads so every count follows. */
      decide: function (row, decision) {
        var self = this;
        if (this.deciding) return;
        this.error = "";
        this.deciding = row.id;
        fetch(API + "/login-requests/" + encodeURIComponent(row.id) + "/decision", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: decision }),
        })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (body) {
                if (res.ok) {
                  window.location.reload();
                  return;
                }
                self.deciding = "";
                self.error = body.message || body.error || "操作失败，请稍后再试";
              });
          })
          .catch(function () {
            self.deciding = "";
            self.error = "网络异常，请稍后再试";
          });
      },
      copyYaml: function () {
        var self = this;
        var text = this.downstream.yaml;
        this.notice = "";
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          self.notice = "当前浏览器不允许自动复制，请手动选中上面的配置";
          return;
        }
        navigator.clipboard.writeText(text).then(
          function () {
            self.notice = "配置已复制，请把占位符替换成你保存的识别 Token";
          },
          function () {
            self.notice = "复制失败，请手动选中上面的配置";
          },
        );
      },
      /** Live updates: login requests and new balloons reload the page once. */
      subscribe: function () {
        if (typeof EventSource === "undefined") return;
        var timer = null;
        var reload = function () {
          if (timer !== null) return;
          timer = window.setTimeout(function () {
            window.location.reload();
          }, REFRESH_DEBOUNCE_MS);
        };
        var source = new EventSource(API + "/events");
        source.addEventListener("login-request", reload);
        source.addEventListener("balloon-task", reload);
      },
      statusLabel: function (status) {
        return (
          { pending: "待审批", approved: "已同意", rejected: "已拒绝", claimed: "已使用" }[status] || status
        );
      },
      statusType: function (status) {
        if (status === "pending") return "warning";
        if (status === "approved" || status === "claimed") return "success";
        return "danger";
      },
      timeOf: function (iso) {
        var ms = iso ? Date.parse(iso) : Number.NaN;
        if (!Number.isFinite(ms)) return iso || "—";
        return new Date(ms).toLocaleString("zh-CN", { hour12: false });
      },
      /** "已转发 · 管理员" / "仅计数 · 管理员" / "已转发 · 默认" / "仅计数". */
      printTag: function (row) {
        if (row.route === "conflict") return "仅计数 · 归属冲突";
        var label = row.forwarded ? "已转发" : "仅计数";
        if (row.manager) return label + " · " + row.manager;
        if (row.forwarded) return label + " · 默认";
        return label;
      },
    },
    template:
      '<div class="overview">' +
      "<h1>总览</h1>" +
      '<p class="panel-hint">账号 <strong>{{ username }}</strong>，只显示你有权查看的组织的数据。' +
      '本范围内共 {{ teams.total }} 支队伍，其中 {{ teams.withoutOrg }} 支未归属组织（未归属队伍仅超级管理员可见）。</p>' +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-row :gutter="14" class="stat-row">' +
      '<el-col :xs="24" :sm="12" :md="6">' +
      '<el-card shadow="never" class="stat-card"><div class="stat-label">待审批登录</div><div class="stat-value">{{ pendingCount }}</div></el-card>' +
      "</el-col>" +
      '<el-col :xs="24" :sm="12" :md="6">' +
      '<el-card shadow="never" class="stat-card"><div class="stat-label">气球已送</div><div class="stat-value">{{ balloons.delivered }}</div></el-card>' +
      "</el-col>" +
      '<el-col :xs="24" :sm="12" :md="6">' +
      '<el-card shadow="never" class="stat-card"><div class="stat-label">气球未送</div><div class="stat-value">{{ balloons.pending }}</div></el-card>' +
      "</el-col>" +
      '<el-col :xs="24" :sm="12" :md="6">' +
      '<el-card shadow="never" class="stat-card"><div class="stat-label">打印总数</div><div class="stat-value">{{ prints.total }}</div></el-card>' +
      "</el-col>" +
      "</el-row>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>下游地址</span></template>" +
      '<p class="panel-hint">识别 Token 只在创建或重置时显示一次，请用你保存的那个值替换下面的 &lt;识别Token&gt;。' +
      "网关地址（不含 Token）：<code>{{ downstream.server }}</code></p>" +
      '<pre class="downstream-pre">{{ downstream.yaml }}</pre>' +
      '<el-button size="small" type="primary" plain @click="copyYaml">复制配置</el-button>' +
      '<el-alert v-if="notice" class="token-alert" :title="notice" type="success" :closable="false" show-icon></el-alert>' +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>登录请求</span></template>" +
      '<p v-if="loginRequests.length === 0" class="panel-hint">暂无登录请求。</p>' +
      '<el-table v-else :data="loginRequests" size="small">' +
      '<el-table-column prop="teamName" label="队伍" min-width="140"></el-table-column>' +
      '<el-table-column label="组织" min-width="120">' +
      '<template #default="scope">{{ scope.row.orgName || "—" }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="座位" width="100">' +
      '<template #default="scope">{{ scope.row.seat || "—" }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="请求时间" width="170">' +
      '<template #default="scope">{{ timeOf(scope.row.requestedAt) }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="状态" width="100">' +
      '<template #default="scope"><el-tag :type="statusType(scope.row.status)" size="small">{{ statusLabel(scope.row.status) }}</el-tag></template>' +
      "</el-table-column>" +
      '<el-table-column label="操作" width="160">' +
      '<template #default="scope">' +
      '<template v-if="scope.row.status === \'pending\'">' +
      '<el-button size="small" type="primary" :loading="deciding === scope.row.id" @click="decide(scope.row, \'approved\')">同意</el-button>' +
      '<el-button size="small" type="danger" plain :disabled="!!deciding" @click="decide(scope.row, \'rejected\')">拒绝</el-button>' +
      "</template>" +
      '<span v-else class="stat-label">—</span>' +
      "</template>" +
      "</el-table-column>" +
      "</el-table>" +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>最近打印</span></template>" +
      '<p v-if="prints.recent.length === 0" class="panel-hint">暂无打印记录。</p>' +
      '<el-table v-else :data="prints.recent" size="small">' +
      '<el-table-column prop="teamName" label="队伍" min-width="140"></el-table-column>' +
      '<el-table-column label="座位" width="100">' +
      '<template #default="scope">{{ scope.row.seat || "—" }}</template>' +
      "</el-table-column>" +
      '<el-table-column prop="filename" label="文件" min-width="140"></el-table-column>' +
      '<el-table-column label="时间" width="170">' +
      '<template #default="scope">{{ timeOf(scope.row.at) }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="转发" width="160">' +
      '<template #default="scope">' +
      '<el-tag :type="scope.row.forwarded ? \'success\' : \'info\'" size="small">{{ printTag(scope.row) }}</el-tag>' +
      "</template>" +
      "</el-table-column>" +
      "</el-table>" +
      "</el-card>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
