//! 系统托盘：图标、托盘菜单窗与状态推送。
//!
//! 主窗把播放状态按 20ms 防抖推过来（`tray:updateState`），这里合并成完整快照，
//! 一份存起来给菜单窗拉取，一份顺手刷成图标 tooltip，变化时再按 topic 推给菜单窗。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Position, Rect, Size, WebviewUrl,
    WebviewWindowBuilder, Window, WindowEvent,
};

use crate::{settings, topic, CmdResult};

/// 托盘图标 id，同时用于后续取回图标改 tooltip。
const TRAY_ID: &str = "main";
const MAIN_LABEL: &str = "main";
const MENU_LABEL: &str = "tray-menu";
const LYRIC_LABEL: &str = "lyric";
/// 菜单窗订阅的 topic 与通道，与 `shared/topic.ts` 对齐。
const MENU_TOPIC: &str = "trayMenuWindow";
const STATE_CHANNEL: &str = "trayMenuStateChanged";
/// 关窗到托盘的设置键（main_settings 表）。
const CLOSE_TO_TRAY_KEY: &str = "window.closeToTray";
/// 请求退出事件：渲染端收到后决定「直接退」还是「先确认未完成的下载」。
const QUIT_REQUESTED_EVENT: &str = "app:quitRequested";

/// 菜单窗尺寸（逻辑像素）= 卡片 200×209：窗口与内容同尺寸，卡片底边就是窗口底边，
/// 不再留透明底边造成「菜单与托盘之间空一截」。
const MENU_WIDTH: f64 = 200.0;
const MENU_HEIGHT: f64 = 209.0;
/// 菜单与图标、与屏幕工作区边缘的间距（逻辑像素）。
const ICON_GAP: f64 = 4.0;
const EDGE_GAP: f64 = 4.0;

/// 托盘菜单的状态快照，字段与 `LP.TrayMenuState` 一一对应。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuState {
    is_playing: bool,
    song_title: String,
    singer: String,
    is_liked: bool,
    play_mode: String,
    volume: f64,
    /// 由 `lyric` 窗口是否存活现算，不接受外部推送。
    lyric_visible: bool,
}

impl Default for TrayMenuState {
    fn default() -> Self {
        Self {
            is_playing: false,
            song_title: String::new(),
            singer: String::new(),
            is_liked: false,
            play_mode: "loop".to_string(),
            volume: 0.7,
            lyric_visible: false,
        }
    }
}

/// 主窗推来的部分字段：只覆盖 `Some` 的那几项。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrayPatch {
    is_playing: Option<bool>,
    song_title: Option<String>,
    singer: Option<String>,
    is_liked: Option<bool>,
    play_mode: Option<String>,
    volume: Option<f64>,
}

/// 托盘状态托管在 App 上，由 [`init`] 建好。
#[derive(Default)]
pub struct TrayState(Mutex<TrayMenuState>);

/// 建托盘图标并托管状态，在 `setup` 里调用一次。
pub fn init(app: &AppHandle) -> CmdResult<()> {
    app.manage(TrayState::default());

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("暂无播放")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            let TrayIconEvent::Click {
                rect,
                button,
                button_state: MouseButtonState::Up,
                ..
            } = event
            else {
                return;
            };

            let app = tray.app_handle().clone();
            match button {
                MouseButton::Left => toggle_main_window(&app),
                MouseButton::Right => show_menu_window(&app, rect),
                _ => {}
            }
        });

    // 图标来自 bundle.icon 编译期嵌入的默认窗口图标，dev 与打包后走同一份。
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder
        .build(app)
        .map_err(|e| format!("创建托盘图标失败: {}", e))?;

    Ok(())
}

