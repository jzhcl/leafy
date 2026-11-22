//! 插件进程管理：只做「拉起进程 / 报告端口 / 停掉」。
//!
//! 边界（与插件进程的分工）：
//!  - 插件的一切数据与业务都在 Node 进程里；这里**不解析**插件清单、不认识插件字段，
//!    只把 host 的握手行（stdout 第一行 JSON）转成 {port, token, pid} 交给渲染端。
//!  - 幂等：`ensure` 在已运行且进程仍活着时直接返回缓存信息，不重复 spawn；
//!    进程已死则清掉旧记录重新拉起。
//!  - 生命周期：应用退出时停掉；父进程被强杀时，host.mjs 会因为 stdin 关闭而自行退出。

use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

/// 就绪握手超时：host.mjs 监听成功即打印，正常几毫秒；给足冷启动余量
const READY_TIMEOUT: Duration = Duration::from_secs(10);

type CmdResult<T> = Result<T, String>;

/// 握手行（host.mjs 的 stdout 第一行）
#[derive(Serialize, serde::Deserialize)]
struct ReadyLine {
    ready: bool,
    protocol: u32,
    port: u16,
    token: String,
    pid: u32,
}

/// 一个活着的插件进程
pub(crate) struct HostProc {
    child: Child,
    /// 保持打开：它一关，host 侧 stdin 结束 → 自行退出（父进程被强杀时的兜底）
    _stdin: Option<ChildStdin>,
    ready: ReadyLine,
    started_at: u64,
}

#[derive(Default)]
pub struct PluginHostState(pub Mutex<Option<HostProc>>);

/// 拉起进程所需的三样东西（显式传入，便于单测不依赖 AppHandle）
pub struct HostPaths {
    pub node: PathBuf,
    pub script: PathBuf,
    pub plugins_dir: PathBuf,
    pub log_file: PathBuf,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 随机 token：不追求密码学强度，只要「不会连错进程」
fn make_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}{:x}", nanos, std::process::id())
}

/// Node 可执行文件：优先系统 node（版本由 host 侧自检）；没有就报「未找到运行时」，
/// 后续接「按需下载」时在这里补一条下载目录的回退。
fn resolve_node() -> Option<PathBuf> {
    let probe = Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok();
    if probe {
        return Some(PathBuf::from("node"));
    }
    None
}

/// host.mjs 位置：dev 用仓库里那份，打包后用资源目录
fn resolve_script() -> Option<PathBuf> {
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugin-host/host.mjs");
    if dev.exists() {
        return Some(dev);
    }
    None
}

impl HostPaths {
    pub fn for_app(app: &tauri::AppHandle) -> CmdResult<Self> {
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let plugins_dir = data.join("plugins");
        std::fs::create_dir_all(&plugins_dir).map_err(|e| format!("创建插件目录失败：{e}"))?;

        let node = resolve_node().ok_or_else(|| "未找到可用的 Node 运行时".to_string())?;

        // 打包环境：资源目录；开发环境：仓库
        let script = resolve_script()
            .or_else(|| app.path().resource_dir().ok().map(|d| d.join("plugin-host/host.mjs")))
            .ok_or_else(|| "找不到插件进程脚本 host.mjs".to_string())?;
        if !script.exists() {
            return Err(format!("找不到插件进程脚本：{}", script.display()));
        }

        let log_dir = data.join("logs");
        let _ = std::fs::create_dir_all(&log_dir);

        Ok(Self {
            node,
            script,
            plugins_dir,
            log_file: log_dir.join("plugin-host.log"),
        })
    }
}

/// 起一个进程并等握手行
fn spawn(paths: &HostPaths) -> CmdResult<HostProc> {
    let token = make_token();
    let mut cmd = Command::new(&paths.node);
    cmd.arg(&paths.script)
        .arg("--plugins-dir")
        .arg(&paths.plugins_dir)
        .arg("--token")
        .arg(&token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // GUI 应用拉控制台子进程会弹黑窗，Windows 上必须显式关掉
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动插件进程失败：{e}"))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| "拿不到插件进程 stdout".to_string())?;
    let stderr = child.stderr.take();

    // 读握手行：放到线程里，避免 host 启动异常时把调用方永久挂住
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => {
                let _ = tx.send(Err("插件进程在握手前就退出了".to_string()));
            }
            Ok(_) => {
                // 握手之后 stdout 只是日志，继续读到 EOF 即可
                let _ = tx.send(Ok(line));
                let mut sink = String::new();
                let _ = reader.read_to_string(&mut sink);
            }
            Err(e) => {
                let _ = tx.send(Err(format!("读握手行失败：{e}")));
            }
        }
    });

    let first = match rx.recv_timeout(READY_TIMEOUT) {
        Ok(Ok(line)) => line,
        Ok(Err(e)) => {
            let _ = child.kill();
            return Err(e);
        }
        Err(_) => {
            let _ = child.kill();
            return Err(format!("等待插件进程就绪超时（{}s）", READY_TIMEOUT.as_secs()));
        }
    };

    let ready: ReadyLine = serde_json::from_str(first.trim())
        .map_err(|e| format!("握手行不是合法 JSON：{e}（原文：{}）", first.trim()))?;
    if !ready.ready || ready.port == 0 {
        let _ = child.kill();
        return Err("握手行缺少 ready/port".to_string());
    }

    // stderr → 日志文件（host 的日志都写 stderr）
    if let Some(err) = stderr {
        let path = paths.log_file.clone();
        std::thread::spawn(move || {
            let mut buf = BufReader::new(err);
            let mut line = String::new();
            while let Ok(n) = buf.read_line(&mut line) {
                if n == 0 {
                    break;
                }
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                    let _ = writeln!(f, "[{}] {}", now_ms(), line.trim_end());
                }
                line.clear();
            }
        });
    }

    Ok(HostProc {
        child,
        _stdin: stdin,
        ready,
        started_at: now_ms(),
    })
}

