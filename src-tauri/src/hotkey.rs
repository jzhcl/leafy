//! 全局快捷键与多媒体键。
//!
//! 渲染端只负责录入加速键、维护设置和展示错误；系统级注册、占用判定与触发回推都在这里。
//! 触发统一走 `hotkeyTriggered` 事件，载荷是动作名（与 `shared/event.ts` 对齐）。

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// 与渲染端 `LP_EVENT.HOTKEY_TRIGGERED` 一致的推送事件名。
const TRIGGERED_EVENT: &str = "hotkeyTriggered";

/// 媒体键 → 动作。键名是渲染端设置里的写法（`MediaPlayPause` 等），注册前统一过一次归一化。
const MEDIA_KEYS: [(&str, &str); 3] = [
    ("MediaPlayPause", "togglePlay"),
    ("MediaNextTrack", "next"),
    ("MediaPreviousTrack", "previous"),
];

/// 全局快捷键注册表：规范化加速键 → 动作名。
///
/// 规范化形式取自 `Shortcut` 的 Display（如 `control+alt+arrowleft`），
/// 所以 `CommandOrControl+Alt+Left` 与等价的 `Ctrl+Alt+Left` 落到同一个键上。
#[derive(Default)]
pub struct HotkeyRegistry(Mutex<HashMap<String, String>>);

impl HotkeyRegistry {
    fn bind(&self, shortcut: &Shortcut, action: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(shortcut.to_string(), action.to_string());
        }
    }

    fn unbind(&self, shortcut: &Shortcut) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(&shortcut.to_string());
        }
    }

    fn action_of(&self, shortcut: &Shortcut) -> Option<String> {
        self.0
            .lock()
            .ok()
            .and_then(|map| map.get(&shortcut.to_string()).cloned())
    }

    fn clear(&self) {
        if let Ok(mut map) = self.0.lock() {
            map.clear();
        }
    }
}

/// `hotkey:register` 的第二个参数：旧键与新键。
#[derive(Deserialize)]
pub struct HotkeyData {
    /// 该动作此前绑定的加速键，空串表示此前没有绑定。
    #[serde(default)]
    pub origin: String,
    /// 目标加速键，空串表示只解绑不注册。
    #[serde(default)]
    pub target: String,
}

/// 加速键归一化。
///
/// 设置里存的是 Electron 风格字符串，`global-hotkey` 的解析表里没有
/// `MediaNextTrack` / `MediaPreviousTrack`（原生的名字是 `MediaTrackNext` /
/// `MediaTrackPrevious`），其余写法（`CommandOrControl`、`Ctrl`、方向键等）原生可解析。
/// 注册、查询、注销都必须先过这里，否则同一个键会因为写法不同而查不到。
fn normalize_accelerator(raw: &str) -> String {
    raw.split('+')
        .map(|token| {
            let token = token.trim();
            if token.eq_ignore_ascii_case("MediaNextTrack") {
                "MediaTrackNext".to_string()
            } else if token.eq_ignore_ascii_case("MediaPreviousTrack")
                || token.eq_ignore_ascii_case("MediaPrevTrack")
            {
                "MediaTrackPrevious".to_string()
            } else {
                token.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// 空串返回 `None`，其余交给解析器，失败时给出中文原因。
fn parse_accelerator(raw: &str) -> Result<Option<Shortcut>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    Shortcut::from_str(&normalize_accelerator(raw))
        .map(Some)
        .map_err(|e| format!("无法识别的快捷键「{}」: {}", raw, e))
}

/// 注册/改绑一个动作的全局快捷键。
///
/// 先注册新键再解绑旧键：新键被占用时旧键仍然有效，设置页「标红不写入」回滚后
/// 不会出现新旧都不生效的状态。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn hotkey_register(
    app: AppHandle,
    action: String,
    data: HotkeyData,
) -> Result<bool, String> {
    let registry = app.state::<HotkeyRegistry>();
    let origin = parse_accelerator(&data.origin)?;
    let target = parse_accelerator(&data.target)?;

    // 新旧是同一个键：不做系统级解绑/重绑，避免被自己的占用检查挡下来。
    if origin.is_some() && origin == target {
        return Ok(true);
    }

    if let Some(target) = target {
        if app.global_shortcut().is_registered(target) {
            return Err("快捷键已被注册".to_string());
        }
        app.global_shortcut()
            .register(target)
            .map_err(|_| "快捷键已被系统或其他应用占用".to_string())?;
        registry.bind(&target, &action);
    }

    if let Some(origin) = origin {
        if app.global_shortcut().is_registered(origin) {
            let _ = app.global_shortcut().unregister(origin);
        }
        registry.unbind(&origin);
    }

    Ok(true)
}

/// 查询某个加速键当前是否由本应用注册。
#[tauri::command]
#[allow(non_snake_case)]
pub fn hotkey_isRegistered(app: AppHandle, accelerator: String) -> bool {
    match parse_accelerator(&accelerator) {
        Ok(Some(shortcut)) => app.global_shortcut().is_registered(shortcut),
        _ => false,
    }
}

/// 注销全部全局快捷键（媒体键共用同一注册表，会一起被清掉）。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn hotkey_unregisterAll(app: AppHandle) -> bool {
    let cleared = app.global_shortcut().unregister_all().is_ok();
    app.state::<HotkeyRegistry>().clear();
    cleared
}

/// 启用多媒体键。
///
/// 非幂等：已注册时重复调用会失败，并在返回前把本次已挂上的键撤掉，
/// 保证「全成或全不成」，同时不动调用前就在线的键。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn hotkey_enableMediaKeys(app: AppHandle) -> Result<bool, String> {
    let registry = app.state::<HotkeyRegistry>();
    let mut registered: Vec<Shortcut> = Vec::new();

    for (name, action) in MEDIA_KEYS {
        let Some(shortcut) = parse_accelerator(name)? else {
            continue;
        };

        if app.global_shortcut().is_registered(shortcut)
            || app.global_shortcut().register(shortcut).is_err()
        {
            for shortcut in &registered {
                let _ = app.global_shortcut().unregister(*shortcut);
                registry.unbind(shortcut);
            }
            return Err(format!("多媒体键已被占用：{}", name));
        }

        registry.bind(&shortcut, action);
        registered.push(shortcut);
    }

    Ok(true)
}

