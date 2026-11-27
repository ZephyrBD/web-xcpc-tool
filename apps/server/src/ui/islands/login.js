/* Admin login island. Loaded by the /manage/login shell page. */
(function () {
  "use strict";

  /** Server-provided page data; a malformed block must not break the page. */
  var data = {};
  try {
    data = JSON.parse(document.getElementById("page-data").textContent) || {};
  } catch (err) {
    data = {};
  }

  var app = Vue.createApp({
    data: function () {
      return {
        username: "",
        password: "",
        error: typeof data.error === "string" ? data.error : "",
        submitting: false,
      };
    },
    methods: {
      submit: function () {
        var self = this;
        if (this.submitting) return;
        this.submitting = true;
        this.error = "";
        fetch("/wxt/manage/api/v2/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: this.username, password: this.password }),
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
                self.error = body.error || "登录失败，请稍后再试";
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
      '<div class="panel-card login-card">' +
      '<h1>管理台登录</h1>' +
      '<p class="panel-hint">使用管理员账号登录，首次登录后需要修改初始密码。</p>' +
      '<el-alert v-if="error" :title="error" type="error" :closable="false" show-icon></el-alert>' +
      '<el-form label-position="top" @submit.prevent="submit">' +
      '<el-form-item label="用户名">' +
      '<el-input v-model="username" autocomplete="username" placeholder="请输入用户名"></el-input>' +
      "</el-form-item>" +
      '<el-form-item label="密码">' +
      '<el-input v-model="password" type="password" autocomplete="current-password" show-password placeholder="请输入密码"></el-input>' +
      "</el-form-item>" +
      '<el-button class="panel-submit" type="primary" native-type="submit" :loading="submitting">登录</el-button>' +
      "</el-form>" +
      "</div>",
  });

  app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });
  app.mount("#app");
})();
