//! 桌面歌词窗：惰性创建、关闭即销毁。
//!
//! 歌词窗是个透明无边框浮层，内容全部靠主窗推送（见 features/desktopLyric/useLyricSync），
//! 这里只负责窗口本身的生与死、位置记忆，以及渲染端发来的窗口级命令。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
#[cfg(not(windows))]
use std::time::Duration;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow,
           WebviewWindowBuilder, WindowEvent};
use tauri_plugin_store::StoreExt;

#[cfg(windows)]
use std::sync::mpsc::{self, Receiver, Sender};
#[cfg(windows)]
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, SetWindowsHookExW, HC_ACTION, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE,
};

use crate::CmdResult;

const LABEL: &str = "lyric";
const MAIN_LABEL: &str = "main";
/// 位置与尺寸的持久化键（settings.json），单位是物理像素。
const BOUNDS_KEY: &str = "desktopLyricWindow.bounds";
/// 开 / 关状态事件，与渲染端 `LP_EVENT['DESKTOP_LYRIC.STATE']` 对齐。
const STATE_EVENT: &str = "desktopLyricWindow:state";
/// 穿透态唤醒事件，渲染端以同名字符串订阅。
const HOT_ENTER_EVENT: &str = "desktopLyricWindow:hotEnter";
/// 光标离开歌词窗矩形：WH_MOUSE_LL 钩子判定，补足 WebView 在 resize/穿透时
/// 收不到 mouseleave 的缺口。payload 恒 true，渲染端收到即走统一的熄背景路径。
const MOUSE_LEFT_EVENT: &str = "desktopLyricWindow:mouseLeft";
/// 钩子是否处于活跃态：歌词窗建出来才装，销毁即卸。
static HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);
/// 穿透态的光标轮询间隔。太大会让「指针回到歌词上」的唤醒有明显迟滞。
/// Windows 用 WH_MOUSE_LL 钩子替代，这个常量只对非 Windows 兜底生效。
#[cfg(not(windows))]
const HOT_POLL_INTERVAL_MS: u64 = 60;
/// resize 抑制窗：最后一条 Resized 之后的这段时间里，钩子不判定进出热区。
/// 系统缩放时窗口边缘会扫过静止的光标，光标坐标不变而命中结果改变。
/// Resized 在拖动中并非每帧都到，不能用短去抖推断结束。
const RESIZE_SUPPRESS_MS: u128 = 250;
/// 最近一次 Resized 的单调时钟毫秒。钩子工作线程读它做抑制判定。
static LAST_RESIZE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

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

    // 全局鼠标钩子：只在歌词窗存在期间工作，建窗即装（Windows 外是空实现）。
    HOOK_ACTIVE.store(true, Ordering::Relaxed);
    ensure_mouse_hook(app);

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
    let close_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { .. } => {
            stop_hot_poll();
            HOOK_ACTIVE.store(false, Ordering::Relaxed);
            THROUGH_STATE.store(false, Ordering::Relaxed);
            LEFT_DOWN.store(false, Ordering::Relaxed);
            LAST_RESIZE_MS.store(0, Ordering::Relaxed);
            if let Some(win) = close_app.get_webview_window(LABEL) {
                if let Err(e) = save_bounds(&close_app, &win) {
                    eprintln!("[lyric] 保存窗口位置失败: {}", e);
                }
            }
            let _ = close_app.emit(STATE_EVENT, false);
        }
        // resize 期间只记时间戳：钩子工作线程据此抑制「窗口边缘缩过光标」
        // 造成的假 mouseLeft。不用去抖推断结束 —— Resized 并非每帧都到。
        WindowEvent::Resized(_) => {
            LAST_RESIZE_MS.store(now_ms() as u64, Ordering::Relaxed);
        }
        _ => {}
    });

    Ok(())
}

/// 关窗的唯一实现：先停轮询、再落盘、最后销毁并通知主窗。
fn destroy_lyric_window(app: &AppHandle, window: &WebviewWindow) -> CmdResult<()> {
    stop_hot_poll();
    HOOK_ACTIVE.store(false, Ordering::Relaxed);
    THROUGH_STATE.store(false, Ordering::Relaxed);
    LEFT_DOWN.store(false, Ordering::Relaxed);
    LAST_RESIZE_MS.store(0, Ordering::Relaxed);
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

/// 穿透态唤醒轮询器 + 当前热区（非 Windows 兜底）。
///
/// 穿透后渲染端收不到鼠标事件，这里采样光标：落回热区就解除穿透并广播
/// `hotEnter`，把控制权交回渲染端。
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
#[cfg(not(windows))]
fn start_hot_poll(app: AppHandle) {
    stop_hot_poll();

    let zone = hot_zone();
    let mut handle = zone.handle.lock().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    *zone.stop_flag.lock().unwrap() = Some(stop.clone());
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
                let _ = window.set_ignore_cursor_events(false);
                let _ = app.emit_to(EventTarget::webview_window(LABEL), HOT_ENTER_EVENT, true);
                break;
            }
        }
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

