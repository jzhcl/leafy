//! 桌面歌词窗：惰性创建、关闭即销毁。
//!
//! 歌词窗是个透明无边框浮层，内容全部靠主窗推送（见 features/desktopLyric/useLyricSync），
//! 这里只负责窗口本身的生与死、位置记忆，以及渲染端发来的窗口级命令。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow,
           WebviewWindowBuilder, WindowEvent};
use tauri_runtime::ResizeDirection;
use tauri_plugin_store::StoreExt;

use crate::CmdResult;

const LABEL: &str = "lyric";
const MAIN_LABEL: &str = "main";
/// 位置与尺寸的持久化键（settings.json），单位是物理像素。
const BOUNDS_KEY: &str = "desktopLyricWindow.bounds";
/// 开 / 关状态事件，与渲染端 `LP_EVENT['DESKTOP_LYRIC.STATE']` 对齐。
const STATE_EVENT: &str = "desktopLyricWindow:state";
/// 穿透态唤醒事件，与渲染端 `LP_EVENT['DESKTOP_LYRIC.HOT_ENTER']` 对齐。
const HOT_ENTER_EVENT: &str = "desktopLyricWindow:hotEnter";
/// 穿透态的光标轮询间隔。太大会让「指针回到歌词上」的唤醒有明显迟滞。
const HOT_POLL_INTERVAL_MS: u64 = 60;

/// 首次打开（或读不到记忆）时的尺寸，逻辑像素。
const DEFAULT_WIDTH: f64 = 1000.0;
const DEFAULT_HEIGHT: f64 = 300.0;
/// 默认位置离工作区底边的距离，逻辑像素。
const DEFAULT_BOTTOM_GAP: f64 = 120.0;

/// 位置与尺寸记忆。
///
/// 存物理像素：`outer_position` / `outer_size` 在 Windows 上就是物理值，
/// 同一块屏上按原值还原是精确的。`scale_factor` 一起存是为了换 DPI 环境时
/// 能换回「同样的逻辑矩形」，否则 100% ↔ 150% 之间来回切会越偏越小 / 越大。
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
}

fn read_bounds(app: &AppHandle) -> Option<Bounds> {
    let store = app.store("settings.json").ok()?;
    let value = store.get(BOUNDS_KEY)?;
    serde_json::from_value(value).ok()
}

/// 把当前窗口矩形写回 settings.json。
///
/// 必须在销毁前调用 —— 窗口没了就没有 `outer_position` 可读了。
fn save_bounds(app: &AppHandle, window: &WebviewWindow) -> CmdResult<()> {
    let scale_factor = window.scale_factor().map_err(|e| e.to_string())?;
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;

    let store = app.store("settings.json").map_err(|e| e.to_string())?;
    let bounds = Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        scale_factor,
    };
    store.set(BOUNDS_KEY, serde_json::to_value(bounds).map_err(|e| e.to_string())?);
    store.save().map_err(|e| e.to_string())?;
    Ok(())
}

/// 没有记忆时的落点：工作区宽度居中、贴底 120px。
///
/// 建窗参数与 `position` 都吃逻辑像素，所以先把工作区从物理换算回逻辑。
fn default_position(app: &AppHandle) -> (f64, f64) {
    let monitor = app.primary_monitor().ok().flatten();
    let scale_factor = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let area = monitor.map(|m| {
        let rect = m.work_area();
        (
            rect.position.x as f64,
            rect.position.y as f64,
            rect.size.width as f64,
            rect.size.height as f64,
        )
    });

    let (left, top, width, height) = area.unwrap_or((0.0, 0.0, 1920.0, 1080.0));
    let (left, top, width, height) = (
        left / scale_factor,
        top / scale_factor,
        width / scale_factor,
        height / scale_factor,
    );

    let x = left + (width - DEFAULT_WIDTH) / 2.0;
    let y = top + height - DEFAULT_HEIGHT - DEFAULT_BOTTOM_GAP;
    (x, y)
}