/// 停用多媒体键（幂等）。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn hotkey_disableMediaKeys(app: AppHandle) -> Result<bool, String> {
    let registry = app.state::<HotkeyRegistry>();
    for (name, _) in MEDIA_KEYS {
        if let Ok(Some(shortcut)) = parse_accelerator(name) {
            if app.global_shortcut().is_registered(shortcut) {
                let _ = app.global_shortcut().unregister(shortcut);
            }
            registry.unbind(&shortcut);
        }
    }
    Ok(true)
}

/// 多媒体键是否整组在线。设置页用它发现「设置开着但实际没注册上」的静默不一致。
#[tauri::command]
#[allow(non_snake_case)]
pub fn hotkey_isMediaKeysRegistered(app: AppHandle) -> bool {
    MEDIA_KEYS.iter().all(|(name, _)| {
        matches!(parse_accelerator(name), Ok(Some(shortcut)) if app.global_shortcut().is_registered(shortcut))
    })
}

/// 快捷键插件：只在按下时推送触发事件，动作由注册表反查。
pub fn plugin() -> TauriPlugin<Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            let Some(registry) = app.try_state::<HotkeyRegistry>() else {
                return;
            };
            if let Some(action) = registry.action_of(shortcut) {
                let _ = app.emit(TRIGGERED_EVENT, action);
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 设置里的默认值必须能被解析，否则注册、回填、查重整体不可用。
    #[test]
    fn parses_default_global_accelerators() {
        for raw in [
            "CommandOrControl+Alt+Left",
            "CommandOrControl+Alt+Right",
            "CommandOrControl+Alt+Up",
            "CommandOrControl+Alt+Down",
            "CommandOrControl+Alt+P",
            "CommandOrControl+Alt+W",
        ] {
            let shortcut = parse_accelerator(raw)
                .unwrap_or_else(|e| panic!("默认快捷键「{}」解析失败: {}", raw, e))
                .expect("非空字符串应解析出快捷键");
            println!("{} => {}", raw, shortcut);
        }
    }

    /// 三个媒体键的 Electron 写法在归一化之后都必须可解析。
    #[test]
    fn parses_every_media_key_after_normalization() {
        for (name, _) in MEDIA_KEYS {
            assert!(
                matches!(parse_accelerator(name), Ok(Some(_))),
                "媒体键「{}」归一化后仍解析失败",
                name
            );
        }
    }

    /// 归一化只改媒体键名，其余写法原样透传。
    #[test]
    fn normalization_only_touches_media_names() {
        assert_eq!(
            normalize_accelerator("CommandOrControl+Alt+Left"),
            "CommandOrControl+Alt+Left"
        );
        assert_eq!(normalize_accelerator("MediaNextTrack"), "MediaTrackNext");
        assert_eq!(
            normalize_accelerator("Shift+MediaPreviousTrack"),
            "Shift+MediaTrackPrevious"
        );
    }

    /// 不同写法落到同一个规范化键上，改绑/注销才不会漏。
    #[test]
    fn equivalent_accelerators_share_canonical_key() {
        let a = parse_accelerator("CommandOrControl+Alt+Left").unwrap().unwrap();
        let b = parse_accelerator("Ctrl+Alt+Left").unwrap().unwrap();
        assert_eq!(a.to_string(), b.to_string());
    }
}