/// 菜单窗最近一次 show 的时刻（Unix 毫秒）。
///
/// 首次懒建窗显示时，系统会先补一条 `Focused(false)`（建窗/聚焦时序的杂音）。
/// 若见失焦就收起，首次右键刷出来的窗会被自己立刻藏掉 —— 表现为「要右键两次才显示」。
/// 刚 show 的极短时间内忽略失焦，之后才按正常「点别处收起」处理。
static MENU_SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);
const MENU_FOCUS_GRACE_MS: u64 = 250;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 窗口级事件：托盘菜单失焦收起、主窗关窗到托盘。
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    match event {
        WindowEvent::Focused(false) if window.label() == MENU_LABEL => {
            if now_ms().saturating_sub(MENU_SHOWN_AT_MS.load(Ordering::Relaxed))
                < MENU_FOCUS_GRACE_MS
            {
                return;
            }
            let _ = window.hide();
        }
        WindowEvent::CloseRequested { api, .. } if window.label() == MAIN_LABEL => {
            // 两种分支都要拦：关窗的去向由下面决定，不能先让窗口销毁 ——
            // 渲染端要靠还活着的 webview 弹「仍有下载任务」的确认框。
            api.prevent_close();
            // 位置记忆：此刻窗口还活着、矩形可读；收进托盘后若进程被强杀也已保住。
            crate::window::save_bounds(window.app_handle());
            if close_to_tray(window.app_handle()) {
                let _ = window.hide();
            } else {
                // 关窗即退出，但仍要走确认：直接 exit(0) 会静默取消所有在途下载。
                request_quit(window.app_handle());
            }
        }
        _ => {}
    }
}

/// 合并主窗推来的部分状态，刷新 tooltip 并推给菜单窗。
#[tauri::command]
#[allow(non_snake_case)]
pub fn tray_updateState(app: AppHandle, patch: Value) -> CmdResult<bool> {
    let patch: TrayPatch =
        serde_json::from_value(patch).map_err(|e| format!("托盘状态格式错误: {}", e))?;

    let state = {
        let holder = app.state::<TrayState>();
        let mut state = holder
            .0
            .lock()
            .map_err(|_| "托盘状态已损坏".to_string())?;

        if let Some(v) = patch.is_playing {
            state.is_playing = v;
        }
        if let Some(v) = patch.song_title {
            state.song_title = v;
        }
        if let Some(v) = patch.singer {
            state.singer = v;
        }
        if let Some(v) = patch.is_liked {
            state.is_liked = v;
        }
        if let Some(v) = patch.play_mode {
            state.play_mode = v;
        }
        if let Some(v) = patch.volume {
            state.volume = v;
        }
        state.lyric_visible = app.get_webview_window(LYRIC_LABEL).is_some();

        state.clone()
    };

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_of(&state)));
    }
    publish(&app, &state);

    Ok(true)
}

/// 菜单窗的完整状态快照。窗没开也能取，拉取失败不会让渲染端拿到 null。
#[tauri::command]
#[allow(non_snake_case)]
pub fn trayMenuWindow_getState(app: AppHandle) -> Value {
    let state = app
        .state::<TrayState>()
        .0
        .lock()
        .map(|state| state.clone())
        .unwrap_or_default();

    serde_json::to_value(state).unwrap_or(Value::Null)
}

/// 收起菜单窗；本来就没开时返回 false，不报错。
#[tauri::command]
#[allow(non_snake_case)]
pub fn trayMenuWindow_hide(app: AppHandle) -> bool {
    match app.get_webview_window(MENU_LABEL) {
        Some(window) => window.hide().is_ok(),
        None => false,
    }
}

/// 请求退出。
///
/// 真正的确认在渲染端：下载队列归渲染端所有，只有它知道有没有未完成的任务。
/// 这里只发一条 `app:quitRequested`，由渲染端决定「直接退」还是「先弹确认」，
/// 确认后它调 `app_quitNow`。
///
/// 主窗不在（已销毁）时直接退 —— 否则没人接这条事件，应用会退不出去。
#[tauri::command]
pub fn app_quit(app: AppHandle) -> bool {
    request_quit(&app);
    true
}

/// 渲染端确认之后调这条：不再询问，直接退出。
#[tauri::command]
#[allow(non_snake_case)]
pub fn app_quitNow(app: AppHandle) -> bool {
    app.exit(0);
    true
}

/// 重启应用
#[tauri::command]
pub fn app_restart(app: AppHandle) {
    app.request_restart()
}

fn request_quit(app: &AppHandle) {
    match app.get_webview_window(MAIN_LABEL) {
        Some(win) => {
            // emit 失败 = webview 已经不在了（销毁中 / 崩溃），这时不能等渲染端
            if win.emit(QUIT_REQUESTED_EVENT, ()).is_err() {
                app.exit(0);
            }
        }
        None => app.exit(0),
    }
}

fn tooltip_of(state: &TrayMenuState) -> String {
    if state.song_title.is_empty() {
        return "暂无播放".to_string();
    }
    if state.singer.is_empty() {
        return state.song_title.clone();
    }
    format!("{} - {}", state.song_title, state.singer)
}