/// 建窗用的逻辑矩形：有记忆按记忆还原，没有则用默认落点 + 默认尺寸。
fn resolve_bounds(app: &AppHandle) -> (f64, f64, f64, f64) {
    if let Some(b) = read_bounds(app) {
        let scale_factor = if b.scale_factor > 0.0 { b.scale_factor } else { 1.0 };
        return (
            b.x as f64 / scale_factor,
            b.y as f64 / scale_factor,
            b.width as f64 / scale_factor,
            b.height as f64 / scale_factor,
        );
    }

    let (x, y) = default_position(app);
    (x, y, DEFAULT_WIDTH, DEFAULT_HEIGHT)
}

/// 建歌词窗并把它的生命周期挂上。
///
/// Windows / WebView2 上不能在同步 command 里调 `WebviewWindowBuilder::build()`
/// （在消息循环线程上建 WebView2 会死锁，WebView2 issue #583），
/// 所以调用方 `mainWindow_toggleLyric` 必须是 `async fn`。
async fn create_lyric_window(app: &AppHandle) -> CmdResult<()> {
    let (x, y, width, height) = resolve_bounds(app);

    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("lyric.html".into()))
        .title("桌面歌词")
        .inner_size(width, height)
        .min_inner_size(200.0, 80.0)
        .position(x, y)
        // transparent 只能建窗时给，运行时没有 set_transparent。
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(true)
        .build()
        .map_err(|e| format!("创建桌面歌词窗失败: {}", e))?;

    // 系统侧关闭（Alt+F4 / 任务栏关闭）不经过渲染端，得在这里把穿透轮询、
    // 位置记忆和状态收尾。命令侧的关闭走 destroy()，不触发 CloseRequested，
    // 两条路径不会重复上报。
    let event_app = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { .. } = event {
            stop_hot_poll();
            if let Some(win) = event_app.get_webview_window(LABEL) {
                if let Err(e) = save_bounds(&event_app, &win) {
                    eprintln!("[lyric] 保存窗口位置失败: {}", e);
                }
            }
            let _ = event_app.emit(STATE_EVENT, false);
        }
    });

    Ok(())
}

/// 关窗的唯一实现：先停轮询、再落盘、最后销毁并通知主窗。
fn destroy_lyric_window(app: &AppHandle, window: &WebviewWindow) -> CmdResult<()> {
    stop_hot_poll();
    save_bounds(app, window)?;
    window.destroy().map_err(|e| format!("关闭桌面歌词窗失败: {}", e))?;
    app.emit(STATE_EVENT, false).map_err(|e| e.to_string())?;
    Ok(())
}

/// 开 / 关歌词窗，返回操作后的可见状态。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn mainWindow_toggleLyric(app: AppHandle) -> CmdResult<bool> {
    if let Some(window) = app.get_webview_window(LABEL) {
        destroy_lyric_window(&app, &window)?;
        return Ok(false);
    }

    create_lyric_window(&app).await?;
    app.emit(STATE_EVENT, true).map_err(|e| e.to_string())?;
    Ok(true)
}

