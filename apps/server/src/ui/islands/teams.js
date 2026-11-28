/* Team management island. Loaded by the /manage/teams shell page. */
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

  /** Error text for a failed fetch or a non-ok JSON answer. */
  function messageOf(err) {
    return err && err.message ? err.message : "网络异常，请稍后再试";
  }

  /**
   * fetch + JSON with the error shape the admin API uses: a non-ok response
   * still carries a JSON body, whose `message` or `error` is the copy to show.
   * Every request is same-origin so the admin cookie rides along.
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
      var seeded = Array.isArray(data.teams) ? data.teams : null;
      return {
        username: typeof data.username === "string" ? data.username : "",
        // The route embeds the directory rows, so the first paint has no spinner
        // unless the page data was unusable and the island has to ask the API.
        loading: seeded === null,
        error: "",
        notice: "",
        noticeType: "success",
        teams: seeded || [],
        bulkBusy: "",
        exportingPasswords: false,
        savingCode: "",
        resettingPassword: "",
        passwordDialog: {
          visible: false,
          teamId: "",
          teamName: "",
          accounts: [],
          username: "",
          error: "",
        },
        detail: { visible: false, team: null },
        codeDraft: "",
        codeSaving: false,
        codeError: "",
        revealFor: "",
        revealPasswords: {},
        revealSubmitting: false,
        revealError: "",
        adminPassword: "",
        /**
         * Bumped by every openDetail/closeDetail. An async answer captures the
         * value at request time, so one that lands after the dialog closed (or
         * reopened on another team) can be recognised and dropped.
         */
        detailEpoch: 0,
      };
    },
    mounted: function () {
      if (this.loading) this.load();
    },
    methods: {
      load: function () {
        var self = this;
        this.loading = true;
        requestJson("GET", API + "/teams")
          .then(function (body) {
            self.teams = Array.isArray(body.teams) ? body.teams : [];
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
      contestsText: function (row) {
        var contests = row && Array.isArray(row.contests) ? row.contests : [];
        if (contests.length === 0) return "暂无比赛";
        return contests
          .map(function (contest) {
            return contest.name;
          })
          .join("、");
      },
      /** Row action: mint a fresh code after a confirm; nothing to type. */
      resetCode: function (row) {
        var self = this;
        if (this.savingCode || this.resettingPassword) return;
        ElementPlus.ElMessageBox.confirm(
          "将为队伍「" + (row.name || row.id) + "」重置识别码，旧识别码立即失效。",
          "重置识别码",
          { type: "warning", confirmButtonText: "重置", cancelButtonText: "取消" },
        )
          .then(function () {
            self.doSaveCode(row, undefined);
          })
          .catch(function () {
            // Cancelled: nothing changed, nothing to report.
          });
      },
      /** POST a code (absent value = generate) and mirror the answer into the rows. */
      doSaveCode: function (row, code) {
        var self = this;
        if (this.savingCode || this.codeSaving) return;
        this.error = "";
        this.notice = "";
        this.savingCode = row.id;
        var body = code === undefined ? {} : { code: code };
        return requestJson("POST", API + "/teams/" + encodeURIComponent(row.id) + "/code", body)
          .then(function (payload) {
            self.savingCode = "";
            if (typeof payload.code !== "string") {
              self.error = "服务器没有返回识别码，请刷新后重试";
              return payload;
            }
            self.applyCode(row.id, payload.code);
            self.announce("队伍「" + (row.name || row.id) + "」的识别码已更新：" + payload.code);
            return payload;
          })
          .catch(function (err) {
            self.savingCode = "";
            self.error = messageOf(err);
            return null;
          });
      },
      /** The table row and the open detail dialog share one code value. */
      applyCode: function (teamId, code) {
        for (var i = 0; i < this.teams.length; i += 1) {
          if (this.teams[i].id === teamId) this.teams[i].code = code;
        }
        if (this.detail.team && this.detail.team.id === teamId) {
          this.detail.team.code = code;
          this.codeDraft = code;
        }
      },
      /**
       * Only accounts that could actually log in can be given a password. The
       * API's guard (and the login picker, `teamRoleAccounts`) require roles to
       * be non-empty and every role to be "team", so `["team", "admin"]` must
       * not be offered here either — resetting it would always be a 400.
       */
      teamAccountsOf: function (row) {
        var accounts = row && Array.isArray(row.accounts) ? row.accounts : [];
        return accounts.filter(function (account) {
          return (
            Array.isArray(account.roles) &&
            account.roles.length > 0 &&
            account.roles.every(function (role) {
              return role === "team";
            })
          );
        });
      },
      openPasswordReset: function (row) {
        var self = this;
        if (this.savingCode || this.resettingPassword) return;
        this.error = "";
        this.notice = "";
        var accounts = this.teamAccountsOf(row);
        if (accounts.length === 0) {
          // Present but not eligible is the common case: a mixed account like
          // ["team","admin"] qualifies by "contains team" but the API only
          // accepts roles that are exactly ["team"], so there is nothing here
          // that could be reset. Name the roles so the refusal is actionable.
          var existing = Array.isArray(row.accounts) ? row.accounts : [];
          if (existing.length === 0) {
            this.error = "队伍「" + (row.name || row.id) + "」没有账号，无法重置密码";
            return;
          }
          var described = existing
            .map(function (account) {
              var roles =
                Array.isArray(account.roles) && account.roles.length > 0
                  ? account.roles.join("、")
                  : "无角色";
              return account.username + "（" + roles + "）";
            })
            .join("，");
          this.error =
            "队伍「" +
            (row.name || row.id) +
            "」没有可重置密码的账号：" +
            described +
            "，账号的角色必须恰好为 team，不能兼有其他角色";
          return;
        }
        if (accounts.length === 1) {
          ElementPlus.ElMessageBox.confirm(
            "将重置队伍「" + (row.name || row.id) + "」账号 " + accounts[0].username + " 的密码，新密码立即在 DOMjudge 生效。",
            "重置密码",
            { type: "warning", confirmButtonText: "重置", cancelButtonText: "取消" },
          )
            .then(function () {
              self.submitPassword(row, accounts[0].username);
            })
            .catch(function () {
              // Cancelled.
            });
          return;
        }
        // Several accounts: ask which one first, limited to the team-role set.
        this.passwordDialog = {
          visible: true,
          teamId: row.id,
          teamName: row.name || row.id,
          accounts: accounts,
          username: accounts[0].username,
          error: "",
        };
      },
      confirmPasswordReset: function () {
        var self = this;
        var row = null;
        for (var i = 0; i < this.teams.length; i += 1) {
          if (this.teams[i].id === this.passwordDialog.teamId) row = this.teams[i];
        }
        if (!row) {
          this.passwordDialog.error = "队伍已不在列表中，请关闭后刷新页面";
          return;
        }
        if (!this.passwordDialog.username) {
          this.passwordDialog.error = "请选择要重置密码的账号";
          return;
        }
        this.submitPassword(row, this.passwordDialog.username);
      },
      submitPassword: function (row, username) {
        var self = this;
        if (this.resettingPassword) return;
        this.error = "";
        this.notice = "";
        this.resettingPassword = row.id;
        requestJson("POST", API + "/teams/" + encodeURIComponent(row.id) + "/password", { username: username })
          .then(function () {
            self.resettingPassword = "";
            self.passwordDialog.visible = false;
            self.announce("已重置队伍「" + (row.name || row.id) + "」账号 " + username + " 的密码，可在队伍详情中查看");
            // hasPassword flips, so the detail row must be re-read from the API.
            self.load();
          })
          .catch(function (err) {
            self.resettingPassword = "";
            if (self.passwordDialog.visible) self.passwordDialog.error = messageOf(err);
            else self.error = messageOf(err);
          });
      },
      closePasswordDialog: function () {
        this.passwordDialog = {
          visible: false,
          teamId: "",
          teamName: "",
          accounts: [],
          username: "",
          error: "",
        };
      },
      openDetail: function (row) {
        // Every open is a new epoch: an answer from a previous opening is stale
        // even when it names the same team.
        this.detailEpoch += 1;
        // Belt and braces: never inherit a revealed password from a past open.
        this.revealPasswords = {};
        this.revealFor = "";
        this.adminPassword = "";
        this.revealError = "";
        this.codeDraft = row.code || "";
        this.codeError = "";
        this.detail = { visible: true, team: row };
      },
      /**
       * Dialog closed: the plaintext lives nowhere but this object, so drop it.
       * The in-flight flags are deliberately NOT reset here — clearing them
       * would let a click in a reopened dialog fire a second POST while the
       * first is still unanswered; the handlers release them when they settle.
       * The epoch bump makes a late answer land nowhere.
       */
      closeDetail: function () {
        this.detailEpoch += 1;
        this.detail = { visible: false, team: null };
        this.codeDraft = "";
        this.codeError = "";
        this.revealFor = "";
        this.adminPassword = "";
        this.revealError = "";
        this.revealPasswords = {};
      },
      /** Editable code: an empty draft asks the server to mint a new one. */
      saveCode: function () {
        var self = this;
        var team = this.detail.team;
        if (!team || this.codeSaving || this.savingCode) return;
        this.codeError = "";
        this.codeSaving = true;
        this.savingCode = team.id;
        requestJson("POST", API + "/teams/" + encodeURIComponent(team.id) + "/code", { code: this.codeDraft })
          .then(function (payload) {
            self.codeSaving = false;
            self.savingCode = "";
            if (typeof payload.code !== "string") {
              // Same guard as doSaveCode: an undefined code must neither blank
              // the draft nor print "识别码已保存：undefined".
              if (self.detail.visible && self.detail.team && self.detail.team.id === team.id) {
                self.codeError = "服务器没有返回识别码，请刷新后重试";
              }
              return payload;
            }
            self.applyCode(team.id, payload.code);
            self.announce("识别码已保存：" + payload.code);
            return payload;
          })
          .catch(function (err) {
            self.codeSaving = false;
            self.savingCode = "";
            // 400/409 answers (bad charset, duplicate code) belong next to the field.
            self.codeError = messageOf(err);
          });
      },
      startReveal: function (account) {
        this.revealFor = account.username;
        this.adminPassword = "";
        this.revealError = "";
      },
      cancelReveal: function () {
        this.revealFor = "";
        this.adminPassword = "";
        this.revealError = "";
        this.revealSubmitting = false;
      },
      confirmReveal: function (account) {
        var self = this;
        var team = this.detail.team;
        if (!team || this.revealSubmitting) return;
        if (!this.adminPassword) {
          this.revealError = "请输入当前管理员密码";
          return;
        }
        // The answer belongs to this dialog opening: closing it (or switching
        // to another team) before the POST lands must not write plaintext into
        // memory or show a "wrong password" line on an unrelated dialog.
        var teamId = team.id;
        var epoch = this.detailEpoch;
        this.revealError = "";
        this.revealSubmitting = true;
        requestJson("POST", API + "/teams/" + encodeURIComponent(team.id) + "/reveal", {
          password: this.adminPassword,
          username: account.username,
        })
          .then(function (payload) {
            // Release the lock first: a late answer must not leave the next
            // dialog's reveal button stuck on "loading" forever.
            self.revealSubmitting = false;
            if (!self.detail.visible || !self.detail.team || self.detail.team.id !== teamId || self.detailEpoch !== epoch) {
              return;
            }
            self.revealFor = "";
            self.adminPassword = "";
            // null = this tool never set it; the cell renders the unknown copy.
            self.revealPasswords[account.username] = typeof payload.password === "string" ? payload.password : null;
          })
          .catch(function (err) {
            self.revealSubmitting = false;
            if (!self.detail.visible || !self.detail.team || self.detail.team.id !== teamId || self.detailEpoch !== epoch) {
              return;
            }
            // 403 (wrong admin password) stays inline in the prompt row.
            self.revealError = messageOf(err);
          });
      },
      hasRevealed: function (username) {
        return Object.prototype.hasOwnProperty.call(this.revealPasswords, username);
      },
      copyPassword: function (username) {
        var self = this;
        var text = this.revealPasswords[username];
        if (typeof text !== "string") return;
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          this.announce("当前浏览器不允许自动复制，请手动选中密码", "warning");
          return;
        }
        navigator.clipboard.writeText(text).then(
          function () {
            self.announce("密码已复制");
          },
          function () {
            self.announce("复制失败，请手动选中密码", "warning");
          },
        );
      },
      exportCsv: function () {
        // A plain navigation carries the session cookie; the server sets the
        // attachment filename and never includes a password column.
        window.location.href = API + "/teams/export";
      },
      /**
       * CSV with passwords: the export is a POST (it re-checks the manager's
       * own password), so a navigation cannot carry it. Ask for the password,
       * fetch the text, then hand the blob to a temporary anchor.
       */
      exportCsvWithPasswords: function () {
        var self = this;
        if (this.exportingPasswords) return;
        ElementPlus.ElMessageBox.prompt("导出含队伍密码的 CSV 需要重新输入当前管理员密码。", "导出含密码", {
          inputType: "password",
          inputPlaceholder: "当前管理员密码",
          confirmButtonText: "导出",
          cancelButtonText: "取消",
        })
          .then(function (answer) {
            var password = answer && typeof answer.value === "string" ? answer.value : "";
            return self.doExportWithPasswords(password);
          })
          .catch(function (err) {
            // ElMessageBox rejects with "cancel"/"close" for a dismissed prompt.
            if (err === "cancel" || err === "close") return;
            self.error = messageOf(err);
          });
      },
      doExportWithPasswords: function (password) {
        var self = this;
        this.error = "";
        this.notice = "";
        this.exportingPasswords = true;
        return fetch(API + "/teams/export-with-passwords", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: password }),
        })
          .then(function (res) {
            if (res.ok) return res.text();
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (payload) {
                var err = new Error(payload.message || payload.error || "导出失败，请稍后再试（HTTP " + res.status + "）");
                err.status = res.status;
                throw err;
              });
          })
          .then(function (csv) {
            self.exportingPasswords = false;
            var date = new Date().toISOString().slice(0, 10);
            var blob = new Blob([csv], { type: "text/csv; charset=utf-8" });
            var url = URL.createObjectURL(blob);
            var link = document.createElement("a");
            link.href = url;
            link.download = "teams-with-passwords-" + date + ".csv";
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            // The blob holds every plaintext password: release it at once.
            URL.revokeObjectURL(url);
            self.announce("已导出含密码的 CSV，请妥善保管并尽快删除");
          })
          .catch(function (err) {
            self.exportingPasswords = false;
            // 403 (wrong admin password) belongs inline with the other errors.
            self.error = messageOf(err);
            return null;
          });
      },
      bulkIncremental: function () {
        this.runBulk("incremental");
      },
      bulkFull: function () {
        this.runBulk("full");
      },
      /**
       * Preview → confirm → run. The preview is counts only, and the run
       * recomputes the same org-scoped plan server-side.
       */
      runBulk: function (mode) {
        var self = this;
        if (this.bulkBusy) return;
        this.error = "";
        this.notice = "";
        var label = mode === "incremental" ? "增量补齐" : "全部重置";
        this.bulkBusy = mode;
        requestJson("GET", API + "/teams/bulk?mode=" + encodeURIComponent(mode))
          .then(function (plan) {
            var text =
              "本次计划处理 " +
              plan.teams +
              " 支队伍：识别码 " +
              plan.codes +
              " 个，密码 " +
              plan.passwords +
              " 个；" +
              (mode === "full"
                ? "全部重置会覆盖现有的识别码与密码。"
                : "增量补齐只处理缺失的识别码和密码。");
            return ElementPlus.ElMessageBox.confirm(text, label, {
              type: mode === "full" ? "warning" : "info",
              confirmButtonText: "执行",
              cancelButtonText: "取消",
            }).then(function () {
              return requestJson("POST", API + "/teams/bulk", { mode: mode });
            });
          })
          .then(function (result) {
            self.bulkBusy = "";
            if (!result || result.ok !== true) {
              self.error =
                result && result.reason === "no-teams"
                  ? "范围内没有可处理的队伍（没有属于比赛的队伍，或队伍都没有 team 角色账号）"
                  : "批量操作失败，请稍后再试";
              return;
            }
            // A skipped reset is a real failure and must not pass as success.
            if (result.skipped > 0) {
              self.announce(
                "已处理 " + result.affected + " 支队伍，跳过 " + result.skipped + " 支（DOMjudge 密码重置失败），请重试或检查连接",
                "warning",
              );
            } else {
              self.announce("已处理 " + result.affected + " 支队伍");
            }
            self.load();
          })
          .catch(function (err) {
            self.bulkBusy = "";
            // ElMessageBox rejects with "cancel"/"close" for a dismissed confirm.
            if (err === "cancel" || err === "close") return;
            self.error = messageOf(err);
          });
      },
    },
    template:
      '<div class="teams">' +
      "<h1>队伍管理</h1>" +
      '<p class="panel-hint">当前账号 <strong>{{ username }}</strong>，只显示你有权查看的组织的队伍，共 {{ teams.length }} 支。' +
      "识别码与密码由本工具管理，密码查看与「导出含密码」都需要再次输入当前管理员密码。</p>" +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-alert v-if="notice" :title="notice" :type="noticeType" :closable="false" show-icon></el-alert>' +
      '<el-card shadow="never" class="section-card">' +
      '<template #header><div class="teams-toolbar"><span>队伍列表</span>' +
      '<div class="teams-actions">' +
      '<el-button size="small" type="primary" plain :loading="bulkBusy === \'incremental\'" :disabled="!!bulkBusy" @click="bulkIncremental">增量补齐</el-button>' +
      '<el-button size="small" type="warning" plain :loading="bulkBusy === \'full\'" :disabled="!!bulkBusy" @click="bulkFull">全部重置</el-button>' +
      '<el-button size="small" plain @click="exportCsv">导出 CSV</el-button>' +
      '<el-button size="small" plain :loading="exportingPasswords" @click="exportCsvWithPasswords">导出含密码</el-button>' +
      "</div></div></template>" +
      '<el-table v-show="teams.length > 0 || loading" v-loading="loading" :data="teams" size="small" border max-height="620">' +
      '<el-table-column prop="name" label="名称" min-width="150"></el-table-column>' +
      '<el-table-column label="组织" min-width="130">' +
      '<template #default="scope">{{ scope.row.organization || "—" }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="组别" min-width="140">' +
      '<template #default="scope">' +
      '<span v-if="scope.row.groups.length === 0">—</span>' +
      '<span v-else class="tag-row"><el-tag v-for="group in scope.row.groups" :key="group" size="small">{{ group }}</el-tag></span>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="座位" width="100">' +
      '<template #default="scope">{{ scope.row.seat || "—" }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="比赛" min-width="170">' +
      '<template #default="scope">' +
      '<el-tooltip v-if="scope.row.contests.length > 0" :content="contestsText(scope.row)" placement="top">' +
      '<span class="contest-cell">{{ contestsText(scope.row) }}</span>' +
      "</el-tooltip>" +
      '<span v-else>—</span>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="识别码" width="180">' +
      '<template #default="scope">' +
      '<span v-if="scope.row.code" class="code-text code-cell">{{ scope.row.code }}</span>' +
      '<span v-else>—</span>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="账号数" width="80">' +
      '<template #default="scope">{{ scope.row.accounts.length }}</template>' +
      "</el-table-column>" +
      '<el-table-column label="操作" width="250">' +
      '<template #default="scope">' +
      '<div class="row-actions">' +
      '<el-button size="small" plain :loading="savingCode === scope.row.id" :disabled="!!savingCode || !!resettingPassword" @click="resetCode(scope.row)">重置识别码</el-button>' +
      '<el-button size="small" plain :loading="resettingPassword === scope.row.id" :disabled="!!savingCode || !!resettingPassword" @click="openPasswordReset(scope.row)">重置密码</el-button>' +
      '<el-button size="small" type="primary" plain @click="openDetail(scope.row)">详情</el-button>' +
      "</div>" +
      "</template>" +
      "</el-table-column>" +
      "</el-table>" +
      '<div v-if="!loading && teams.length === 0" class="teams-empty">' +
      '<el-empty description="没有可管理的队伍" :image-size="80"></el-empty>' +
      "</div>" +
      "</el-card>" +
      '<el-dialog v-model="passwordDialog.visible" class="teams-dialog" title="选择要重置密码的账号" width="440px" @closed="closePasswordDialog">' +
      '<p class="panel-hint">队伍「{{ passwordDialog.teamName }}」有多个账号，请选择要重置密码的账号（仅列出 team 角色）。</p>' +
      '<el-select v-model="passwordDialog.username" class="password-select" placeholder="选择账号">' +
      '<el-option v-for="account in passwordDialog.accounts" :key="account.username" :label="account.username" :value="account.username"></el-option>' +
      "</el-select>" +
      '<el-alert v-if="passwordDialog.error" :title="passwordDialog.error" type="error" :closable="false" show-icon></el-alert>' +
      "<template #footer>" +
      '<el-button @click="passwordDialog.visible = false">取消</el-button>' +
      '<el-button type="primary" :loading="!!resettingPassword" :disabled="!passwordDialog.username" @click="confirmPasswordReset">重置密码</el-button>' +
      "</template>" +
      "</el-dialog>" +
      '<el-dialog v-model="detail.visible" class="teams-dialog" title="队伍详情" width="760px" @closed="closeDetail">' +
      '<div v-if="detail.team">' +
      '<el-descriptions :column="2" border size="small">' +
      '<el-descriptions-item label="名称">{{ detail.team.name }}</el-descriptions-item>' +
      '<el-descriptions-item label="组织">{{ detail.team.organization || "—" }}</el-descriptions-item>' +
      '<el-descriptions-item label="座位">{{ detail.team.seat || "—" }}</el-descriptions-item>' +
      '<el-descriptions-item label="组别">' +
      '<span v-if="detail.team.groups.length === 0">—</span>' +
      '<span v-else class="tag-row"><el-tag v-for="group in detail.team.groups" :key="group" size="small">{{ group }}</el-tag></span>' +
      "</el-descriptions-item>" +
      "</el-descriptions>" +
      '<h3 class="detail-subtitle">识别码</h3>' +
      '<div class="code-editor">' +
      '<el-input v-model="codeDraft" size="small" minlength="6" maxlength="64" placeholder="留空保存将生成新的识别码"></el-input>' +
      '<el-button size="small" type="primary" :loading="codeSaving" @click="saveCode">保存</el-button>' +
      "</div>" +
      '<p class="panel-hint">手填识别码 6–64 位，只用字母、数字、下划线或连字符；留空则自动生成。</p>' +
      '<el-alert v-if="codeError" class="token-alert" :title="codeError" type="error" :closable="false" show-icon></el-alert>' +
      '<h3 class="detail-subtitle">比赛</h3>' +
      '<p v-if="detail.team.contests.length === 0" class="panel-hint">暂无比赛记录。</p>' +
      '<span v-else class="tag-row"><el-tag v-for="contest in detail.team.contests" :key="contest.id" size="small" type="info">{{ contest.name }}</el-tag></span>' +
      '<h3 class="detail-subtitle">账号</h3>' +
      '<p v-if="detail.team.accounts.length === 0" class="panel-hint">该队伍没有账号。</p>' +
      '<el-table v-else :data="detail.team.accounts" size="small" border max-height="320">' +
      '<el-table-column prop="username" label="用户名" min-width="140">' +
      '<template #default="scope"><span class="code-text">{{ scope.row.username }}</span></template>' +
      "</el-table-column>" +
      '<el-table-column label="角色" min-width="140">' +
      '<template #default="scope">' +
      '<span v-if="scope.row.roles.length === 0">—</span>' +
      '<span v-else class="tag-row"><el-tag v-for="role in scope.row.roles" :key="role" size="small" type="info">{{ role }}</el-tag></span>' +
      "</template>" +
      "</el-table-column>" +
      '<el-table-column label="状态" width="90">' +
      '<template #default="scope"><el-tag :type="scope.row.enabled ? \'success\' : \'danger\'" size="small">{{ scope.row.enabled ? "启用" : "禁用" }}</el-tag></template>' +
      "</el-table-column>" +
      '<el-table-column label="密码" min-width="260">' +
      '<template #default="scope">' +
      '<span v-if="scope.row.hasPassword === false" class="panel-hint">未知（非本工具设置）</span>' +
      '<div v-else-if="hasRevealed(scope.row.username)" class="secret-row">' +
      '<code v-if="revealPasswords[scope.row.username]" class="code-text">{{ revealPasswords[scope.row.username] }}</code>' +
      '<span v-else class="panel-hint">未知（非本工具设置）</span>' +
      '<el-button v-if="revealPasswords[scope.row.username]" size="small" link type="primary" @click="copyPassword(scope.row.username)">复制</el-button>' +
      "</div>" +
      '<div v-else-if="revealFor === scope.row.username" class="reveal-form">' +
      '<el-input v-model="adminPassword" type="password" size="small" placeholder="当前管理员密码" show-password @keyup.enter="confirmReveal(scope.row)"></el-input>' +
      '<el-button size="small" type="primary" :loading="revealSubmitting" @click="confirmReveal(scope.row)">确认</el-button>' +
      '<el-button size="small" plain :disabled="revealSubmitting" @click="cancelReveal">取消</el-button>' +
      '<span v-if="revealError" class="reveal-error">{{ revealError }}</span>' +
      "</div>" +
      '<el-button v-else size="small" plain @click="startReveal(scope.row)">查看</el-button>' +
      "</template>" +
      "</el-table-column>" +
      "</el-table>" +
      "</div>" +
      "</el-dialog>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
