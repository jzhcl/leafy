mod audio;
mod db;
mod file;
mod hotkey;
mod lyric_window;
mod settings;
mod topic;
mod tray;
mod window;

use db::Db;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::Manager;

pub struct AppState {
    pub db: Mutex<Db>,
}

/// 把内部 Result<T, String> 转给前端：成功直接返回值，失败作为 Err 由 Tauri 转成 reject。
/// shim 的 invokeResult 会把 reject 包成 {success:false,error}。
type CmdResult<T> = Result<T, String>;

#[tauri::command]
fn db_exec(state: tauri::State<'_, AppState>, sql: String) -> CmdResult<bool> {
    state.db.lock().map_err(|e| e.to_string())?.exec(&sql)
}

#[tauri::command]
fn db_query(state: tauri::State<'_, AppState>, sql: String, params: Option<Value>) -> CmdResult<Value> {
    state.db.lock().map_err(|e| e.to_string())?.query(&sql, params.as_ref().unwrap_or(&Value::Array(vec![])))
}

#[tauri::command]
fn db_execute(state: tauri::State<'_, AppState>, sql: String, params: Option<Value>) -> CmdResult<i64> {
    state.db.lock().map_err(|e| e.to_string())?.execute(&sql, params.as_ref().unwrap_or(&Value::Array(vec![])))
}

#[tauri::command]
fn db_find(state: tauri::State<'_, AppState>, table: String, conditions: Option<Value>) -> CmdResult<Value> {
    state.db.lock().map_err(|e| e.to_string())?.find(&table, conditions.as_ref().unwrap_or(&json!({})))
}

#[tauri::command]
fn db_create(state: tauri::State<'_, AppState>, table: String, data: Value) -> CmdResult<bool> {
    state.db.lock().map_err(|e| e.to_string())?.create(&table, &data)
}

#[tauri::command]
#[allow(non_snake_case)]
fn db_createMany(state: tauri::State<'_, AppState>, table: String, rows: Value) -> CmdResult<i64> {
    state.db.lock().map_err(|e| e.to_string())?.create_many(&table, &rows)
}

#[tauri::command]
fn db_update(state: tauri::State<'_, AppState>, table: String, conditions: Value, data: Value) -> CmdResult<bool> {
    state.db.lock().map_err(|e| e.to_string())?.update(&table, &conditions, &data)
}

#[tauri::command]
fn db_upsert(state: tauri::State<'_, AppState>, table: String, conditions: Value, data: Value) -> CmdResult<bool> {
    state.db.lock().map_err(|e| e.to_string())?.upsert(&table, &conditions, &data)
}

#[tauri::command]
fn db_delete(state: tauri::State<'_, AppState>, table: String, conditions: Value) -> CmdResult<i64> {
    state.db.lock().map_err(|e| e.to_string())?.delete(&table, &conditions)
}

#[tauri::command]
#[allow(non_snake_case)]
fn app_getVersion() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
#[allow(non_snake_case)]
fn app_getPathMaterial(app: tauri::AppHandle) -> CmdResult<Value> {
    let user_data = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    let home = app
        .path()
        .home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let downloads = app
        .path()
        .download_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| home.clone());
    Ok(json!({ "userData": user_data, "home": home, "downloads": downloads }))
}