fn publish(app: &AppHandle, state: &TrayMenuState) {
    if let Ok(value) = serde_json::to_value(state) {
        let _ = topic::publish_to(app, MENU_TOPIC, STATE_CHANNEL, vec![value]);
    }
}

fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_LABEL) else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
    } else {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 关窗是否只收进托盘。
///
/// 默认 `true`：表里还没有这个键（首次启动）时，点 ✕ 应该是「收进托盘」而不是「退出」。
fn close_to_tray(app: &AppHandle) -> bool {
    settings::get_value(app, CLOSE_TO_TRAY_KEY)
        .and_then(|value| value.as_bool())
        .unwrap_or(true)
}

/// 托盘图标矩形是物理像素，按显示器缩放换算成可参与定位的物理矩形。
fn rect_to_physical(rect: &Rect, scale_factor: f64) -> (f64, f64, f64, f64) {
    let (x, y) = match rect.position {
        Position::Physical(position) => (position.x as f64, position.y as f64),
        Position::Logical(position) => (position.x * scale_factor, position.y * scale_factor),
    };
    let (width, height) = match rect.size {
        Size::Physical(size) => (size.width as f64, size.height as f64),
        Size::Logical(size) => (size.width * scale_factor, size.height * scale_factor),
    };
    (x, y, width, height)
}

/// 菜单落点：x 居中对齐图标，优先贴图标上方，放不下翻到下方，最后夹进工作区。
fn menu_position(
    icon_x: f64,
    icon_y: f64,
    icon_width: f64,
    icon_height: f64,
    scale_factor: f64,
    work_area: Option<(f64, f64, f64, f64)>,
) -> (f64, f64) {
    let menu_width = MENU_WIDTH * scale_factor;
    let menu_height = MENU_HEIGHT * scale_factor;
    let icon_gap = ICON_GAP * scale_factor;
    let edge_gap = EDGE_GAP * scale_factor;

    let mut x = icon_x + icon_width / 2.0 - menu_width / 2.0;
    let mut y = icon_y - icon_gap - menu_height;

    if let Some((left, top, width, height)) = work_area {
        if y < top + edge_gap {
            y = icon_y + icon_height + icon_gap;
        }
        let right = left + width;
        let bottom = top + height;
        let max_x = (right - menu_width - edge_gap).max(left + edge_gap);
        let max_y = (bottom - menu_height - edge_gap).max(top + edge_gap);
        x = x.clamp(left + edge_gap, max_x);
        y = y.clamp(top + edge_gap, max_y);
    } else if y < 0.0 {
        y = icon_y + icon_height + icon_gap;
    }

    (x, y)
}

/// 右键：懒建菜单窗，定位到图标旁再显示。
///
/// 建窗不能放在托盘事件回调里直接做 —— 回调跑在主线程，而 WebView2 在消息循环线程上
/// 同步建 webview 会死锁，所以交给后台线程，由 Tauri 把建窗任务派回主线程执行。
fn show_menu_window(app: &AppHandle, rect: Rect) {
    let app = app.clone();
    std::thread::spawn(move || {
        let fallback_scale = app
            .primary_monitor()
            .ok()
            .flatten()
            .map(|monitor| monitor.scale_factor())
            .unwrap_or(1.0);

        let (icon_x, icon_y, icon_width, icon_height) = rect_to_physical(&rect, fallback_scale);
        let center_x = icon_x + icon_width / 2.0;
        let center_y = icon_y + icon_height / 2.0;

        let monitor = app
            .monitor_from_point(center_x, center_y)
            .ok()
            .flatten()
            .or_else(|| app.primary_monitor().ok().flatten());
        let scale_factor = monitor
            .as_ref()
            .map(|monitor| monitor.scale_factor())
            .unwrap_or(fallback_scale);
        let work_area = monitor.as_ref().map(|monitor| {
            let area = monitor.work_area();
            (
                area.position.x as f64,
                area.position.y as f64,
                area.size.width as f64,
                area.size.height as f64,
            )
        });

        let window = match app.get_webview_window(MENU_LABEL) {
            Some(window) => window,
            None => match build_menu_window(&app) {
                Ok(window) => window,
                Err(e) => {
                    eprintln!("[tray] 创建托盘菜单窗失败: {}", e);
                    return;
                }
            },
        };

        let (x, y) = menu_position(
            icon_x,
            icon_y,
            icon_width,
            icon_height,
            scale_factor,
            work_area,
        );
        let _ = window.set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32));
        let _ = window.show();
        let _ = window.set_focus();
        MENU_SHOWN_AT_MS.store(now_ms(), Ordering::Relaxed);
    });
}

