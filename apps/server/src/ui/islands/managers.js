/* Manager administration island. Loaded by the /manage/managers shell page. */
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
  var NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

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
        managers: [],
        orgs: [],
        createDialog: {
          visible: false,
          username: "",
          password: "",
          role: "org",
          orgIds: [],
          error: "",
          submitting: false,
        },
        /** Bumped by open/closeCreate: a late answer from a closed dialog is stale. */
        createEpoch: 0,
        detail: {
          visible: false,
          manager: null,
          enabled: false,
          orgIds: [],
          savingEnabled: false,
          savingOrgs: false,
          error: "",
        },
        /** Bumped by open/closeDetail: same rule for reset-token answers. */
        detailEpoch: 0,
        /**
         * The one-time plaintext token. Set only by a create/reset answer that
         * still belongs to an open dialog; only the user closing the token
         * dialog clears it (see closeTokenDialog). There is no auto-close path,
         * so a failed copy can never destroy the one-time value.
         */
        tokenDialog: { visible: false, title: "", username: "", token: "", url: "", copyHint: "" },
        removing: "",
      };
    },
    mounted: function () {
      this.load();
    },
    methods: {
      load: function () {
        var self = this;
        this.loading = this.managers.length === 0;
        requestJson("GET", API + "/managers")
          .then(function (body) {
            self.managers = Array.isArray(body.managers) ? body.managers : [];
            self.orgs = Array.isArray(body.orgs) ? body.orgs : [];
            self.loading = false;
          })
          .catch(function (err) {
            self.error = messageOf(err);
            self.loading = false;
          });
      },
      /** One place for the copy that follows a successful write. */
      announce: function (text, type) {
        this.notice = text;
        this.noticeType = type === "warning" ? "warning" : "success";
      },
      roleLabelOf: function (role) {
        return role === "super" ? "超级管理员" : "组织管理员";
      },
      roleTagOf: function (role) {
        return role === "super" ? "danger" : "info";
      },
      /** A super sees every org; an org admin sees exactly its ids. */
      orgsText: function (row) {
        if (!row || row.role === "super") return "全部组织";
        var names = Array.isArray(row.orgNames) ? row.orgNames : [];
        return names.length === 0 ? "—" : names.join("、");
      },
      timeOf: function (iso) {
        var ms = iso ? Date.parse(iso) : Number.NaN;
        if (!Number.isFinite(ms)) return iso || "—";
        return new Date(ms).toLocaleString("zh-CN", { hour12: false });
      },
      openCreate: function () {
        this.createEpoch += 1;
        this.createDialog = {
          visible: true,
          username: "",
          password: "",
          role: "org",
          orgIds: [],
          error: "",
          submitting: false,
        };
      },
      closeCreate: function () {
        this.createEpoch += 1;
        this.createDialog = {
          visible: false,
          username: "",
          password: "",
          role: "org",
          orgIds: [],
          error: "",
          submitting: false,
        };
      },
      /** The org picker only means something for an org-role account. */
      roleChanged: function () {
        if (this.createDialog.role !== "org") this.createDialog.orgIds = [];
      },
      submitCreate: function () {
        var self = this;
        var dialog = this.createDialog;
        if (dialog.submitting) return;
        dialog.error = "";
        if (!NAME_PATTERN.test(dialog.username)) {
          dialog.error = "账号名只能是小写字母、数字、下划线或连字符，2–32 位，首字符为字母或数字";
          return;
        }
        if (dialog.password.length < 6) {
          dialog.error = "初始密码至少 6 位";
          return;
        }
        var epoch = this.createEpoch;
        dialog.submitting = true;
        requestJson("POST", API + "/managers", {
          username: dialog.username,
          password: dialog.password,
          role: dialog.role,
          orgIds: dialog.role === "org" ? dialog.orgIds : [],
        })
          .then(function (payload) {
            self.error = "";
            if (self.createEpoch !== epoch) {
              // The dialog is gone; the account still exists, so refresh the
              // list but never resurrect a token nobody asked to see again.
              // Say it out loud, like the reset path: the one-time token is
              // only shown once, so silence here loses it until a reset.
              self.announce("账号已创建，但识别 Token 未显示，请在详情中重置以查看", "warning");
              self.load();
              return;
            }
            self.createDialog.submitting = false;
            if (!payload || !payload.manager || typeof payload.token !== "string") {
              self.createDialog.error = "服务器没有返回识别 Token，请刷新后在详情中重置";
              return;
            }
            self.createDialog.visible = false;
            self.createDialog.password = "";
            self.load();
            self.showTokenOnce(payload.manager.username, payload.token, "create");
          })
          .catch(function (err) {
            if (self.createEpoch !== epoch) return;
            self.createDialog.submitting = false;
            self.createDialog.error = messageOf(err);
          });
      },
      /**
       * One-time token display. The plaintext exists only in `tokenDialog` for
       * as long as that dialog is open. The URL is built locally (the server
       * cannot know its public origin behind a proxy); copying never closes
       * anything, because a plain-HTTP deployment has no navigator.clipboard;
       * and only the user closing the dialog clears the value.
       */
      showTokenOnce: function (username, token, kind) {
        var url = location.origin + "/wxt/" + encodeURIComponent(username) + "/" + token + "/";
        this.tokenDialog = {
          visible: true,
          title: kind === "create" ? "管理员已创建" : "识别 Token 已重置",
          username: username,
          token: token,
          url: url,
          copyHint: "",
        };
      },
      closeTokenDialog: function () {
        this.tokenDialog = { visible: false, title: "", username: "", token: "", url: "", copyHint: "" };
      },
      /**
       * Clipboard or manual fallback. A missing Clipboard API (any plain-HTTP
       * origin) or a rejected write selects the field and keeps the dialog
       * open with a Ctrl+C hint: the one-time token must never disappear
       * before the user has copied it.
       */
      copyField: function (refName, text) {
        var self = this;
        var clipboard = navigator.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
          clipboard.writeText(text).then(
            function () {
              self.tokenDialog.copyHint = "已复制到剪贴板";
            },
            function () {
              self.selectField(refName);
            },
          );
          return;
        }
        this.selectField(refName);
      },
      selectField: function (refName) {
        this.tokenDialog.copyHint = "已选中，请按 Ctrl+C 复制";
        var field = this.$refs ? this.$refs[refName] : null;
        if (field && typeof field.select === "function") field.select();
      },
      copyToken: function () {
        this.copyField("tokenInput", this.tokenDialog.token);
      },
      copyUrl: function () {
        this.copyField("urlInput", this.tokenDialog.url);
      },
      openDetail: function (row) {
        this.detailEpoch += 1;
        this.detail = {
          visible: true,
          manager: Object.assign({}, row),
          enabled: row.enabled !== false,
          orgIds: Array.isArray(row.orgIds) ? row.orgIds.slice() : [],
          printForwardUrl: typeof row.printForwardUrl === "string" ? row.printForwardUrl : "",
          savingEnabled: false,
          savingOrgs: false,
          savingPrint: false,
          error: "",
        };
      },
      closeDetail: function () {
        this.detailEpoch += 1;
        this.detail = {
          visible: false,
          manager: null,
          enabled: false,
          orgIds: [],
          printForwardUrl: "",
          savingEnabled: false,
          savingOrgs: false,
          savingPrint: false,
          error: "",
        };
      },
      /** The switch has already flipped locally; a 400 must flip it back. */
      saveEnabled: function () {
        var self = this;
        var manager = this.detail.manager;
        if (!manager || this.detail.savingEnabled) return;
        var epoch = this.detailEpoch;
        this.detail.error = "";
        this.detail.savingEnabled = true;
        requestJson("PATCH", API + "/managers/" + encodeURIComponent(manager.username), {
          enabled: this.detail.enabled,
        })
          .then(function (payload) {
            self.detail.savingEnabled = false;
            self.error = "";
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            if (!payload || !payload.manager) {
              self.detail.error = "服务器没有返回账号信息，请刷新后重试";
              return;
            }
            self.detail.manager = Object.assign({}, payload.manager);
            self.detail.enabled = payload.manager.enabled !== false;
            self.load();
          })
          .catch(function (err) {
            self.detail.savingEnabled = false;
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            // Refused (self-disable, disabled by another tab, 403): revert.
            self.detail.enabled = manager.enabled !== false;
            self.detail.error = messageOf(err);
          });
      },
      /** The print address belongs to the account, so it saves on its own like orgs. */
      savePrint: function () {
        var self = this;
        var manager = this.detail.manager;
        if (!manager || manager.role !== "org" || this.detail.savingPrint) return;
        var epoch = this.detailEpoch;
        this.detail.error = "";
        this.detail.savingPrint = true;
        requestJson("PATCH", API + "/managers/" + encodeURIComponent(manager.username), {
          printForwardUrl: this.detail.printForwardUrl,
        })
          .then(function (payload) {
            self.detail.savingPrint = false;
            self.error = "";
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            if (!payload || !payload.manager) {
              self.detail.error = "服务器没有返回账号信息，请刷新后重试";
              return;
            }
            self.detail.manager = Object.assign({}, payload.manager);
            self.detail.printForwardUrl =
              typeof payload.manager.printForwardUrl === "string"
                ? payload.manager.printForwardUrl
                : "";
            self.announce(
              self.detail.printForwardUrl
                ? "已更新管理员「" + manager.username + "」的打印转发地址"
                : "已清空管理员「" + manager.username + "」的打印转发地址",
            );
            self.load();
          })
          .catch(function (err) {
            self.detail.savingPrint = false;
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            self.detail.error = messageOf(err);
          });
      },
      saveOrgs: function () {
        var self = this;
        var manager = this.detail.manager;
        if (!manager || manager.role !== "org" || this.detail.savingOrgs) return;
        var epoch = this.detailEpoch;
        this.detail.error = "";
        this.detail.savingOrgs = true;
        requestJson("PATCH", API + "/managers/" + encodeURIComponent(manager.username), {
          orgIds: this.detail.orgIds,
        })
          .then(function (payload) {
            self.detail.savingOrgs = false;
            self.error = "";
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            if (!payload || !payload.manager) {
              self.detail.error = "服务器没有返回账号信息，请刷新后重试";
              return;
            }
            self.detail.manager = Object.assign({}, payload.manager);
            self.detail.orgIds = Array.isArray(payload.manager.orgIds) ? payload.manager.orgIds.slice() : [];
            self.announce("已更新管理员「" + manager.username + "」的可见组织");
            self.load();
          })
          .catch(function (err) {
            self.detail.savingOrgs = false;
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            self.detail.error = messageOf(err);
          });
      },
      changePassword: function () {
        var self = this;
        var manager = this.detail.manager;
        if (!manager) return;
        var epoch = this.detailEpoch;
        this.detail.error = "";
        ElementPlus.ElMessageBox.prompt("输入新密码（至少 6 位）", "修改密码", {
          confirmButtonText: "保存",
          cancelButtonText: "取消",
          inputType: "password",
          inputPattern: /.{6,}/,
          inputErrorMessage: "密码至少 6 位",
        })
          .then(function (result) {
            var password = result && typeof result.value === "string" ? result.value : "";
            return requestJson("PATCH", API + "/managers/" + encodeURIComponent(manager.username), {
              password: password,
            }).then(function () {
              if (self.detailEpoch !== epoch || !self.detail.visible) return;
              self.error = "";
              self.announce("已修改管理员「" + manager.username + "」的密码");
              // A reload after every mutation, so a stale row never lingers.
              self.load();
            });
          })
          .catch(function (err) {
            if (err === "cancel" || err === "close") return;
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            self.detail.error = messageOf(err);
          });
      },
      resetToken: function () {
        var self = this;
        var manager = this.detail.manager;
        if (!manager) return;
        var username = manager.username;
        var epoch = this.detailEpoch;
        this.detail.error = "";
        ElementPlus.ElMessageBox.confirm(
          "将为管理员「" + username + "」重置识别 Token，旧 Token 立即失效。",
          "重置识别 Token",
          { type: "warning", confirmButtonText: "重置", cancelButtonText: "取消" },
        )
          .then(function () {
            return requestJson("POST", API + "/managers/" + encodeURIComponent(username) + "/token");
          })
          .then(function (payload) {
            // The answer belongs to the dialog that asked: a close, or a switch
            // to another manager, must not surface this token anywhere.
            if (
              self.detailEpoch !== epoch ||
              !self.detail.visible ||
              !self.detail.manager ||
              self.detail.manager.username !== username
            ) {
              self.load();
              // The rotation already happened: the old URL is dead. Staying
              // silent would leave an admin with a list that says "已配置" and
              // a URL that no longer works, so say what to do next.
              self.announce("识别 Token 已重置但未显示，请再次重置以查看新 Token", "warning");
              return;
            }
            if (!payload || typeof payload.token !== "string") {
              self.detail.error = "服务器没有返回识别 Token，请稍后重试";
              return;
            }
            self.error = "";
            self.showTokenOnce(username, payload.token, "reset");
            self.load();
          })
          .catch(function (err) {
            if (err === "cancel" || err === "close") return;
            if (self.detailEpoch !== epoch || !self.detail.visible) return;
            self.detail.error = messageOf(err);
          });
      },
      removeManager: function (row) {
        var self = this;
        if (!row || this.removing) return;
        this.removing = row.username;
        this.error = "";
        requestJson("DELETE", API + "/managers/" + encodeURIComponent(row.username))
          .then(function () {
            self.removing = "";
            self.error = "";
            if (self.detail.visible && self.detail.manager && self.detail.manager.username === row.username) {
              self.closeDetail();
            }
            self.announce("已删除管理员「" + row.username + "」");
            self.load();
          })
          .catch(function (err) {
            self.removing = "";
            // Self-delete (400) and last-super (403) are real failures; the
            // server copy already says which, so show it as the page error.
            self.error = messageOf(err);
          });
      },
    },
    template:
      '<div class="teams">' +
      "<h1>管理员管理</h1>" +
      '<p class="panel-hint">当前账号 <strong>{{ username }}</strong>。超级管理员可以创建组织管理员或另一位超级管理员；' +
      "识别 Token 只在创建和重置时显示一次，关闭后无法再次查看。</p>" +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-alert v-if="notice" :title="notice" :type="noticeType" :closable="false" show-icon></el-alert>' +
      '<el-card shadow="never" class="section-card">' +
      '<template #header><div class="teams-toolbar"><span>管理员列表</span>' +
      '<div class="teams-actions">' +
      '<el-button size="small" type="primary" plain @click="openCreate">新建管理员</el-button>' +
      "</div></div></template>" +
      '<el-table v-show="managers.length > 0 || loading" v-loading="loading" :data="managers" size="small" border max-height="620">' +
      '<el-table-column label="账号" min-width="150">' +
      '<template #default="scope"><span class="code-text">{{ scope.row.username }}</span>' +
      '<el-tag v-if="scope.row.username === username" size="small" type="success">当前</el-tag></template>' +
      "</el-table-column>" +
      '<el-table-column label="角色" width="120">' +
      '<template #default="scope"><el-tag :type="roleTagOf(scope.row.role)" size="small">{{ roleLabelOf(scope.row.role) }}</el-tag></template>' +
      "</el-table-column>" +
      '<el-table-column label="组织" min-width="170">' +
      '<template #default="scope">{{ orgsText(scope.row) }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="状态" width="150">' +
      '<template #default="scope">' +
      '<el-tag :type="scope.row.enabled ? \'success\' : \'danger\'" size="small">{{ scope.row.enabled ? "启用" : "停用" }}</el-tag>' +
      '<el-tag v-if="scope.row.mustChangePassword" size="small" type="warning">待改密</el-tag>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="创建时间" width="170">' +
      '<template #default="scope">{{ timeOf(scope.row.createdAt) }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="Token" width="100">' +
      '<template #default="scope">' +
      '<el-tag :type="scope.row.hasToken ? \'info\' : \'warning\'" size="small">{{ scope.row.hasToken ? "已配置" : "未配置" }}</el-tag>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="操作" width="100">' +
      '<template #default="scope">' +
      '<el-button size="small" type="primary" plain @click="openDetail(scope.row)">详情</el-button>' +
      "</template>" +
      "</el-table-column>" +
      "</el-table>" +
      '<div v-if="!loading && managers.length === 0" class="teams-empty">' +
      '<el-empty description="没有管理员账号" :image-size="80"></el-empty>' +
      "</div>" +
      "</el-card>" +
      '<el-dialog v-model="createDialog.visible" class="teams-dialog" title="新建管理员" width="520px" @closed="closeCreate">' +
      '<el-form label-position="top">' +
      '<el-form-item label="账号名">' +
      '<el-input v-model="createDialog.username" maxlength="32" placeholder="例如 org-east"></el-input>' +
      '<p class="panel-hint">2–32 位小写字母、数字、下划线或连字符，首字符为字母或数字；创建后不可修改。</p>' +
      "</el-form-item>" +
      '<el-form-item label="初始密码">' +
      '<el-input v-model="createDialog.password" type="password" show-password autocomplete="new-password"></el-input>' +
      '<p class="panel-hint">至少 6 位，请通过可靠渠道交给对方。</p>' +
      "</el-form-item>" +
      '<el-form-item label="角色">' +
      '<el-radio-group v-model="createDialog.role" @change="roleChanged">' +
      '<el-radio value="org">组织管理员</el-radio>' +
      '<el-radio value="super">超级管理员</el-radio>' +
      "</el-radio-group>" +
      "</el-form-item>" +
      '<el-form-item label="可见组织">' +
      '<el-select v-model="createDialog.orgIds" multiple class="password-select" ' +
      ':disabled="createDialog.role !== \'org\'" placeholder="超级管理员可见全部组织，无需选择">' +
      '<el-option v-for="org in orgs" :key="org.id" :label="org.name" :value="org.id"></el-option>' +
      "</el-select>" +
      "</el-form-item>" +
      "</el-form>" +
      '<el-alert v-if="createDialog.error" :title="createDialog.error" type="error" :closable="false" show-icon></el-alert>' +
      "<template #footer>" +
      '<el-button @click="createDialog.visible = false">取消</el-button>' +
      '<el-button type="primary" :loading="createDialog.submitting" @click="submitCreate">创建</el-button>' +
      "</template>" +
      "</el-dialog>" +
      '<el-dialog v-model="detail.visible" class="teams-dialog" title="管理员详情" width="640px" @closed="closeDetail">' +
      '<div v-if="detail.manager">' +
      '<el-descriptions :column="2" border size="small">' +
      '<el-descriptions-item label="账号名">' +
      '<span class="code-text">{{ detail.manager.username }}</span>' +
      '<span class="panel-hint">（不可修改）</span>' +
      "</el-descriptions-item>" +
      '<el-descriptions-item label="角色">' +
      '<el-tag :type="roleTagOf(detail.manager.role)" size="small">{{ roleLabelOf(detail.manager.role) }}</el-tag>' +
      "</el-descriptions-item>" +
      '<el-descriptions-item label="创建时间">{{ timeOf(detail.manager.createdAt) }}</el-descriptions-item>' +
      '<el-descriptions-item label="Token 状态">' +
      '<el-tag :type="detail.manager.hasToken ? \'info\' : \'warning\'" size="small">{{ detail.manager.hasToken ? "已配置" : "未配置" }}</el-tag>' +
      "</el-descriptions-item>" +
      "</el-descriptions>" +
      '<h3 class="detail-subtitle">账号状态</h3>' +
      '<div class="reveal-form">' +
      '<el-switch v-model="detail.enabled" :loading="detail.savingEnabled" :disabled="detail.savingEnabled" ' +
      'active-text="启用" inactive-text="停用" @change="saveEnabled"></el-switch>' +
      '<span class="panel-hint">停用后该账号无法登录，其网关 Token 同时失效。</span>' +
      "</div>" +
      '<template v-if="detail.manager.role === \'org\'">' +
      '<h3 class="detail-subtitle">可见组织</h3>' +
      '<div class="code-editor">' +
      '<el-select v-model="detail.orgIds" multiple class="password-select" placeholder="选择组织">' +
      '<el-option v-for="org in orgs" :key="org.id" :label="org.name" :value="org.id"></el-option>' +
      "</el-select>" +
      '<el-button size="small" type="primary" :loading="detail.savingOrgs" @click="saveOrgs">保存组织</el-button>' +
      "</div>" +
      '<h3 class="detail-subtitle">打印转发地址</h3>' +
      '<div class="code-editor">' +
      '<el-input v-model="detail.printForwardUrl" clearable placeholder="留空表示只计数、不转发"></el-input>' +
      '<el-button size="small" type="primary" :loading="detail.savingPrint" @click="savePrint">保存地址</el-button>' +
      "</div>" +
      '<p class="panel-hint">本组织队伍的打印转发到这个 CodeHandler 地址；留空时只计数，<strong>不会</strong>改走全站默认地址。' +
      "地址保存前会检查是否与另一位管理员的组织重叠。</p>" +
      "</template>" +
      '<h3 class="detail-subtitle">密码与 Token</h3>' +
      '<div class="row-actions">' +
      '<el-button size="small" plain @click="changePassword">修改密码</el-button>' +
      '<el-button size="small" type="warning" plain @click="resetToken">重置识别 Token</el-button>' +
      '<el-popconfirm title="删除后该账号立即无法登录，其 Token 同时失效。确定删除？" ' +
      'confirm-button-text="删除" cancel-button-text="取消" @confirm="removeManager(detail.manager)">' +
      "<template #reference>" +
      '<el-button size="small" type="danger" plain :loading="removing === detail.manager.username">删除管理员</el-button>' +
      "</template>" +
      "</el-popconfirm>" +
      "</div>" +
      '<el-alert v-if="detail.error" class="token-alert" :title="detail.error" type="error" :closable="false" show-icon></el-alert>' +
      "</div>" +
      "</el-dialog>" +
      '<el-dialog v-model="tokenDialog.visible" class="teams-dialog" :title="tokenDialog.title" width="560px" @closed="closeTokenDialog">' +
      '<p class="panel-hint">识别 Token 只显示这一次。请先复制或抄下，再关闭本窗口；关闭后无法再次查看，只能重置生成新的 Token。</p>' +
      '<h3 class="detail-subtitle">识别 Token</h3>' +
      '<el-input ref="tokenInput" :model-value="tokenDialog.token" readonly class="token-input"></el-input>' +
      '<h3 class="detail-subtitle">完整下游地址</h3>' +
      '<el-input ref="urlInput" :model-value="tokenDialog.url" readonly class="token-input"></el-input>' +
      '<div class="row-actions token-actions">' +
      '<el-button size="small" type="primary" plain @click="copyToken">复制 Token</el-button>' +
      '<el-button size="small" plain @click="copyUrl">复制下游地址</el-button>' +
      '<span v-if="tokenDialog.copyHint" class="panel-hint copy-hint">{{ tokenDialog.copyHint }}</span>' +
      "</div>" +
      "<template #footer>" +
      '<el-button type="primary" @click="tokenDialog.visible = false">我已保存，关闭</el-button>' +
      "</template>" +
      "</el-dialog>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
