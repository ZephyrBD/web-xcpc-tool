/* Forced password-change island. Loaded by the /manage/password shell page. */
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
        current: "",
        next: "",
        confirm: "",
        error: "",
        submitting: false,
      };
    },
    methods: {
      submit: function () {
        var self = this;
        if (this.submitting) return;
        this.error = "";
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
                  window.location.href = "/wxt/manage";
                  return;
                }
                self.error = body.error || "修改密码失败，请稍后再试";
                self.submitting = false;
              });
          })
          .catch(function () {
            self.error = "网络异常，请稍后再试";
            self.submitting = false;
          });
      },
    },
    template:
      '<div class="panel-card">' +
      "<h1>修改密码</h1>" +
      '<p class="panel-hint">账号 <strong>{{ username }}</strong> 仍在使用初始密码，修改后才能进入管理台。</p>' +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-form label-position="top" @submit.prevent="submit">' +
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
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