// ============================================================
// Windows: WH_MOUSE_LL 全局鼠标钩子
//
// Tauri 的穿透 = WS_EX_TRANSPARENT，窗口彻底退出命中测试，页面收不到任何鼠标
// 事件。全局低级钩子是唯一能拿到每次 WM_MOUSEMOVE 的途径。
// 回调只把坐标塞进 channel：低级钩子有 300ms 硬超时，超时即被系统摘钩，
// 判定与 IPC 全部丢给工作线程。
// ============================================================

/// Sender 一次性初始化后只读：钩子回调里不碰任何锁（OnceLock::get 是无锁读），
/// 避免低级钩子的 300ms 超时被 Mutex 竞争拖垮。
#[cfg(windows)]
static HOOK_TX: OnceLock<Sender<(i32, i32)>> = OnceLock::new();
/// 工作线程自己维护的穿透态镜子：tauri 没有 is_ignore_cursor_events getter，
/// 而是否需要唤醒完全取决于这个。由 setMouseThrough 命令同步写入。
#[cfg(windows)]
static THROUGH_STATE: AtomicBool = AtomicBool::new(false);
/// 左键是否按下。resize / 拖动期间窗口边缘会扫过静止的光标，此时禁止判定进出热区。
#[cfg(windows)]
static LEFT_DOWN: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
unsafe extern "system" fn low_level_mouse_proc(
    code: i32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // 回调里只允许：判断消息类型 → 读坐标/翻标志 → send。任何 IPC/日志都可能
    // 让回调超时被系统摘钩（Windows LowLevelHooksTimeout = 300ms）。
    if code == HC_ACTION as i32 {
        match wparam.0 as u32 {
            WM_MOUSEMOVE => {
                let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                if let Some(tx) = HOOK_TX.get() {
                    let _ = tx.send((info.pt.x, info.pt.y));
                }
            }
            WM_LBUTTONDOWN => LEFT_DOWN.store(true, Ordering::Relaxed),
            WM_LBUTTONUP => LEFT_DOWN.store(false, Ordering::Relaxed),
            _ => {}
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

/// 钩子工作线程：每次鼠标移动都判定，不采样、不漏高频跃迁。
/// 只发两类跃迁事件，避免每帧刷 IPC：
///  - 进入热区（未穿透时）→ 解除穿透 + hotEnter，把控制权交回渲染端
///  - 离开歌词窗矩形 → mouseLeft，渲染端熄背景 + 重新穿透
#[cfg(windows)]
fn mouse_watch_loop(app: AppHandle, rx: Receiver<(i32, i32)>) {
    let mut was_in_hot = false;
    let mut was_in_window = false;

    for (x, y) in rx {
        // 歌词窗关闭时不能 break 退出：HOOK_TX 是 OnceLock，钩子进程级常驻，
        // 线程一退就再也无法为「再次打开」重建。改成跳过判定并清空状态，
        // 重开时从干净的基线继续。
        if !HOOK_ACTIVE.load(Ordering::Relaxed) {
            was_in_hot = false;
            was_in_window = false;
            continue;
        }
        let Some(window) = app.get_webview_window(LABEL) else {
            was_in_hot = false;
            was_in_window = false;
            continue;
        };

        // 热区判定：热区是 CSS 像素相对客户区，窗口位置/DPR 是物理像素
        let Ok(origin) = window.inner_position() else { continue };
        let Ok(scale) = window.scale_factor() else { continue };
        let rects = hot_zone().rects.lock().unwrap().clone();
        let in_hot = rects.iter().any(|r| {
            let rx0 = origin.x as f64 + r.x * scale;
            let ry0 = origin.y as f64 + r.y * scale;
            x as f64 >= rx0
                && x as f64 <= rx0 + r.width * scale
                && y as f64 >= ry0
                && y as f64 <= ry0 + r.height * scale
        });

        // 抑制期热区矩形随窗口移动，光标不动也会让 in_hot 跳变，不判唤醒。
        let suppressing = LEFT_DOWN.load(Ordering::Relaxed)
            || now_ms().saturating_sub(LAST_RESIZE_MS.load(Ordering::Relaxed) as u128)
                < RESIZE_SUPPRESS_MS;
        if !suppressing && in_hot && !was_in_hot {
            // 只在穿透时唤醒；没穿透说明渲染端已接管，重复发 hotEnter 会打架
            if THROUGH_STATE.load(Ordering::Relaxed) {
                let _ = window.set_ignore_cursor_events(false);
                THROUGH_STATE.store(false, Ordering::Relaxed);
                let _ = app.emit_to(EventTarget::webview_window(LABEL), HOT_ENTER_EVENT, true);
            }
        }
        was_in_hot = in_hot;

        // 整体窗口矩形判定（物理像素）
        let Ok(pos) = window.outer_position() else { continue };
        let Ok(size) = window.outer_size() else { continue };
        let in_window = x >= pos.x
            && x <= pos.x + size.width as i32
            && y >= pos.y
            && y <= pos.y + size.height as i32;

        if suppressing {
            // 冻结为「窗内」而不是跟随 in_window：若抑制期最后一帧光标恰在窗外，
            // 记成 false 会让恢复帧失去跃迁。恢复帧用当前坐标与 frozen=true
            // 比较，发出唯一一次 mouseLeft。
            was_in_window = true;
            continue;
        }
        if was_in_window && !in_window {
            let _ = app.emit_to(EventTarget::webview_window(LABEL), MOUSE_LEFT_EVENT, true);
        }
        was_in_window = in_window;
    }
}

/// 在主线程装全局钩子（低级钩子回调必须在有消息循环的线程上）。
/// 整个进程只装一次，销毁歌词窗时也不卸 —— 钩子回调在 HOOK_ACTIVE=false
/// 时只有一次 atomic 读，开销可忽略；反复装卸反而有句柄竞态。
#[cfg(windows)]
fn ensure_mouse_hook(app: &AppHandle) {
    let (tx, rx) = mpsc::channel::<(i32, i32)>();
    // 只有第一次设置成功才启动工作线程/装钩子；并发调用只有一个赢家
    if HOOK_TX.set(tx).is_err() {
        return;
    }

    let worker_app = app.clone();
    thread::spawn(move || mouse_watch_loop(worker_app, rx));

    // 句柄故意不保存：钩子进程级常驻（回调里 HOOK_ACTIVE=false 只有一次 atomic 读），
    // 反复装卸反而有竞态；HHOOK 裸指针也不是 Send，存进跨线程 static 会编译失败。
    if let Err(e) = app.run_on_main_thread(move || unsafe {
        if let Err(e) = SetWindowsHookExW(WH_MOUSE_LL, Some(low_level_mouse_proc), None, 0) {
            eprintln!("[lyric] 安装鼠标钩子失败: {:?}", e);
        }
    }) {
        eprintln!("[lyric] 投递钩子安装任务失败: {}", e);
    }
}

#[cfg(not(windows))]
fn ensure_mouse_hook(_app: &AppHandle) {}

/// 鼠标穿透开关。Windows 由钩子判定恢复，其他平台由 start_hot_poll 轮询。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_setMouseThrough(app: AppHandle, through: bool) -> CmdResult<bool> {
    THROUGH_STATE.store(through, Ordering::Relaxed);
    if through {
        if let Some(window) = app.get_webview_window(LABEL) {
            window
                .set_ignore_cursor_events(true)
                .map_err(|e| format!("设置鼠标穿透失败: {}", e))?;
        }
        // Windows 上工线程靠 WH_MOUSE_LL 事件判定，不再每 60ms 采样；
        // 其他平台没有低级钩子能力，保留轮询兜底。
        #[cfg(not(windows))]
        start_hot_poll(app);
    } else {
        #[cfg(not(windows))]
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
/// 渲染端在 `mouseleave` 落地前用它求证：WebView2 会补发合成的 mouseleave
/// （光标仍在窗内），只有真出了窗口矩形才放行。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_isCursorInWindow(app: AppHandle) -> CmdResult<bool> {
    Ok(cursor_in_window(&app))
}

/// 光标是否落在歌词窗矩形内（物理像素）。
fn cursor_in_window(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window(LABEL) else {
        return false;
    };
    let Ok(cursor) = app.cursor_position() else {
        return false;
    };
    let Ok(pos) = window.outer_position() else {
        return false;
    };
    let Ok(size) = window.outer_size() else {
        return false;
    };
    // PhysicalPosition 是 i32、PhysicalSize 是 u32，先统一到 i32 再比较
    cursor.x >= pos.x as f64
        && cursor.x <= (pos.x + size.width as i32) as f64
        && cursor.y >= pos.y as f64
        && cursor.y <= (pos.y + size.height as i32) as f64
}

/// 开始拖动歌词窗（渲染端在歌词区按下时调用）。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_startDrag(app: AppHandle) -> CmdResult<bool> {
    // 与 startMove 同一道闸门：工具栏 hover 时 useDragGate 关掉了它，
    // 这条起手路径若绕过，按钮上按下仍会拖走整个窗口。
    if !DRAG_ENABLED.load(Ordering::Relaxed) {
        return Ok(false);
    }
    let window = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "桌面歌词窗未打开".to_string())?;
    window.start_dragging().map_err(|e| e.to_string())?;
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
/// 系统接管拖拽后松手即结束，这里只把契约走完整。
#[tauri::command]
#[allow(non_snake_case)]
pub fn desktopLyricWindow_stopMove(_app: AppHandle) -> CmdResult<bool> {
    Ok(true)
}
