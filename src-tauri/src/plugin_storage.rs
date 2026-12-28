//! 插件私有存储的加密种子：主进程持有，渲染端按需取用。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::fs;
use std::path::Path;
use tauri::Manager;

const SEED_FILE: &str = "plugin-storage.key";
const SEED_BYTES: usize = 32;

fn read_seed(path: &Path) -> Result<String, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("读取插件存储密钥失败：{e}"))?;
    let seed = text.trim().to_string();
    let raw = STANDARD
        .decode(&seed)
        .map_err(|_| "插件存储密钥文件损坏（不是合法 base64）".to_string())?;
    if raw.len() != SEED_BYTES {
        return Err(format!(
            "插件存储密钥文件损坏（长度 {}，应为 {SEED_BYTES}）",
            raw.len()
        ));
    }
    Ok(seed)
}

/// 目录下没有种子就生成并原子落盘；已有则原样读回，损坏直接报错（不静默重生成）。
fn load_or_create_seed(dir: &Path) -> Result<String, String> {
    let path = dir.join(SEED_FILE);
    if path.exists() {
        return read_seed(&path);
    }
    let mut raw = [0u8; SEED_BYTES];
    getrandom::fill(&mut raw).map_err(|e| format!("生成插件存储密钥失败：{e}"))?;
    let seed = STANDARD.encode(raw);
    fs::create_dir_all(dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    // 临时文件 + rename：写一半崩掉也不会留下半截种子
    let tmp = dir.join(format!("{SEED_FILE}.{}.tmp", std::process::id()));
    fs::write(&tmp, &seed).map_err(|e| format!("写入插件存储密钥失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存插件存储密钥失败：{e}")
    })?;
    Ok(seed)
}

/// 取插件存储加密种子（base64 的 32 字节随机数）。
/// 首次调用生成并落盘到 `<app_data>/plugin-storage.key`；文件损坏时直接报错，不静默重生成。
#[tauri::command]
#[allow(non_snake_case)]
pub fn pluginStorage_seed(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    load_or_create_seed(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("leafy-seed-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn creates_then_reuses_same_seed() {
        let dir = temp_dir("reuse");
        let first = load_or_create_seed(&dir).unwrap();
        let raw = STANDARD.decode(&first).unwrap();
        assert_eq!(raw.len(), SEED_BYTES);
        assert_eq!(fs::read_to_string(dir.join(SEED_FILE)).unwrap(), first);

        let second = load_or_create_seed(&dir).unwrap();
        assert_eq!(first, second);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_seed_errors_without_regenerating() {
        let dir = temp_dir("corrupt");
        let path = dir.join(SEED_FILE);

        fs::write(&path, "not-base64!!!").unwrap();
        assert!(load_or_create_seed(&dir).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "not-base64!!!");

        // 合法 base64 但长度不对，同样报错且不覆盖
        let short = STANDARD.encode([1u8; 16]);
        fs::write(&path, &short).unwrap();
        assert!(load_or_create_seed(&dir).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), short);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn trims_trailing_newline_from_seed_file() {
        let dir = temp_dir("trim");
        let path = dir.join(SEED_FILE);
        let seed = STANDARD.encode([7u8; SEED_BYTES]);
        fs::write(&path, format!("{seed}\n")).unwrap();
        assert_eq!(load_or_create_seed(&dir).unwrap(), seed);
        let _ = fs::remove_dir_all(&dir);
    }
}
