mod audio;
mod db;
mod download;
mod file;
mod hotkey;
mod lyric_window;
mod node_runtime;
mod plugin_host;
mod plugin_storage;
mod settings;
mod topic;
mod tray;
mod updater;
mod window;

use db::Db;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

pub struct AppState {
    pub db: Mutex<Db>,
}

/// 把内部 Result<T, String> 转给前端：成功直接返回值，失败作为 Err 由 Tauri 转成 reject。
/// shim 的 invokeResult 会把 reject 包成 {success:false,error}。
type CmdResult<T> = Result<T, String>;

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
fn db_delete(state: tauri::State<'_, AppState>, table: String, conditions: Value) -> CmdResult<i64> {
    state.db.lock().map_err(|e| e.to_string())?.delete(&table, &conditions)
}

/// 应用版本号。真相在 `package.json`（tauri.conf.json 的 `version` 指向它），
/// 所以这里读 Tauri 解析后的 `package_info()`，而不是 `CARGO_PKG_VERSION`
/// —— 后者是 Cargo.toml 的 crate 版本，改成单一来源后它不再参与应用版本。
#[tauri::command]
#[allow(non_snake_case)]
fn app_getVersion(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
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

/// 全应用统一日志：落到 `<app_data>/logs/YYYY-MM-DD.log`，
/// 格式 `[HH:mm:ss.ms] [level] [source] message`。渲染端与插件进程共用，
/// 这样插件日志不会散落在另一个文件里。debug 构建同时打 stderr（终端可见）。
///
/// 打包后的 Windows 是 GUI 子系统，没有控制台可看 —— 只打 stdout 等于不落日志。
/// 任何一步失败都静默返回：日志不能反过来影响主流程。
pub(crate) fn append_log(app_data: &std::path::Path, level: &str, source: &str, message: &str) {
    use std::io::Write;

    let dir = app_data.join("logs");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }

    let now = chrono::Local::now();
    let file = dir.join(format!("{}.log", now.format("%Y-%m-%d")));
    let line = format!(
        "[{}] [{}] [{}] {}\n",
        now.format("%H:%M:%S%.3f"),
        level,
        source,
        message
    );
    #[cfg(debug_assertions)]
    eprintln!("{}", line.trim_end());

    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
    {
        let _ = f.write_all(line.as_bytes());
    }
}

/// 渲染端日志：经 IPC 转给统一日志（source=Renderer）
#[tauri::command]
fn log_forward(app: tauri::AppHandle, level: String, message: String) {
    if let Ok(dir) = app.path().app_data_dir() {
        append_log(&dir, &level, "Renderer", &message);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(hotkey::HotkeyRegistry::default())
        // 插件进程句柄：只存 pid/port/token 等进程态，不存任何插件数据
        .manage(plugin_host::PluginHostState::default())
        // 下载任务表：只管在途搬运，队列与记录在渲染端
        .manage(download::Downloads::default())
        // 更新状态机：真相在主进程，渲染端只读快照
        .manage(updater::UpdaterState::default())
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(hotkey::plugin())
        .on_window_event(tray::handle_window_event)
        .setup(|app| {
            let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let db = Db::open(&dir.join("leafy.db"))?;
            app.manage(AppState { db: Mutex::new(db) });
            // 主窗位置记忆：DB 就绪后、托盘建好前还原
            window::restore_bounds(app.handle());
            // 重启回来显式显现主窗（见 window::show_main）
            window::show_main(app.handle());
            window::disable_default_context_menus(app.handle());
            tray::init(app.handle())?;
            // 插件推送 → 主窗的 emit 出口
            let push_app = app.handle().clone();
            plugin_host::install(app.handle(), Box::new(move |id, method, params| {
                let Some(_) = push_app.get_webview_window("main") else {
                    return Err("主窗口不存在".to_string());
                };
                push_app
                    .emit_to(
                        tauri::EventTarget::webview_window("main"),
                        plugin_host::PUSH_EVENT,
                        json!({ "id": id, "method": method, "params": params }),
                    )
                    .map_err(|e| e.to_string())
            }));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db_query,
            db_execute,
            db_find,
            db_create,
            db_createMany,
            db_update,
            db_delete,
            app_getVersion,
            app_getPathMaterial,
            app_openExternal,
            app_allowAssetPaths,
            // 插件业务统一经管家转发（不解析载荷）
            plugin_host::pluginHost_call,
            plugin_host::pluginHost_ack,
            plugin_storage::pluginStorage_seed,
            download::download_start,
            download::download_control,
            download::download_status,
            download::download_forget,
            download::download_image,
            log_forward,
            audio::audio_parseAudioMetadata,
            audio::audio_extractCover,
            audio::audio_embedTags,
            file::file_exists,
            file::file_existsMany,
            file::file_access,
            file::file_read,
            file::file_write,
            file::file_delete,
            file::file_ensureDir,
            file::file_copy,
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
            window::mainWindow_setTitle,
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
            lyric_window::desktopLyricWindow_isCursorInWindow,
            lyric_window::desktopLyricWindow_setDraggable,
            lyric_window::desktopLyricWindow_startMove,
            lyric_window::desktopLyricWindow_stopMove,
            tray::tray_updateState,
            tray::trayMenuWindow_getState,
            tray::trayMenuWindow_hide,
            tray::tray_lyricImage,
            tray::app_quit,
            tray::app_quitNow,
            tray::app_restart,
            updater::update_check,
            updater::update_download,
            updater::update_install,
            updater::update_getState,
            updater::update_getChangelog,
        ])
        .build(tauri::generate_context!())
        .expect("error while building leafy")
        .run(|handle, event| {
            // 应用退出：插件进程必须跟着走，否则会留下孤儿 node.exe
            if let tauri::RunEvent::Exit = event {
                plugin_host::shutdown(handle);
            }
        });
}