/// 关闭歌词窗；本来就没开时返回 false，不报错。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn mainWindow_closeLyric(app: AppHandle) -> CmdResult<bool> {
    match app.get_webview_window(LABEL) {
        Some(window) => {
            destroy_lyric_window(&app, &window)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 显示并聚焦主窗（歌词窗工具栏的「显示主窗口」）。
#[tauri::command]
#[allow(non_snake_case)]
pub fn mainWindow_show(app: AppHandle) -> CmdResult<bool> {
    let window = app
        .get_webview_window(MAIN_LABEL)
        .ok_or_else(|| "主窗口不存在".to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 歌词热区：渲染端上报的「指针落在其上就该唤醒窗口」的矩形，
/// 逻辑像素、相对窗口客户区左上角（歌词行 + 锁定时的工具栏）。
#[derive(Serialize, Deserialize, Clone, Copy)]
pub(crate) struct HotRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// 穿透态唤醒轮询器 + 当前热区。
///
/// Tauri 的 `set_ignore_cursor_events(true)` 在 Windows 上就是给窗口加
/// `WS_EX_TRANSPARENT | WS_EX_LAYERED`，没有 Electron `forward: true` 的
/// 「穿透后仍把 mousemove 转发给页面」语义 —— 一旦穿透，渲染端就再也收不到
/// 鼠标事件，靠页面事件自动恢复的链路会永久失效。这里的轮询就是补 forward：
/// 穿透期间采样光标，落回热区就解除穿透并广播 `hotEnter`，把控制权交回渲染端。
struct HotZone {
    rects: Mutex<Vec<HotRect>>,
    stop_flag: Mutex<Option<Arc<AtomicBool>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

static HOT_ZONE: OnceLock<HotZone> = OnceLock::new();

fn hot_zone() -> &'static HotZone {
    HOT_ZONE.get_or_init(|| HotZone {
        rects: Mutex::new(Vec::new()),
        stop_flag: Mutex::new(None),
        handle: Mutex::new(None),
    })
}

/// 起穿透轮询。先收掉旧线程（命中唤醒后线程自退但句柄残留，
/// 不收的话这里会被「已在跑」的假象卡住，唤醒只生效一次）。
fn start_hot_poll(app: AppHandle) {
    stop_hot_poll();

    let zone = hot_zone();
    let mut handle = zone.handle.lock().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    *zone.stop_flag.lock().unwrap() = Some(stop.clone());
    println!("[lyric] 穿透轮询启动");
    *handle = Some(thread::spawn(move || {
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            thread::sleep(Duration::from_millis(HOT_POLL_INTERVAL_MS));
            if stop.load(Ordering::Relaxed) {
                break;
            }
            // 歌词窗没了（关闭即销毁）：轮询失去意义，线程自收
            let Some(window) = app.get_webview_window(LABEL) else {
                break;
            };
            let Ok(cursor) = app.cursor_position() else {
                continue;
            };
            let Ok(origin) = window.inner_position() else {
                continue;
            };
            let Ok(scale) = window.scale_factor() else {
                continue;
            };
            let rects = zone.rects.lock().unwrap().clone();
            let hit = rects.iter().any(|r| {
                let x = origin.x as f64 + r.x * scale;
                let y = origin.y as f64 + r.y * scale;
                cursor.x >= x
                    && cursor.x <= x + r.width * scale
                    && cursor.y >= y
                    && cursor.y <= y + r.height * scale
            });
            if hit {
                println!("[lyric] 光标回到热区，解除穿透");
                let _ = window.set_ignore_cursor_events(false);
                let _ = app.emit_to(EventTarget::webview_window(LABEL), HOT_ENTER_EVENT, true);
                break;
            }
        }
        println!("[lyric] 穿透轮询退出");
        // 线程自退（命中唤醒 / 窗口没了）也要清句柄，否则下次 start 误判为已在跑。
        // 注意不能在 stop_hot_poll 持锁 join 时清 —— 它先 take 再 join，无死锁。
        *hot_zone().handle.lock().unwrap() = None;
    }));
}

fn stop_hot_poll() {
    let zone = hot_zone();
    if let Some(stop) = zone.stop_flag.lock().unwrap().clone() {
        stop.store(true, Ordering::Relaxed);
    }
    // 先 take 出来再 join：线程退出前会回来抢 handle 锁自清句柄，
    // 持锁 join 会跟它互等，死锁。
    let handle = zone.handle.lock().unwrap().take();
    if let Some(handle) = handle {
        let _ = handle.join();
    }
}

/// 鼠标穿透开关：真正生效，恢复靠 `start_hot_poll` 的光标轮询（见 HotZone 注释）。
///
/// 每次切换打一条控制台日志：状态机探针（.verify/lyric）靠它断言穿透序列。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_setMouseThrough(app: AppHandle, through: bool) -> CmdResult<bool> {
    println!("[lyric] 鼠标穿透: {}", through);
    if through {
        if let Some(window) = app.get_webview_window(LABEL) {
            window
                .set_ignore_cursor_events(true)
                .map_err(|e| format!("设置鼠标穿透失败: {}", e))?;
        }
        start_hot_poll(app);
    } else {
        stop_hot_poll();
        if let Some(window) = app.get_webview_window(LABEL) {
            window
                .set_ignore_cursor_events(false)
                .map_err(|e| format!("取消鼠标穿透失败: {}", e))?;
        }
    }
    Ok(true)
}

/// 更新穿透态的唤醒热区（渲染端在布局 / 锁定态变化时上报）。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_setHotZone(_app: AppHandle, rects: Vec<HotRect>) -> CmdResult<bool> {
    *hot_zone().rects.lock().unwrap() = rects;
    Ok(true)
}

/// 光标当前是否落在歌词窗矩形内（物理像素）。
///
/// 渲染端在 `mouseleave` 落地前用它求证：WebView2 在穿透解除、悬停状态重建时
/// 会补发一条合成的 mouseleave（光标明明还在窗内），不滤掉的话窗口会在
/// 「唤醒 → 合成离开 → 再穿透 → 再唤醒」里无限振荡。真离开（光标真出了窗口
/// 矩形）才放行。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_isCursorInWindow(app: AppHandle) -> CmdResult<bool> {
    let Some(window) = app.get_webview_window(LABEL) else {
        return Ok(false);
    };
    let Ok(cursor) = app.cursor_position() else {
        return Ok(false);
    };
    let Ok(pos) = window.outer_position() else {
        return Ok(false);
    };
    let Ok(size) = window.outer_size() else {
        return Ok(false);
    };
    // PhysicalPosition 是 i32、PhysicalSize 是 u32，先统一到 i32 再比较
    Ok(cursor.x >= pos.x as f64
        && cursor.x <= (pos.x + size.width as i32) as f64
        && cursor.y >= pos.y as f64
        && cursor.y <= (pos.y + size.height as i32) as f64)
}

