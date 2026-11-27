/* Contest/gateway settings island. Loaded by the /manage/settings shell page. */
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

  /** Chinese labels for the eight purge stores, in the server's report order. */
  var STORE_LABELS = {
    teams: "队伍",
    accounts: "账号",
    "team-codes": "识别码",
    "login-history": "登录历史",
    "login-requests": "登录审批",
    balloons: "气球",
    prints: "打印",
    "gateway-audit": "网关日志",
  };

  /** Error text for a failed fetch or a non-ok JSON answer. */
  function messageOf(err) {
    return err && err.message ? err.message : "网络异常，请稍后再试";
  }

  /**
   * fetch + JSON with the error shape the admin API uses: a non-ok response
   * still carries a JSON body, whose `message` or `error` is the copy to show.
   */
  function requestJson(method, url, body) {
    var init = { method: method, credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(url, init).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (payload) {
          if (res.ok) return payload;
          var err = new Error(payload.message || payload.error || "操作失败，请稍后再试（HTTP " + res.status + "）");
          err.status = res.status;
          throw err;
        });
    });
  }

  var app = Vue.createApp({
    data: function () {
      return {
        username: typeof data.username === "string" ? data.username : "",
        loading: true,
        error: "",
        notice: "",
        noticeType: "success",
        /**
         * The editable draft, always replaced by a GET /settings answer after a
         * save. The print token is never filled in (the API returns only a
         * masked form), so an empty box means "leave unchanged".
         */
        form: {
          baseUrl: "",
          adminUser: "",
          adminPassword: "",
          contestId: "",
          pollIntervalSeconds: 30,
          teamLoginStart: "",
          teamLoginEnd: "",
          printToken: "",
          forwardUrl: "",
        },
        tokenMasked: "",
        locked: false,
        /** Section currently being saved, for the button spinner. */
        saving: "",
        syncing: false,
        audit: [],
        auditLoading: true,
        auditError: "",
        purge: { word: "", running: false, error: "", counts: null, filesRemoved: 0 },
      };
    },
    mounted: function () {
      this.loadForm();
      this.loadAudit();
    },
    methods: {
      announce: function (text, type) {
        this.notice = text;
        // Small allowlist: success is the default, warning/error are explicit.
        this.noticeType = type === "warning" || type === "error" ? type : "success";
      },
      /** The form has exactly one source: this API answer, never local edits. */
      loadForm: function () {
        var self = this;
        this.loading = true;
        return requestJson("GET", API + "/settings")
          .then(function (body) {
            var balloon = body.balloon || {};
            var domjudge = body.domjudge || {};
            var print = body.print || {};
            var teamLogin = body.teamLogin || {};
            self.form = {
              baseUrl: domjudge.baseUrl || "",
              adminUser: domjudge.adminUser || "",
              adminPassword: "",
              contestId: balloon.contestId || "",
              pollIntervalSeconds: balloon.pollIntervalSeconds || 30,
              teamLoginStart: teamLogin.start || "",
              teamLoginEnd: teamLogin.end || "",
              printToken: "",
              forwardUrl: print.forwardUrl || "",
            };
            self.tokenMasked = print.tokenMasked || "";
            self.locked = balloon.locked === true;
            self.loading = false;
          })
          .catch(function (err) {
            self.error = messageOf(err);
            self.loading = false;
          });
      },
      loadAudit: function () {
        var self = this;
        this.auditLoading = true;
        this.auditError = "";
        requestJson("GET", API + "/gateway-audit")
          .then(function (body) {
            self.audit = Array.isArray(body.calls) ? body.calls : [];
            self.auditLoading = false;
          })
          .catch(function (err) {
            self.auditError = messageOf(err);
            self.auditLoading = false;
          });
      },
      /**
       * The PATCH body for one card. `print.token` is write-only (empty = keep);
       * `print.forwardUrl` is not, so it is always sent — an explicit "" is how
       * forwarding gets turned off ("count only").
       */
      buildPatch: function (section) {
        if (section === "contest") {
          return {
            balloon: {
              contestId: this.form.contestId,
              pollIntervalSeconds: Number(this.form.pollIntervalSeconds) || 30,
            },
          };
        }
        if (section === "domjudge") {
          var domjudge = { baseUrl: this.form.baseUrl, adminUser: this.form.adminUser };
          if (this.form.adminPassword) domjudge.adminPassword = this.form.adminPassword;
          return { domjudge: domjudge };
        }
        if (section === "teamLogin") {
          return { teamLogin: { start: this.form.teamLoginStart, end: this.form.teamLoginEnd } };
        }
        return { print: { token: this.form.printToken, forwardUrl: this.form.forwardUrl } };
      },
      /** Save one card, then re-read the whole form from the server. */
      save: function (section) {
        var self = this;
        if (this.saving) return;
        this.error = "";
        this.notice = "";
        this.saving = section;
        requestJson("PUT", API + "/settings", this.buildPatch(section))
          .then(function (body) {
            self.saving = "";
            // Never keep the typed password (or any secret) in local state.
            self.form.adminPassword = "";
            // A skipped first-id background sync leaves the tables stale: do
            // not claim "立即生效" over a table that was not refreshed.
            if (body && body.backgroundSync === "skipped") {
              self.announce(body.note || "设置已保存，但数据表未刷新，请点「立即同步」", "warning");
            } else {
              self.announce((body && body.note) || "已保存，立即生效");
            }
            return self.loadForm();
          })
          .catch(function (err) {
            self.saving = "";
            // 400 (bad shape), 403 (contest locked, non-super) all land here.
            self.error = messageOf(err);
          });
      },
      syncNow: function () {
        var self = this;
        // Mutually exclusive with the purge: one is an upstream pull, the other
        // wipes the table it would write (the server answers 409 as well).
        if (this.syncing || this.purge.running) return;
        this.syncing = true;
        this.error = "";
        this.notice = "";
        requestJson("POST", API + "/settings/sync")
          .then(function (report) {
            self.syncing = false;
            self.announce(
              "同步完成：共 " +
                report.organizations +
                " 个组织、" +
                report.teams +
                " 支队伍、" +
                report.accounts +
                " 个账号、比赛 " +
                report.contests +
                " 场" +
                (report.teamsWithoutOrg > 0 ? "，其中 " + report.teamsWithoutOrg + " 支无组织" : ""),
            );
          })
          .catch(function (err) {
            self.syncing = false;
            // 409 = a sync (background or another tab) is already running: say
            // so instead of pretending this click produced the other report.
            // Anything else is a real failure (502 upstream, 503 client), which
            // must not be filed under "just wait".
            self.announce(messageOf(err), err && err.status === 409 ? "warning" : "error");
          });
      },
      /** The typed word is checked before anything can be sent. */
      startPurge: function () {
        var self = this;
        if (this.purge.running || this.syncing) return;
        this.purge.error = "";
        if (this.purge.word.trim() !== "清空") {
          this.purge.error = "请输入「清空」两个字以确认";
          return;
        }
        ElementPlus.ElMessageBox.confirm(
          "将清空队伍、账号、识别码、登录记录、登录审批、气球、打印记录与网关日志，并解除比赛 ID 锁定。此操作不可撤销。",
          "清空比赛数据",
          { type: "warning", confirmButtonText: "清空", cancelButtonText: "取消" },
        )
          .then(function () {
            self.purge.running = true;
            return requestJson("POST", API + "/data/purge");
          })
          .then(function (report) {
            self.purge.running = false;
            self.purge.word = "";
            self.purge.counts = (report && report.counts) || {};
            self.purge.filesRemoved = report && report.filesRemoved ? report.filesRemoved : 0;
            self.announce("比赛数据已清空，比赛 ID 已解锁，可以重新设置");
            // The purge cleared contestId and the audit log: re-read both.
            self.loadForm();
            self.loadAudit();
          })
          .catch(function (err) {
            self.purge.running = false;
            if (err === "cancel" || err === "close") return;
            self.purge.error = messageOf(err);
          });
      },
      storeLabel: function (name) {
        return STORE_LABELS[name] || name;
      },
      timeOf: function (iso) {
        var ms = iso ? Date.parse(iso) : Number.NaN;
        if (!Number.isFinite(ms)) return iso || "—";
        return new Date(ms).toLocaleString("zh-CN", { hour12: false });
      },
    },
    template:
      '<div class="settings">' +
      "<h1>比赛连接与设置</h1>" +
      '<p class="panel-hint">当前账号 <strong>{{ username }}</strong>。设置保存后立即生效；打印 Token 与 DOMjudge 管理员密码只写不读，留空表示不改。</p>' +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-alert v-if="notice" :title="notice" :type="noticeType" :closable="false" show-icon></el-alert>' +
      '<el-card shadow="never" class="section-card" v-loading="loading">' +
      "<template #header><span>比赛连接</span></template>" +
      '<el-form label-position="top">' +
      '<el-form-item label="比赛 ID">' +
      '<el-input v-model="form.contestId" :disabled="locked" placeholder="DOMjudge 的 contest id，例如 3"></el-input>' +
      '<p class="panel-hint" v-if="locked">比赛 ID 已锁定。如需更换，请先在下方「清空比赛数据」解锁。</p>' +
      '<p class="panel-hint" v-else>第一次保存后即锁定；清空比赛数据可解锁。</p>' +
      "</el-form-item>" +
      '<el-form-item label="气球轮询间隔（秒）">' +
      '<el-input-number v-model="form.pollIntervalSeconds" :min="1" :step="5"></el-input-number>' +
      "</el-form-item>" +
      "</el-form>" +
      '<div class="row-actions">' +
      '<el-button size="small" type="primary" :loading="saving === \'contest\'" :disabled="!!saving" @click="save(\'contest\')">保存比赛设置</el-button>' +
      '<el-button size="small" plain :loading="syncing" :disabled="syncing || purge.running" @click="syncNow">立即同步</el-button>' +
      "</div>" +
      '<p class="panel-hint">未设置比赛 ID 时组别名称不同步：只会刷新队伍、组织、比赛与账号。</p>' +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>DOMjudge 连接</span></template>" +
      '<el-form label-position="top">' +
      '<el-form-item label="Base URL">' +
      '<el-input v-model="form.baseUrl" placeholder="https://domjudge.example.com"></el-input>' +
      "</el-form-item>" +
      '<el-form-item label="管理员账号">' +
      '<el-input v-model="form.adminUser" placeholder="admin"></el-input>' +
      "</el-form-item>" +
      '<el-form-item label="管理员密码">' +
      '<el-input v-model="form.adminPassword" type="password" show-password autocomplete="new-password" placeholder="留空表示不改"></el-input>' +
      "</el-form-item>" +
      "</el-form>" +
      '<el-button size="small" type="primary" :loading="saving === \'domjudge\'" :disabled="!!saving" @click="save(\'domjudge\')">保存连接</el-button>' +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>登录时段</span></template>" +
      '<p class="panel-hint">只在时段内允许队伍凭识别码登录；留空表示不限制。</p>' +
      '<el-form label-position="top" class="time-row">' +
      '<el-form-item label="开始">' +
      '<el-date-picker v-model="form.teamLoginStart" type="datetime" value-format="YYYY-MM-DDTHH:mm:ssZ" placeholder="不限制"></el-date-picker>' +
      "</el-form-item>" +
      '<el-form-item label="结束">' +
      '<el-date-picker v-model="form.teamLoginEnd" type="datetime" value-format="YYYY-MM-DDTHH:mm:ssZ" placeholder="不限制"></el-date-picker>' +
      "</el-form-item>" +
      "</el-form>" +
      '<el-button size="small" type="primary" :loading="saving === \'teamLogin\'" :disabled="!!saving" @click="save(\'teamLogin\')">保存时段</el-button>' +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      "<template #header><span>打印</span></template>" +
      '<el-form label-position="top">' +
      '<el-form-item label="打印 Token">' +
      '<el-input v-model="form.printToken" placeholder="留空表示不改"></el-input>' +
      '<p class="panel-hint" v-if="tokenMasked">当前已配置：<code class="code-text">{{ tokenMasked }}</code>（只显示前四位）</p>' +
      '<p class="panel-hint" v-else>尚未配置打印 Token。</p>' +
      "</el-form-item>" +
      '<el-form-item label="默认转发地址（兜底）">' +
      '<el-input v-model="form.forwardUrl" clearable placeholder="留空表示只计数、不转发"></el-input>' +
      '<p class="panel-hint">只用于<strong>没有归属管理员</strong>的打印（队伍未知、队伍没有组织、组织还没有管理员，或该组织的管理员已停用）。' +
      "已归属某个组织管理员的打印不会走到这里：那位管理员在「我的 → 打印转发」里填了地址就发给它，留空就只计数。</p>" +
      "</el-form-item>" +
      "</el-form>" +
      '<el-button size="small" type="primary" :loading="saving === \'print\'" :disabled="!!saving" @click="save(\'print\')">保存打印设置</el-button>' +
      "</el-card>" +
      '<el-card shadow="never" class="section-card">' +
      '<template #header><div class="teams-toolbar"><span>网关调用（最近 50 条）</span>' +
      '<div class="teams-actions">' +
      '<el-button size="small" plain :loading="auditLoading" @click="loadAudit">刷新</el-button>' +
      "</div></div></template>" +
      '<el-alert v-if="auditError" :title="auditError" type="error" :closable="false" show-icon></el-alert>' +
      '<el-table v-show="audit.length > 0 || auditLoading" v-loading="auditLoading" :data="audit" size="small" border max-height="360">' +
      '<el-table-column prop="manager" label="管理员" min-width="110"></el-table-column>' +
      '<el-table-column prop="method" label="方法" width="80"></el-table-column>' +
      '<el-table-column prop="path" label="路径" min-width="220"></el-table-column>' +
      '<el-table-column prop="status" label="状态" width="80"></el-table-column>' +
      '<el-table-column label="时间" width="170">' +
      '<template #default="scope">{{ timeOf(scope.row.at) }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="IP" width="130">' +
      '<template #default="scope">{{ scope.row.ip || "—" }}</template>' +
      "</el-table-column>" +
      "</el-table>" +
      '<div v-if="!auditLoading && audit.length === 0" class="teams-empty">' +
      '<el-empty description="暂无网关调用" :image-size="64"></el-empty>' +
      "</div>" +
      "</el-card>" +
      '<el-card shadow="never" class="section-card danger-card">' +
      "<template #header><span>清空比赛数据（危险）</span></template>" +
      '<p class="panel-hint">清空队伍、账号、识别码、登录记录、登录审批、气球、打印记录与网关日志，' +
      "并解除比赛 ID 锁定。管理员账号、组织与比赛名缓存、settings.json 与密钥都会保留。此操作不可撤销。</p>" +
      '<div class="purge-row">' +
      '<el-input v-model="purge.word" class="purge-word" placeholder="输入「清空」以确认"></el-input>' +
      '<el-button size="small" type="danger" :loading="purge.running" :disabled="purge.running || syncing" @click="startPurge">清空比赛数据</el-button>' +
      "</div>" +
      '<el-alert v-if="purge.error" class="token-alert" :title="purge.error" type="error" :closable="false" show-icon></el-alert>' +
      '<div v-if="purge.counts" class="purge-counts">' +
      '<p class="panel-hint">已清空：' +
      '<span v-for="(count, name) in purge.counts" :key="name" class="purge-count">{{ storeLabel(name) }} {{ count }}</span>' +
      "</p>" +
      '<p class="panel-hint" v-if="purge.filesRemoved > 0">并删除 {{ purge.filesRemoved }} 个已归档的打印文件。</p>' +
      "</div>" +
      "</el-card>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
