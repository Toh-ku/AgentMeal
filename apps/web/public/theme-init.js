// 首帧前应用主题，避免深色模式闪白（逻辑与 src/lib/theme.ts 保持一致，ADR 0050）。
// 以外链脚本形式加载，兼容 `script-src 'self'` 的 CSP。
(function () {
  try {
    var pref = localStorage.getItem("agentmeal.theme") || "system";
    var dark =
      pref === "dark" ||
      (pref !== "light" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) {
      document.documentElement.classList.add("dark");
      document.documentElement.style.colorScheme = "dark";
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", "#212121");
    }
  } catch (e) {
    // 读取失败时保持浅色默认。
  }
})();
