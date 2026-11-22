//! 设置持久化：tauri-plugin-store 读写 app_data_dir/settings.json。

use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_store::StoreBuilder;

#[tauri::command]
pub fn settings_get(app: AppHandle, key: String) -> Result<Option<Value>, String> {
    let store = StoreBuilder::new(&app, "settings.json")
        .build()
        .map_err(|e| e.to_string())?;
    Ok(store.get(&key))
}

#[tauri::command]
pub fn settings_set(app: AppHandle, key: String, value: Value) -> Result<bool, String> {
    let store = StoreBuilder::new(&app, "settings.json")
        .build()
        .map_err(|e| e.to_string())?;
    store.set(key.clone(), value);
    store.save().map_err(|e| e.to_string())?;
    Ok(true)
}