/// 开始拖动歌词窗（渲染端在歌词区按下时调用）。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_startDrag(app: AppHandle) -> CmdResult<bool> {
    let window = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "桌面歌词窗未打开".to_string())?;
    window.start_dragging().map_err(|e| e.to_string())?;
    Ok(true)
}

fn runtime_resize_direction(direction: &str) -> CmdResult<ResizeDirection> {
    Ok(match direction {
        "n" => ResizeDirection::North,
        "ne" => ResizeDirection::NorthEast,
        "e" => ResizeDirection::East,
        "se" => ResizeDirection::SouthEast,
        "s" => ResizeDirection::South,
        "sw" => ResizeDirection::SouthWest,
        "w" => ResizeDirection::West,
        "nw" => ResizeDirection::NorthWest,
        other => return Err(format!("未知缩放方向: {}", other)),
    })
}

/// 进入缩放：按方向交给系统接管拖拽。
///
/// `WebviewWindow` 没暴露 `start_resize_dragging`（只有 `Window` 上有），
/// 而 `Manager::get_window` 被 `unstable` feature 门控，不能为了这一个方法打开它。
/// 走 `AsRef<Webview>` 拿宿主 `Window`：`Webview::window()` 是稳定 API。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_startResize(app: AppHandle, direction: String) -> CmdResult<bool> {
    let direction = runtime_resize_direction(&direction)?;
    let window = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "桌面歌词窗未打开".to_string())?;
    let webview: &tauri::Webview = window.as_ref();
    webview
        .window()
        .start_resize_dragging(direction)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 退出缩放：系统接管后松手即结束，渲染端只把契约走完整。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_stopResize(_app: AppHandle) -> CmdResult<bool> {
    Ok(true)
}

// ============================================================
// LightPlayer 原生通道别名
// 1:1 复制的渲染端调用 setDraggable / startMove / stopMove，
// 而不是 Tauri 适配版的 setHotZone / startDrag。这里按原语义补齐。
// ============================================================

/// 拖拽总开关（对齐 Electron setLyricWindowDraggable）。
/// 关掉后 startMove / startDrag 都拒绝起手，工具栏 hover 时用它抢走拖拽。
static DRAG_ENABLED: AtomicBool = AtomicBool::new(true);

#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_setDraggable(_app: AppHandle, enabled: bool) -> CmdResult<bool> {
    DRAG_ENABLED.store(enabled, Ordering::Relaxed);
    Ok(true)
}

/// 渲染端驱动的拖拽起点（仅 macOS 发；对齐 Electron startLyricMove）。
/// Tauri 下交给系统原生 start_dragging，松手自动结束。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_startMove(app: AppHandle) -> CmdResult<bool> {
    if !DRAG_ENABLED.load(Ordering::Relaxed) {
        return Ok(false);
    }
    let window = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "桌面歌词窗未打开".to_string())?;
    window.start_dragging().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 拖拽终点（对齐 Electron stopLyricMove）。系统接管拖拽后松手即结束，
/// 这里只把契约走完整，与 stopResize 同理。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_stopMove(_app: AppHandle) -> CmdResult<bool> {
    Ok(true)
}