#[tauri::command]
#[allow(non_snake_case)]
fn app_openExternal(_app: tauri::AppHandle, url: String) -> CmdResult<()> {
    tauri_plugin_opener::open_url(&url, None::<&str>)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// 运行时把本地路径加入 asset 协议白名单。目录按递归放行（扫描/导入按目录授权），文件按单文件放行。
#[tauri::command]
#[allow(non_snake_case)]
fn app_allowAssetPaths(app: tauri::AppHandle, paths: Vec<String>) -> CmdResult<bool> {
    for p in &paths {
        let path = std::path::Path::new(p);
        let result = if path.is_dir() {
            app.asset_protocol_scope().allow_directory(path, true)
        } else {
            app.asset_protocol_scope().allow_file(path)
        };
        result.map_err(|e| format!("授权本地文件失败: {}", e))?;
    }
    Ok(true)
}

// ============================================================
// 插件宿主：契约占位
// 1:1 渲染端在 boot() 的 initBeforeUi 里就要调用 plugin:list，
// 少注册任何一条都会让 render() 永远不执行。这里先把 14 条通道
// 全量注册并给出「无插件」的安全返回，待 Rust 宿主落地后逐条替换。
// 注意 plugin:invoke 的返回值必须是 {success,error} 对象——渲染端
// lib/plugin.ts::pluginInvoke 会先按 Result 解包，Rpc Err 会直接抛出。
// ============================================================

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_invoke(namespace: String, method: String, params: Option<Value>) -> CmdResult<Value> {
    let _ = (namespace, method, params);
    Ok(json!({ "success": false, "error": "插件宿主尚未在 Rust 侧实现" }))
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_list() -> CmdResult<Vec<Value>> {
    Ok(vec![])
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_dir(app: tauri::AppHandle) -> CmdResult<String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("plugins");
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_contributions() -> CmdResult<Value> {
    Ok(json!({ "commands": [], "menus": [], "views": [] }))
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_commandMap() -> CmdResult<Value> {
    Ok(json!({}))
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_setEnabled(_pluginId: String, _enabled: bool) -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_uninstall(_pluginId: String) -> CmdResult<Value> {
    Ok(json!({ "success": true }))
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_setCommandEnabled(_pluginId: String, _command: String, _enabled: bool) -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_setProviderEnabled(
    _providerPluginId: String,
    _targetPluginId: String,
    _command: String,
    _enabled: bool,
) -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_activateStartupPlugins() -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_viewMessage(
    _pluginId: String,
    _viewId: String,
    _msg: Value,
) -> CmdResult<Option<Value>> {
    Ok(None)
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_viewReply(_id: String, _reply: Value) -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_hostEvent(_pluginId: String, _action: String, _payload: Value) -> CmdResult<()> {
    Ok(())
}

#[tauri::command]
#[allow(non_snake_case)]
fn plugin_sdk_invoke_reply(_payload: Value) -> CmdResult<()> {
    Ok(())
}

/// 隐藏主窗（LightPlayer ipc/window.ts mainWindow:hide）。
#[tauri::command]
#[allow(non_snake_case)]
fn mainWindow_hide(app: tauri::AppHandle) -> CmdResult<bool> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    window.hide().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 渲染端日志转发到 Rust 控制台（阶段1最小实现）。
#[tauri::command]
fn log_forward(level: String, message: String) {
    match level.as_str() {
        "error" => eprintln!("[renderer] {}", message),
        "warn" => eprintln!("[renderer] {}", message),
        _ => println!("[renderer] {}", message),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(hotkey::HotkeyRegistry::default())
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(hotkey::plugin())
        .on_window_event(tray::handle_window_event)
        .setup(|app| {
            let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let db = Db::open(&dir.join("leafy.db"))?;
            app.manage(AppState { db: Mutex::new(db) });
            tray::init(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db_exec,
            db_query,
            db_execute,
            db_find,
            db_create,
            db_createMany,
            db_update,
            db_upsert,
            db_delete,
            app_getVersion,
            app_getPathMaterial,
            app_openExternal,
            app_allowAssetPaths,
            plugin_invoke,
            plugin_list,
            plugin_dir,
            plugin_contributions,
            plugin_commandMap,
            plugin_setEnabled,
            plugin_uninstall,
            plugin_setCommandEnabled,
            plugin_setProviderEnabled,
            plugin_activateStartupPlugins,
            plugin_viewMessage,
            plugin_viewReply,
            plugin_hostEvent,
            plugin_sdk_invoke_reply,
            log_forward,
            audio::audio_parseAudioMetadata,
            audio::audio_extractCover,
            audio::audio_embedTags,
            file::file_exists,
            file::file_existsMany,
            file::file_access,
            file::file_read,
            file::file_write,
            file::file_create,
            file::file_delete,
            file::file_ensureDir,
            file::file_copy,
            file::file_move,
            file::file_listDir,
            file::file_getInfo,
            file::file_deleteDirectory,
            file::file_selectDirectory,
            file::file_selectFile,
            file::file_selectFiles,
            file::file_openDirInExplorer,
            file::file_showItemInFolder,
            window::mainWindow_close,
            mainWindow_hide,
            window::mainWindow_minimize,
            window::mainWindow_toggleShow,
            window::mainWindow_setWindowSize,
            window::mainWindow_openDevTools,
            settings::settings_get,
            settings::settings_set,
            hotkey::hotkey_register,
            hotkey::hotkey_isRegistered,
            hotkey::hotkey_unregisterAll,
            hotkey::hotkey_enableMediaKeys,
            hotkey::hotkey_disableMediaKeys,
            hotkey::hotkey_isMediaKeysRegistered,
            topic::topic_publish,
            lyric_window::mainWindow_toggleLyric,
            lyric_window::mainWindow_closeLyric,
            lyric_window::mainWindow_show,
            lyric_window::desktopLyricWindow_setMouseThrough,
            lyric_window::desktopLyricWindow_setHotZone,
            lyric_window::desktopLyricWindow_startDrag,
            lyric_window::desktopLyricWindow_startResize,
            lyric_window::desktopLyricWindow_stopResize,
            lyric_window::desktopLyricWindow_isCursorInWindow,
            lyric_window::desktopLyricWindow_setDraggable,
            lyric_window::desktopLyricWindow_startMove,
            lyric_window::desktopLyricWindow_stopMove,
            tray::tray_updateState,
            tray::trayMenuWindow_getState,
            tray::trayMenuWindow_hide,
            tray::tray_lyricImage,
            tray::app_quit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Leafy");
}
