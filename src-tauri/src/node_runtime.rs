//! 插件运行时管理：保证插件进程总能拿到满足最低版本的 Node。
//!
//! 优先级：系统 node（版本达标）→ plugins/runtime 下已安装的版本 → 下载官方 zip 解压。
//! 下载的运行时放在应用数据目录内（plugins/runtime），不写全局或用户目录。
//! 过时 / 损坏 / 不完整的运行时在安装新版本时清理。

use crate::append_log;
use semver::Version;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use zip::ZipArchive;

/// 插件进程需要 Node 22+ 的类型擦除能力（直接 import .ts）
const MIN_NODE_MAJOR: u64 = 22;
/// 固定一个小版本，避免每次探测远端 index 引入网络依赖；升级时改这里即可
const BUNDLED_VERSION: &str = "22.14.0";

/// 跑 `node --version`：Windows 上必须带 CREATE_NO_WINDOW，否则 GUI 应用每次探测都闪黑框。
fn version_output(node: &Path) -> Option<std::process::Output> {
    let mut cmd = Command::new(node);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output().ok()
}

/// 读一个 node 可执行文件的主版本号；任何失败都当作不可用。
fn node_major(node: &Path) -> Option<u64> {
    let out = version_output(node)?;
    if !out.status.success() { return None }
    let text = String::from_utf8_lossy(&out.stdout);
    let text = text.trim().trim_start_matches('v');
    Version::parse(text).ok().map(|v| v.major)
}

/// 系统 PATH 里的 node：找到且版本达标才用。
fn system_node() -> Option<PathBuf> {
    let probe = version_output(Path::new("node"))?;
    if !probe.status.success() { return None }
    let text = String::from_utf8_lossy(&probe.stdout);
    let major = Version::parse(text.trim().trim_start_matches('v')).ok()?.major;
    if major >= MIN_NODE_MAJOR { Some(PathBuf::from("node")) } else { None }
}

/// 平台对应的 node 官方 zip 文件名；目前只支持 Windows x64 / arm64 与 macOS x64 / arm64。
fn platform_zip_name() -> Option<String> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    { Some(format!("node-v{}-win-x64.zip", BUNDLED_VERSION)) }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    { Some(format!("node-v{}-win-arm64.zip", BUNDLED_VERSION)) }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    { Some(format!("node-v{}-darwin-x64.zip", BUNDLED_VERSION)) }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    { Some(format!("node-v{}-darwin-arm64.zip", BUNDLED_VERSION)) }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    { None }
}

/// 自带运行时的安装目录（plugins/runtime/<版本>/）。
fn runtime_dir(plugins_dir: &Path) -> PathBuf {
    plugins_dir.join("runtime").join(BUNDLED_VERSION)
}

/// 自带运行时里 node 可执行文件的位置（Windows 带 .exe）。
fn bundled_node(plugins_dir: &Path) -> PathBuf {
    let dir = runtime_dir(plugins_dir);
    #[cfg(target_os = "windows")]
    { dir.join("node.exe") }
    #[cfg(not(target_os = "windows"))]
    { dir.join("bin").join("node") }
}

/// 安装自带运行时：下载 zip → 校验版本 → 解压 → 写版本标记；失败时清理半成品。
fn install_bundled(plugins_dir: &Path, app_data: &Path) -> Result<PathBuf, String> {
    let file = platform_zip_name().ok_or_else(|| "当前平台不支持自动安装 Node 运行时".to_string())?;
    let url = format!("https://nodejs.org/dist/v{}/{}", BUNDLED_VERSION, file);
    append_log(app_data, "INFO", "NodeRuntime", &format!("下载 Node 运行时 {}", url));

    let rt = plugins_dir.join("runtime");
    let temp = rt.join(format!(".tmp-{}", BUNDLED_VERSION));
    let final_dir = runtime_dir(plugins_dir);
    let _ = std::fs::remove_dir_all(&temp);

    let bytes = reqwest::blocking::get(&url)
        .map_err(|e| format!("下载 Node 运行时失败：{}", e))?
        .bytes()
        .map_err(|e| format!("读取 Node 运行时失败：{}", e))?;

    std::fs::create_dir_all(&temp).map_err(|e| format!("创建运行时临时目录失败：{}", e))?;
    {
        let mut archive = ZipArchive::new(Cursor::new(&bytes))
            .map_err(|e| format!("Node 运行时压缩包损坏：{}", e))?;
        archive.extract(&temp)
            .map_err(|e| format!("解压 Node 运行时失败：{}", e))?;
    }

    // 压缩包解开后是 node-vX-platform/ 一层，把它提升为 final_dir
    let extracted = std::fs::read_dir(&temp)
        .ok()
        .and_then(|mut it| it.next())
        .and_then(|e| e.ok())
        .map(|e| e.path())
        .ok_or_else(|| "Node 运行时压缩包内容为空".to_string())?;
    let _ = std::fs::remove_dir_all(&final_dir);
    std::fs::rename(&extracted, &final_dir)
        .map_err(|e| format!("安装 Node 运行时失败：{}", e))?;
    let _ = std::fs::remove_dir_all(&temp);

    let node = bundled_node(plugins_dir);
    if node_major(&node).map(|m| m >= MIN_NODE_MAJOR) != Some(true) {
        let _ = std::fs::remove_dir_all(&final_dir);
        return Err("下载的 Node 运行时版本不符合要求".to_string());
    }
    Ok(node)
}

/// 清理过时 / 残留的运行时目录：只保留当前 BUNDLED_VERSION。
fn cleanup_old(plugins_dir: &Path, app_data: &Path) {
    let rt = plugins_dir.join("runtime");
    let Ok(entries) = std::fs::read_dir(&rt) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".tmp-") || (entry.path().is_dir() && name != BUNDLED_VERSION) {
            let _ = std::fs::remove_dir_all(entry.path());
            append_log(app_data, "INFO", "NodeRuntime", &format!("清理过时运行时 {}", name));
        }
    }
}

/// node 来源：推给插件进程用于宿主展示（system = 全局 Node，bundled = 内置 Node）
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKind {
    System,
    Bundled,
}

impl RuntimeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Bundled => "bundled",
        }
    }
}

/// 解析出可用的 node 路径及其来源：系统优先，其次自带，都没有就下载。
/// 同步函数：在 host 进程启动前的同步上下文里调用。
pub fn resolve_node(plugins_dir: &Path, app_data: &Path) -> Result<(PathBuf, RuntimeKind), String> {
    if let Some(node) = system_node() {
        return Ok((node, RuntimeKind::System));
    }
    append_log(app_data, "INFO", "NodeRuntime", "系统 Node 不可用，改用自带运行时");

    let bundled = bundled_node(plugins_dir);
    if node_major(&bundled).map(|m| m >= MIN_NODE_MAJOR) == Some(true) {
        cleanup_old(plugins_dir, app_data);
        return Ok((bundled, RuntimeKind::Bundled));
    }

    let node = install_bundled(plugins_dir, app_data)?;
    cleanup_old(plugins_dir, app_data);
    Ok((node, RuntimeKind::Bundled))
}

