//! 文件系统命令：std::fs 落地，路径交给 Path 处理以兼容正反斜杠。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
use tauri_plugin_opener::OpenerExt;

/// 与渲染端 shared/types/file.ts 的 FileInfo 对齐：{path,name,size,lastModified,type}。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub last_modified: i64,
    #[serde(rename = "type")]
    pub kind: String,
}

fn file_info(path: &Path) -> Result<FileInfo, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读取文件信息失败: {}", e))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let last_modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let kind = if meta.is_dir() {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        "other"
    };
    Ok(FileInfo {
        path: path.to_string_lossy().into_owned(),
        name,
        size: meta.len(),
        last_modified,
        kind: kind.to_string(),
    })
}

fn path_string(path: FilePath) -> String {
    match path.as_path() {
        Some(p) => p.to_string_lossy().into_owned(),
        None => path.to_string(),
    }
}

fn ensure_parent(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {}", e))?;
    }
    Ok(())
}

/// 把渲染端的 FileSelectionOptions 落到对话框 builder；缺省项不设置，交由系统默认行为。
fn apply_dialog_options<R: Runtime>(
    mut builder: FileDialogBuilder<R>,
    options: Option<&Value>,
) -> FileDialogBuilder<R> {
    let Some(options) = options.and_then(Value::as_object) else {
        return builder;
    };
    if let Some(title) = options.get("title").and_then(Value::as_str) {
        builder = builder.set_title(title);
    }
    if let Some(default_path) = options.get("defaultPath").and_then(Value::as_str) {
        builder = builder.set_directory(default_path);
    }
    if let Some(filters) = options.get("filters").and_then(Value::as_array) {
        for filter in filters.iter().filter_map(Value::as_object) {
            let Some(name) = filter.get("name").and_then(Value::as_str) else {
                continue;
            };
            let extensions: Vec<&str> = filter
                .get("extensions")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !extensions.is_empty() {
                builder = builder.add_filter(name, &extensions);
            }
        }
    }
    builder
}

#[tauri::command]
pub fn file_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_existsMany(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).exists()).collect()
}

#[tauri::command]
pub fn file_access(path: String) -> String {
    let path = Path::new(&path);
    if !path.exists() {
        return "missing".to_string();
    }
    if path.is_file() {
        // 存在但打不开 = 没权限（被占用/ACL 拒绝），调用方需把它与「不在」区分开。
        if fs::File::open(path).is_ok() {
            "ok".to_string()
        } else {
            "denied".to_string()
        }
    } else {
        "ok".to_string()
    }
}

#[tauri::command]
pub fn file_read(path: String, encoding: Option<String>) -> Result<String, String> {
    if encoding.as_deref() == Some("base64") {
        // 二进制（系统媒体面板封面）走 base64，UTF-8 读法对 jpg 必然失败。
        let bytes = fs::read(path).map_err(|e| format!("读取文件失败: {}", e))?;
        return Ok(STANDARD.encode(bytes));
    }
    fs::read_to_string(path).map_err(|e| format!("读取文件失败: {}", e))
}

#[tauri::command]
pub fn file_write(path: String, content: String) -> Result<bool, String> {
    let path = Path::new(&path);
    ensure_parent(path)?;
    fs::write(path, content).map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(true)
}

#[tauri::command]
pub fn file_create(path: String, content: String) -> Result<bool, String> {
    let path = Path::new(&path);
    if path.exists() {
        return Ok(false);
    }
    ensure_parent(path)?;
    fs::write(path, content).map_err(|e| format!("创建文件失败: {}", e))?;
    Ok(true)
}

#[tauri::command]
pub fn file_delete(path: String) -> Result<bool, String> {
    fs::remove_file(path).map(|_| true).map_err(|e| format!("删除文件失败: {}", e))
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_ensureDir(path: String) -> Result<bool, String> {
    fs::create_dir_all(path).map(|_| true).map_err(|e| format!("创建目录失败: {}", e))
}

#[tauri::command]
pub fn file_copy(from: String, to: String) -> Result<bool, String> {
    let to = Path::new(&to);
    ensure_parent(to)?;
    fs::copy(from, to).map(|_| true).map_err(|e| format!("复制文件失败: {}", e))
}

#[tauri::command]
pub fn file_move(from: String, to: String) -> Result<bool, String> {
    let to_path = PathBuf::from(&to);
    ensure_parent(&to_path)?;
    if fs::rename(&from, &to_path).is_ok() {
        return Ok(true);
    }
    // rename 不支持跨盘符，降级为复制后删除源文件。
    fs::copy(&from, &to_path).map_err(|e| format!("移动文件失败: {}", e))?;
    fs::remove_file(&from).map_err(|e| format!("移动文件失败（删除源文件）: {}", e))?;
    Ok(true)
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_listDir(path: String) -> Result<Vec<FileInfo>, String> {
    let mut out = Vec::new();
    for entry in fs::read_dir(path).map_err(|e| format!("读取目录失败: {}", e))? {
        let entry = entry.map_err(|e| format!("读取目录项失败: {}", e))?;
        if let Ok(info) = file_info(&entry.path()) {
            out.push(info);
        }
    }
    Ok(out)
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_getInfo(path: String) -> Result<FileInfo, String> {
    file_info(Path::new(&path))
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_deleteDirectory(path: String, recursive: bool) -> Result<bool, String> {
    let path = Path::new(&path);
    let result = if recursive {
        fs::remove_dir_all(path)
    } else {
        fs::remove_dir(path)
    };
    result.map(|_| true).map_err(|e| format!("删除目录失败: {}", e))
}

#[tauri::command]
#[allow(non_snake_case)]
pub async fn file_selectDirectory(
    app: AppHandle,
    options: Option<Value>,
) -> Result<Option<String>, String> {
    let builder = apply_dialog_options(app.dialog().file(), options.as_ref());
    Ok(builder.blocking_pick_folder().map(path_string))
}

#[tauri::command]
#[allow(non_snake_case)]
pub async fn file_selectFile(
    app: AppHandle,
    options: Option<Value>,
) -> Result<Option<String>, String> {
    let builder = apply_dialog_options(app.dialog().file(), options.as_ref());
    Ok(builder.blocking_pick_file().map(path_string))
}

#[tauri::command]
#[allow(non_snake_case)]
pub async fn file_selectFiles(
    app: AppHandle,
    options: Option<Value>,
) -> Result<Vec<String>, String> {
    let builder = apply_dialog_options(app.dialog().file(), options.as_ref());
    Ok(builder
        .blocking_pick_files()
        .map(|paths| paths.into_iter().map(path_string).collect())
        .unwrap_or_default())
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_openDirInExplorer(app: AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("打开目录失败: {}", e))
}

#[tauri::command]
#[allow(non_snake_case)]
pub fn file_showItemInFolder(app: AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| format!("定位文件失败: {}", e))
}