fn alive(proc: &mut HostProc) -> bool {
    matches!(proc.child.try_wait(), Ok(None))
}

fn snapshot(proc: &HostProc) -> Value {
    json!({
        "state": "running",
        "port": proc.ready.port,
        "token": proc.ready.token,
        "pid": proc.ready.pid,
        "protocol": proc.ready.protocol,
        "startedAt": proc.started_at,
    })
}

// ============================================================
// Tauri 命令
// ============================================================

/// 确保插件进程在跑（幂等）。`waitMs` 目前只影响调用方等待语义：
/// 函数本身会在 READY_TIMEOUT 内阻塞到握手完成，失败即返回 Err。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn pluginHost_ensure(
    app: tauri::AppHandle,
    state: tauri::State<'_, PluginHostState>,
) -> CmdResult<Value> {
    // 先查活着的
    {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if let Some(proc) = guard.as_mut() {
            if alive(proc) {
                return Ok(snapshot(proc));
            }
            // 已死：清掉旧记录（不杀，进程已经没了）
            *guard = None;
        }
    }

    let paths = HostPaths::for_app(&app)?;
    // 启动是阻塞活，放线程池，别卡 UI
    let proc = tauri::async_runtime::spawn_blocking(move || spawn(&paths))
        .await
        .map_err(|e| format!("启动任务失败：{e}"))??;

    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    let snap = snapshot(&proc);
    *guard = Some(proc);
    Ok(snap)
}

/// 查状态（不启动）
#[tauri::command]
#[allow(non_snake_case)]
pub fn pluginHost_status(state: tauri::State<'_, PluginHostState>) -> CmdResult<Value> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    let mut dead = false;
    let snap = match guard.as_mut() {
        Some(proc) => {
            if alive(proc) {
                Some(snapshot(proc))
            } else {
                dead = true;
                None
            }
        }
        None => None,
    };
    if dead {
        *guard = None;
    }
    Ok(snap.unwrap_or_else(|| json!({ "state": "stopped" })))
}

/// 停掉进程（应用退出时也会调）
#[tauri::command]
#[allow(non_snake_case)]
pub fn pluginHost_stop(state: tauri::State<'_, PluginHostState>) -> CmdResult<bool> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(mut proc) = guard.take() {
        let _ = proc.child.kill();
        let _ = proc.child.wait();
    }
    Ok(true)
}

/// 应用退出钩子：只停进程，不碰其它状态
pub fn shutdown(app: &tauri::AppHandle) {
    let state = app.state::<PluginHostState>();
    let mut guard = match state.0.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(mut proc) = guard.take() {
        let _ = proc.child.kill();
        let _ = proc.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个只含一个最简插件的目录
    fn test_paths(tag: &str) -> HostPaths {
        let root = std::env::temp_dir().join(format!("leafy-host-{tag}-{}", now_ms()));
        let plugins = root.join("plugins");
        std::fs::create_dir_all(plugins.join("demo")).unwrap();
        std::fs::write(
            plugins.join("demo/plugin.json"),
            r#"{"id":"demo","name":"演示","version":"0.0.1","main":"main.js"}"#,
        )
        .unwrap();
        HostPaths {
            node: PathBuf::from("node"),
            script: Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugin-host/host.mjs"),
            plugins_dir: plugins,
            log_file: root.join("host.log"),
        }
    }

    #[test]
    fn spawn_reads_ready_line_and_reports_live() {
        let paths = test_paths("ready");
        let mut proc = spawn(&paths).expect("应能拉起插件进程并读到握手行");
        assert!(proc.ready.ready, "握手行 ready 应为 true");
        assert!(proc.ready.port > 0, "端口应已分配");
        assert_eq!(proc.ready.protocol, 1);
        assert!(!proc.ready.token.is_empty());
        assert!(alive(&mut proc), "刚拉起的进程应存活");

        // 停掉之后应判定为不可用
        let _ = proc.child.kill();
        let _ = proc.child.wait();
        assert!(!alive(&mut proc), "kill 之后 alive 应为 false");
    }

    #[test]
    fn missing_node_is_a_clear_error() {
        let mut paths = test_paths("nonode");
        paths.node = PathBuf::from("definitely-not-a-real-node-binary");
        let err = match spawn(&paths) {
            Ok(_) => panic!("不存在的 node 不应启动成功"),
            Err(e) => e,
        };
        assert!(err.contains("启动插件进程失败"), "错误信息应说明启动失败：{err}");
    }
}
