//! 主窗口控制命令，统一取 label="main" 的窗口；外加位置与尺寸记忆。
//!
//! 记忆键 `mainWindow.bounds`（main_settings 表）。主窗由 tauri.conf.json 静态建出，
//! setup 时按记忆还原；关闭被托盘层拦截（收进托盘），所以在「隐藏」与「退出」两个
//! 时机落盘 —— 收进托盘后若进程被强杀，位置也已保住。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

use crate::settings;

const BOUNDS_KEY: &str = "mainWindow.bounds";

/// 位置与尺寸记忆。与歌词窗同一套约定：存物理像素 + scaleFactor，
/// 换 DPI 环境时能还原「同样的逻辑矩形」。x/y 为 'center' 表示居中（首次无记忆）。
/// 不含 serde_json::Value 字段（Value 不是 Copy），x/y 用独立枚举表达。
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Bounds {
    width: u32,
    height: u32,
    x: Coord,
    y: Coord,
    scale_factor: f64,
}

/// 坐标：物理像素值，或 'center'（居中）。untagged 让 JSON 里数字/字符串都合法。
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(untagged)]
enum Coord {
    Px(i32),
    Center(CenterTag),
}

#[derive(Serialize, Deserialize, Clone, Copy)]
enum CenterTag {
    #[serde(rename = "center")]
    Center,
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())
}

/// 启动时按记忆还原主窗位置与尺寸。无记忆 / 值损坏时什么都不做，
/// 保持 conf 里的默认（1200×760 居中）。在 setup 里、窗口刚建好时调用。
pub fn restore_bounds(app: &AppHandle) {
    let Ok(window) = main_window(app) else { return };
    let Some(value) = settings::get_value(app, BOUNDS_KEY) else { return };
    let Ok(b) = serde_json::from_value::<Bounds>(value) else { return };

    let _ = window.set_size(PhysicalSize::new(b.width, b.height));
    match (b.x, b.y) {
        (Coord::Px(x), Coord::Px(y)) => {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        _ => {
            let _ = window.center();
        }
    }
}

/// 启动后确保主窗可见并置前
pub fn show_main(app: &AppHandle) {
    let Ok(window) = main_window(app) else { return };
    let _ = window.show();
    let _ = window.set_focus();
}

/// 关掉 WebView2 原生右键菜单
pub fn disable_default_context_menus(app: &AppHandle) {
    #[cfg(windows)]
    {
        let Ok(window) = main_window(app) else { return };
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                if let Ok(settings) = core.Settings() {
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// 把当前主窗矩形写回表。窗口最小化时 outer_position 不可靠，跳过不落盘。
pub(crate) fn save_bounds(app: &AppHandle) {
    let Ok(window) = main_window(app) else { return };
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(scale_factor), Ok(position), Ok(size)) = (
        window.scale_factor(),
        window.outer_position(),
        window.outer_size(),
    ) else {
        return;
    };
    let bounds = Bounds {
        width: size.width,
        height: size.height,
        x: Coord::Px(position.x),
        y: Coord::Px(position.y),
        scale_factor,
    };
    if let Ok(value) = serde_json::to_value(bounds) {
        settings::set_value(app, BOUNDS_KEY, &value);
    }
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_close(app: AppHandle) -> Result<(), String> {
    main_window(&app)?.close().map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_minimize(app: AppHandle) -> Result<(), String> {
    main_window(&app)?.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_toggleShow(app: AppHandle) -> Result<(), String> {
    let window = main_window(&app)?;
    if window.is_visible().map_err(|e| e.to_string())? {
        window.hide().map_err(|e| e.to_string())?;
    } else {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_setWindowSize(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    main_window(&app)?
        .set_size(LogicalSize::new(width, height))
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_setTitle(app: AppHandle, title: String) -> Result<(), String> {
    main_window(&app)?
        .set_title(&title)
        .map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_openDevTools(app: AppHandle) -> Result<(), String> {
    main_window(&app)?.open_devtools();
    Ok(())
}
