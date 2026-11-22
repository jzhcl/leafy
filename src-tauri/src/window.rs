//! 主窗口控制命令，统一取 label="main" 的窗口。

use tauri::{AppHandle, LogicalSize, Manager, WebviewWindow};

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())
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
pub fn mainWindow_openDevTools(app: AppHandle) -> Result<(), String> {
    main_window(&app)?.open_devtools();
    Ok(())
}
