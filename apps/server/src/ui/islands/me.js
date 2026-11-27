/* "My account" island. Loaded by the /manage/me shell page. */
(function () {
  "use strict";

  var data = {};
  try {
    data = JSON.parse(document.getElementById("page-data").textContent) || {};
  } catch (err) {
    data = {};
  }

  var app = Vue.createApp({
    data: function () {
      return {
        username: typeof data.username === "string" ? data.username : "",
        role: data.role === "super" ? "超级管理员" : "组织管理员",
        roleRaw: data.role === "org" ? "org" : "super",
        current: "",
        next: "",
        confirm: "",
        error: "",
        notice: "",
        submitting: false,
        token: "",
        resetting: false,
        printUrl: typeof data.printForwardUrl === "string" ? data.printForwardUrl : "",
        savingPrint: false,
      };
    },
    methods: {
      submitPassword: function () {
        var self = this;
        if (this.submitting) return;
        this.error = "";
        this.notice = "";
        if (this.next.length < 6) {
          this.error = "新密码至少 6 位";
          return;
        }
        if (this.next !== this.confirm) {
          this.error = "两次输入的新密码不一致";
          return;
        }
        this.submitting = true;
        fetch("/wxt/manage/api/v2/password", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ current: this.current, next: this.next }),
        })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (body) {
                if (res.ok) {
                  self.notice = "密码已修改，下次登录请使用新密码";
                  self.current = "";
                  self.next = "";
                  self.confirm = "";
                } else {
                  self.error = body.error || "修改密码失败，请稍后再试";
                }
                self.submitting = false;
              });
          })
          .catch(function () {
            self.error = "网络异常，请稍后再试";
            self.submitting = false;
          });
      },
      savePrint: function () {
        var self = this;
        if (this.savingPrint) return;
        this.error = "";
        this.notice = "";
        this.savingPrint = true;
        fetch("/wxt/manage/api/v2/me/print", {
          method: "PUT",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ forwardUrl: this.printUrl }),
        })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (body) {
                if (res.ok && body.manager) {
                  self.printUrl =
                    typeof body.manager.printForwardUrl === "string"
                      ? body.manager.printForwardUrl
                      : "";
                  self.notice = self.printUrl
                    ? "打印转发地址已保存"
                    : "已清空转发地址：本组织的打印只计数、不转发";
                } else {
                  self.error = body.error || "保存转发地址失败，请稍后再试";
                }
                self.savingPrint = false;
              });
          })
          .catch(function () {
            self.error = "网络异常，请稍后再试";
            self.savingPrint = false;
          });
      },
      resetToken: function () {
        var self = this;
        if (this.resetting) return;
        this.error = "";
        this.notice = "";
        this.token = "";
        this.resetting = true;
        fetch("/wxt/manage/api/v2/me/token", {
          method: "POST",
          credentials: "same-origin",
        })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return {};
              })
              .then(function (body) {
                if (res.ok && typeof body.token === "string") {
                  self.token = body.token;
                } else {
                  self.error = body.error || "重置 Token 失败，请稍后再试";
                }
                self.resetting = false;
              });
          })
          .catch(function () {
            self.error = "网络异常，请稍后再试";
            self.resetting = false;
          });
      },
    },
    template:
      '<div class="panel-card">' +
      "<h1>我的</h1>" +
      '<p class="panel-hint">账号 <strong>{{ username }}</strong>（{{ role }}）</p>' +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-alert v-if="notice" :title="notice" type="success" :closable="false" show-icon></el-alert>' +
      "<h2>修改密码</h2>" +
      '<el-form label-position="top" @submit.prevent="submitPassword">' +
      '<el-form-item label="当前密码">' +
      '<el-input v-model="current" type="password" autocomplete="current-password" show-password></el-input>' +
      "</el-form-item>" +
      '<el-form-item label="新密码（至少 6 位）">' +
      '<el-input v-model="next" type="password" autocomplete="new-password" show-password></el-input>' +
      "</el-form-item>" +
      '<el-form-item label="确认新密码">' +
      '<el-input v-model="confirm" type="password" autocomplete="new-password" show-password></el-input>' +
      "</el-form-item>" +
      '<el-button class="panel-submit" type="primary" native-type="submit" :loading="submitting">修改密码</el-button>' +
      "</el-form>" +
      '<template v-if="roleRaw === \'org\'">' +
      "<h2>打印转发</h2>" +
      '<p class="panel-hint">本组织队伍的打印会转发到这个地址（xcpc-tools CodeHandler，例如 <code class="code-text">https://host/print/xxxx</code>）。' +
      "留空表示只计数、不转发，<strong>不会</strong>改走全站默认地址。</p>" +
      '<el-form label-position="top" @submit.prevent="savePrint">' +
      '<el-form-item label="本组织的转发地址">' +
      '<el-input v-model="printUrl" clearable placeholder="留空表示只计数、不转发"></el-input>' +
      "</el-form-item>" +
      '<el-button class="panel-submit" type="primary" native-type="submit" :loading="savingPrint">保存转发地址</el-button>' +
      "</el-form>" +
      "</template>" +
      "<h2>识别 Token</h2>" +
      '<p class="panel-hint">重置后旧 Token 立即失效，用于网关或外部工具的身份识别。</p>' +
      '<el-button type="warning" plain :loading="resetting" @click="resetToken">重置我的识别 Token</el-button>' +
      '<el-alert v-if="token" class="token-alert" type="warning" :closable="false" show-icon>' +
      "<template #title>新的识别 Token（只显示这一次，请立即保存）</template>" +
      '<code class="token-text">{{ token }}</code>' +
      "</el-alert>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
