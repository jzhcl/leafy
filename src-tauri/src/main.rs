// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // debug 构建暴露 CDP 端口供端到端探针；必须在 WebView 创建前设置，
    // 且 release 绝不开启（避免把调试端口暴露给用户）。
    #[cfg(debug_assertions)]
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--remote-debugging-port=9222");

    leafy_lib::run()
}
