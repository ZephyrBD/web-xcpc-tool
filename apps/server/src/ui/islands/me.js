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
        current: "",
        next: "",
        confirm: "",
        error: "",
        notice: "",
        submitting: false,
        token: "",
        resetting: false,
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
