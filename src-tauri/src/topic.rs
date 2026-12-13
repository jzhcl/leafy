//! 跨渲染窗 topic 转发（主窗 / 桌面歌词窗 / 托盘菜单窗）。
//!
//! (topic, channel) 白名单只在渲染端 `shared/topic.ts` 的 `isAllowedChannel` 维护，
//! Rust 侧不重复一份：两边各写一份迟早漂移，而这里唯一要知道的就是 topic 落到哪个窗口。
//! 白名单校验在 Tauri 传参前完成，到这里仍非法说明调用点绕过了 shim，按未知 topic 报错。

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager};

use crate::CmdResult;

/// topic → 目标窗口 label。窗口 label 见 `tauri.conf.json` 与 `lyric_window` 的建窗参数。
fn topic_label(topic: &str) -> Option<&'static str> {
    match topic {
        "mainWindow" => Some("main"),
        "desktopLyricWindow" => Some("lyric"),
        "trayMenuWindow" => Some("tray-menu"),
        _ => None,
    }
}

/// 投递一条跨窗消息。
///
/// 目标窗不存在时返回 `Ok(false)` 而不是报错：调用点全是 fire-and-forget
/// （`window.api.publish` 是 void），歌词窗没开时不该在主窗刷一屏 reject。
pub fn publish_to(
    app: &AppHandle,
    topic: &str,
    channel: &str,
    args: Vec<Value>,
) -> CmdResult<bool> {
    let label = topic_label(topic).ok_or_else(|| format!("未知 topic: {}", topic))?;
    if app.get_webview_window(label).is_none() {
        return Ok(false);
    }

    app.emit_to(
        EventTarget::webview_window(label),
        "leafy:topic",
        json!({ "topic": topic, "channel": channel, "args": args }),
    )
    .map_err(|e| e.to_string())?;

    Ok(true)
}

/// 渲染端 `window.api.publish` 的落点。
#[tauri::command]
pub fn topic_publish(
    app: AppHandle,
    topic: String,
    channel: String,
    args: Vec<Value>,
) -> CmdResult<bool> {
    publish_to(&app, &topic, &channel, args)
}
