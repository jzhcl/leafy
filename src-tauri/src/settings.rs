//! 主进程设置持久化：sqlite `main_settings` 表（{id: key, value: JSON 文本}）。
//!
//! 渲染端经 `settings:get/set` 命令读写；主进程内部（托盘、歌词窗、主窗）
//! 用 `get_value` / `set_value`。读失败一律回落调用方的默认值，设置存储不能反过来拦启动。

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::{db::Db, AppState};

/// 读一个设置值。value 列统一存 JSON 文本，解析失败按「没有值」处理 ——
/// 设置读不出不该拦启动，调用方走默认值。
pub fn setting_get(db: &Db, key: &str) -> Result<Option<Value>, String> {
    let rows = db.query("SELECT value FROM main_settings WHERE id = ?1", &json!([key]))?;
    let Some(row) = rows.as_array().and_then(|a| a.first()) else {
        return Ok(None);
    };
    Ok(match row.get("value") {
        Some(Value::String(s)) => serde_json::from_str(s).ok(),
        Some(other) => Some(other.clone()),
        None => None,
    })
}

/// 写一个设置值（upsert）。布尔/数字/对象一律序列化成 JSON 文本，保持读回类型。
pub fn setting_set(db: &Db, key: &str, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO main_settings (id, value) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value",
        &json!([key, text]),
    )?;
    Ok(())
}

fn with_db<T>(
    app: &AppHandle,
    f: impl FnOnce(&Db) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.state::<AppState>();
    let db = state.db.lock().map_err(|e| e.to_string())?;
    f(&db)
}

#[tauri::command]
pub fn settings_get(app: AppHandle, key: String) -> Result<Option<Value>, String> {
    with_db(&app, |db| setting_get(db, &key))
}

#[tauri::command]
pub fn settings_set(app: AppHandle, key: String, value: Value) -> Result<bool, String> {
    with_db(&app, |db| setting_set(db, &key, &value))?;
    Ok(true)
}

/// 主进程内部读设置的便捷口：任何失败（DB 未就绪 / 锁坏 / 值损坏）都返回 None。
pub(crate) fn get_value(app: &AppHandle, key: &str) -> Option<Value> {
    with_db(app, |db| setting_get(db, key)).ok().flatten()
}

/// 主进程内部写设置的便捷口：失败只记日志，不影响调用方主流程。
pub(crate) fn set_value(app: &AppHandle, key: &str, value: &Value) {
    if let Err(e) = with_db(app, |db| setting_set(db, key, value)) {
        if let Ok(dir) = app.path().app_data_dir() {
            crate::append_log(&dir, "WARN", "Settings", &format!("写入 {key} 失败：{e}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db(tag: &str) -> Db {
        let path = std::env::temp_dir().join(format!(
            "leafy-settings-{tag}-{}.db",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        Db::open(&path).expect("临时库应能打开")
    }

    #[test]
    fn setting_missing_reads_none() {
        let db = temp_db("missing");
        assert_eq!(setting_get(&db, "window.closeToTray").unwrap(), None);
    }

    #[test]
    fn setting_roundtrip_preserves_types() {
        let db = temp_db("roundtrip");
        // 布尔必须读回布尔（不能是 0/1），对象必须读回对象
        setting_set(&db, "window.closeToTray", &json!(false)).unwrap();
        assert_eq!(setting_get(&db, "window.closeToTray").unwrap(), Some(json!(false)));

        let bounds = json!({"width": 1200, "height": 760, "x": 100, "y": 50, "scaleFactor": 1.5});
        setting_set(&db, "mainWindow.bounds", &bounds).unwrap();
        assert_eq!(setting_get(&db, "mainWindow.bounds").unwrap(), Some(bounds));
    }

    #[test]
    fn setting_set_is_upsert() {
        let db = temp_db("upsert");
        setting_set(&db, "window.closeToTray", &json!(true)).unwrap();
        setting_set(&db, "window.closeToTray", &json!(false)).unwrap();
        assert_eq!(setting_get(&db, "window.closeToTray").unwrap(), Some(json!(false)));
        let rows = db
            .query("SELECT * FROM main_settings WHERE id = 'window.closeToTray'", &json!([]))
            .unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1, "upsert 不应产生第二行");
    }

    #[test]
    fn setting_survives_reopen() {
        let path = std::env::temp_dir().join(format!(
            "leafy-settings-reopen-{}.db",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        {
            let db = Db::open(&path).unwrap();
            setting_set(&db, "window.backgroundMaterial", &json!("mica")).unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(
            setting_get(&db, "window.backgroundMaterial").unwrap(),
            Some(json!("mica")),
            "重开库（等价重启进程）后值应保留"
        );
    }

    #[test]
    fn corrupt_value_reads_none() {
        let db = temp_db("corrupt");
        db.execute(
            "INSERT INTO main_settings (id, value) VALUES (?1, ?2)",
            &json!(["bad.key", "not-json"]),
        )
        .unwrap();
        assert_eq!(setting_get(&db, "bad.key").unwrap(), None, "损坏值应按缺失处理");
    }
}