fn build_menu_window(app: &AppHandle) -> CmdResult<tauri::WebviewWindow> {
    WebviewWindowBuilder::new(app, MENU_LABEL, WebviewUrl::App("tray-menu.html".into()))
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .visible(false)
        .inner_size(MENU_WIDTH, MENU_HEIGHT)
        // 菜单窗不吃文件拖放：拖进来只会被 WebView 当默认行为，盖住托盘逻辑。
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())
}

// ============================================================
// 菜单栏歌词位图（LightPlayer ipc/tray.ts: tray:lyricImage）
// 仅 macOS 生效：渲染端把歌词画成 PNG data URL，这里解码后贴到
// 独立的菜单栏图标上；Win/Linux 保持 no-op 但仍返回 true。
// ============================================================

static LAST_LYRIC_IMAGE: Mutex<String> = Mutex::new(String::new());
#[cfg(target_os = "macos")]
static LYRIC_TRAY: Mutex<Option<tauri::tray::TrayIcon>> = Mutex::new(None);

#[tauri::command]
#[allow(non_snake_case)]
pub fn tray_lyricImage(_app: AppHandle, dataUrl: Option<String>) -> CmdResult<bool> {
    let next = dataUrl.unwrap_or_default();
    {
        let mut last = LAST_LYRIC_IMAGE.lock().map_err(|e| e.to_string())?;
        if *last == next {
            return Ok(true);
        }
        *last = next.clone();
    }

    #[cfg(target_os = "macos")]
    {
        use tauri::image::Image;
        use tauri::tray::TrayIconBuilder;

        if next.is_empty() {
            // 无歌词：把位图图标换成透明图，等价于从菜单栏摘掉。
            if let Some(tray) = LYRIC_TRAY.lock().map_err(|e| e.to_string())?.take() {
                drop(tray);
            }
            return Ok(true);
        }

        let b64 = next.split(',').nth(1).unwrap_or("");
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64)
            .map_err(|e| format!("解码歌词位图失败: {}", e))?;
        let image = Image::from_bytes_with_format(&bytes, tauri::image::ImageFormat::Png)
            .map_err(|e| format!("加载歌词位图失败: {}", e))?;

        let mut slot = LYRIC_TRAY.lock().map_err(|e| e.to_string())?;
        if let Some(tray) = slot.as_ref() {
            tray.set_icon(Some(image)).map_err(|e| e.to_string())?;
        } else {
            *slot = Some(
                TrayIconBuilder::with_id("lyric-text")
                    .icon(image)
                    .tooltip("歌词")
                    .build(&_app)
                    .map_err(|e| format!("创建歌词菜单栏图标失败: {}", e))?,
            );
        }
    }

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 图标在屏幕上方：菜单贴在图标上方，且水平居中。
    #[test]
    fn menu_sits_above_icon() {
        let (x, y) = menu_position(1000.0, 1040.0, 24.0, 24.0, 1.0, Some((0.0, 0.0, 1920.0, 1080.0)));
        assert_eq!(x, 1000.0 + 12.0 - MENU_WIDTH / 2.0);
        assert_eq!(y, 1040.0 - ICON_GAP - MENU_HEIGHT);
    }

    /// 上方放不下（图标贴近工作区顶边）时翻到下方。
    #[test]
    fn menu_flips_below_when_no_room_above() {
        let (_, y) = menu_position(1000.0, 20.0, 24.0, 24.0, 1.0, Some((0.0, 0.0, 1920.0, 1080.0)));
        assert_eq!(y, 20.0 + 24.0 + ICON_GAP);
    }

    /// 图标贴近右边缘：x 被夹回工作区内，不会溢出屏幕。
    #[test]
    fn menu_clamped_into_work_area() {
        let (x, _) = menu_position(1900.0, 1040.0, 24.0, 24.0, 1.0, Some((0.0, 0.0, 1920.0, 1080.0)));
        assert_eq!(x, 1920.0 - MENU_WIDTH - EDGE_GAP);
    }

    /// 二次缩放：所有间距与菜单尺寸一起放大。
    #[test]
    fn menu_scales_with_dpi() {
        let (x, y) = menu_position(1000.0, 1040.0, 24.0, 24.0, 2.0, None);
        assert_eq!(x, 1000.0 + 12.0 - MENU_WIDTH);
        assert_eq!(y, 1040.0 - 2.0 * ICON_GAP - 2.0 * MENU_HEIGHT);
    }
}
