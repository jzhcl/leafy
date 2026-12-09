//! 插件进程管家：进程的唯一所有者，也是渲染端到插件进程的透明转发层。
//!
//! 边界（与插件进程 / 渲染端的分工）：
//!  - 插件的一切数据与业务都在 Node 进程里；这里**不解析**业务载荷，
//!    只转发 JSON-RPC 信封并区分「传输失败」与「插件返回的业务错误」。
//!  - 端口 / token 是进程的内部实现细节，只留在本模块，不交给渲染端；
//!    渲染端只认 `pluginHost_call`，不感知连接信息与进程生死。
//!  - 幂等：`ensure_inner` 把「查活 → 清槽 → spawn → 写入」做成临界区，并发只起一个进程。
//!  - 生命周期：应用退出时停掉；父进程被强杀时，host.mjs 会因为 stdin 关闭而自行退出。

use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

/// 就绪握手超时：host.mjs 监听成功即打印，正常几毫秒；给足冷启动余量
const READY_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次 RPC 超时：插件内部再慢也不该拖住 UI
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
/// 连续重连上限：达到后不再拉起，避免坏进程被无限重启
const MAX_RECONNECTS: u32 = 3;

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

/// 进程槽 + 连续重连计数（计数按 state 隔离，便于单测并行互不干扰）
#[derive(Default)]
pub struct PluginHostState(pub Mutex<Option<HostProc>>, pub AtomicU32);

/// 启动串行锁：`ensure` 的「查活 → spawn → 写入」必须整体互斥，
/// 否则两个并发调用会同时看到空槽、各起一个进程，先写入的会沦为孤儿。
static START_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 重连串行锁：并发失败者共享一次重连，先到者重启进程，后到者拿新连接重试。
static RECONNECT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 拉起进程所需的三样东西（显式传入，便于单测不依赖 AppHandle）
#[derive(Clone)]
pub struct HostPaths {
    pub node: PathBuf,
    pub script: PathBuf,
    pub plugins_dir: PathBuf,
    /// app_data 目录：日志统一写进其下的 logs/YYYY-MM-DD.log
    pub app_data: PathBuf,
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

/// host 侧日志形如 `[INFO] ...` / `[WARN] ...` / `[ERROR] ...`；
/// 没有合法前缀的按 INFO 处理，保证任何输出都不丢。
fn split_level(text: &str) -> (&str, &str) {
    let Some(rest) = text.strip_prefix('[') else {
        return ("INFO", text);
    };
    let Some(end) = rest.find(']') else {
        return ("INFO", text);
    };
    let level = &rest[..end];
    if matches!(level, "INFO" | "WARN" | "ERROR" | "DEBUG" | "VERBOSE") {
        (level, rest[end + 1..].trim_start())
    } else {
        ("INFO", text)
    }
}

/// 把子进程的一条输出流逐行转进统一日志，直到 EOF。
fn forward_logs<R: BufRead>(reader: &mut R, app_data: &std::path::Path) {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = line.trim_end();
                if text.is_empty() {
                    continue;
                }
                let (level, message) = split_level(text);
                crate::append_log(app_data, level, "PluginHost", message);
            }
        }
    }
}

/// Node 可执行文件：优先系统 node（版本由 host 侧自检）；没有就报「未找到运行时」。
///
/// 两个坑：
///  - 探测子进程**必须**带 `CREATE_NO_WINDOW`。GUI 应用拉控制台子进程会弹黑窗，
///    而 `for_app` 在 `pluginHost_ensure` / `pluginHost_call` 里各调一次，
///    少了这个标志就是启动时连闪黑框、之后每次插件请求再闪一次。
///  - 结果缓存进 `OnceLock`：探测是纯环境事实，运行期不会变，没必要每次调用都起一个进程。
fn resolve_node() -> Option<PathBuf> {
    static PROBED: OnceLock<Option<PathBuf>> = OnceLock::new();
    PROBED
        .get_or_init(|| {
            let mut probe = Command::new("node");
            probe
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                probe.creation_flags(CREATE_NO_WINDOW);
            }
            probe.status().is_ok().then(|| PathBuf::from("node"))
        })
        .clone()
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

        Ok(Self {
            node,
            script,
            plugins_dir,
            app_data: data,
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
    let stdout_log_dir = paths.app_data.clone();

    // 读握手行：放到线程里，避免 host 启动异常时把调用方永久挂住。
    // 握手之后的 stdout 继续转发，插件代码往 stdout 打日志也能被看到。
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => {
                let _ = tx.send(Err("插件进程在握手前就退出了".to_string()));
            }
            Ok(_) => {
                let _ = tx.send(Ok(line));
                forward_logs(&mut reader, &stdout_log_dir);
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

    // host 的日志都走 stderr → 与渲染端共用同一个按天日志文件
    if let Some(err) = stderr {
        let app_data = paths.app_data.clone();
        std::thread::spawn(move || {
            forward_logs(&mut BufReader::new(err), &app_data);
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
// 透明转发：渲染端 → 管家 → 插件进程
// ============================================================

/// 传输失败才值得重连；插件返回的 `error` 是业务结果，不能当成进程死了。
enum RpcError {
    Transport(String),
    Business(String),
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(RPC_TIMEOUT)
            .build()
            .unwrap_or_else(|e| panic!("构造插件进程 HTTP 客户端失败：{e}"))
    })
}

/// 当前连接端口，作为「这一代进程」的标记：判断失败后是否已被别的调用重连过。
fn current_port(state: &PluginHostState) -> Option<u16> {
    let guard = state.0.lock().ok()?;
    guard.as_ref().map(|proc| proc.ready.port)
}

/// 停掉并清槽。`Child::drop` 不会 kill，必须显式处理，否则会留孤儿进程。
fn stop_current(state: &PluginHostState) -> CmdResult<()> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(mut proc) = guard.take() {
        let _ = proc.child.kill();
        let _ = proc.child.wait();
    }
    Ok(())
}

/// 单次 RPC：只发请求，不自愈；业务错误与传输错误分开返回。
async fn rpc_once(
    info: &Value,
    method: &str,
    params: Option<Value>,
    app_data: &Path,
) -> Result<Value, RpcError> {
    let port = info
        .get("port")
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::Transport("连接信息缺少 port".to_string()))?;
    let token = info
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::Transport("连接信息缺少 token".to_string()))?;
    let body = json!({ "id": now_ms(), "method": method, "params": params });

    let response = http_client()
        .post(format!("http://127.0.0.1:{port}/rpc"))
        .header("x-leafy-token", token)
        .json(&body)
        .send()
        .await
        .map_err(|e| RpcError::Transport(e.to_string()))?;
    let payload: Value = response
        .json()
        .await
        .map_err(|e| RpcError::Transport(e.to_string()))?;

    if let Some(err) = payload.get("error") {
        let message = err
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err.get("code").and_then(Value::as_str))
            .unwrap_or("插件调用失败")
            .to_string();
        crate::append_log(app_data, "WARN", "PluginHost", &format!("{method} 返回错误：{message}"));
        return Err(RpcError::Business(message));
    }
    Ok(payload.get("result").cloned().unwrap_or(Value::Null))
}

/// 业务调用的统一入口：确保进程 → 转发 → 传输失败时共享重连并重试一次。
/// 业务错误原样上抛，不重启进程、不计入重连上限。
async fn call_inner(
    state: &PluginHostState,
    paths: &HostPaths,
    method: &str,
    params: Option<Value>,
) -> CmdResult<Value> {
    let info = ensure_inner(state, paths).await?;
    match rpc_once(&info, method, params.clone(), &paths.app_data).await {
        Ok(value) => {
            state.1.store(0, Ordering::SeqCst);
            Ok(value)
        }
        Err(RpcError::Business(msg)) => {
            state.1.store(0, Ordering::SeqCst);
            Err(msg)
        }
        Err(RpcError::Transport(msg)) => {
            crate::append_log(
                &paths.app_data,
                "WARN",
                "PluginHost",
                &format!("{method} 连接失效：{msg}"),
            );
            let _reconnect = RECONNECT_LOCK.lock().await;

            // 端口没变说明还没有别人重连过：本调用负责计数并重启这一代进程。
            // 端口变了则直接复用新连接重试，不重复计数、也不重复拉进程。
            if current_port(state) == info.get("port").and_then(Value::as_u64).map(|p| p as u16) {
                let failures = state.1.load(Ordering::SeqCst);
                if failures >= MAX_RECONNECTS {
                    let message = format!(
                        "{method} 连续 {failures} 次重连失败，停止尝试"
                    );
                    crate::append_log(&paths.app_data, "ERROR", "PluginHost", &message);
                    return Err(message);
                }
                let failures = failures + 1;
                state.1.store(failures, Ordering::SeqCst);
                crate::append_log(
                    &paths.app_data,
                    "WARN",
                    "PluginHost",
                    &format!("重连插件进程（连续 {failures}/{MAX_RECONNECTS}）"),
                );
                stop_current(state)?;
            }

            let fresh = ensure_inner(state, paths).await?;
            match rpc_once(&fresh, method, params, &paths.app_data).await {
                Ok(value) => {
                    state.1.store(0, Ordering::SeqCst);
                    Ok(value)
                }
                Err(RpcError::Business(msg)) => {
                    state.1.store(0, Ordering::SeqCst);
                    Err(msg)
                }
                Err(RpcError::Transport(msg)) => Err(format!("{method} 重连后仍失败：{msg}")),
            }
        }
    }
}

// ============================================================
// Tauri 命令
// ============================================================

/// 确保插件进程在跑（幂等，并发只起一个）。
/// 查活 / 清槽 / spawn / 写入全程持有 START_LOCK，作为一个不可分割的临界区：
/// 第二个并发调用会在锁上排队，拿到锁时第一个已经写好槽，直接复用。
async fn ensure_inner(state: &PluginHostState, paths: &HostPaths) -> CmdResult<Value> {
    let _start = START_LOCK.lock().await;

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

    // 启动是阻塞活，放线程池，别卡 UI
    let spawn_paths = paths.clone();
    let proc = tauri::async_runtime::spawn_blocking(move || spawn(&spawn_paths))
        .await
        .map_err(|e| format!("启动任务失败：{e}"))??;

    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    let snap = snapshot(&proc);
    *guard = Some(proc);
    Ok(snap)
}

#[tauri::command]
#[allow(non_snake_case)]
pub async fn pluginHost_ensure(
    app: tauri::AppHandle,
    state: tauri::State<'_, PluginHostState>,
) -> CmdResult<Value> {
    let paths = HostPaths::for_app(&app)?;
    ensure_inner(state.inner(), &paths).await
}

/// 插件业务调用：渲染端唯一的插件入口。管家只转发信封，不解析业务数据。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn pluginHost_call(
    app: tauri::AppHandle,
    state: tauri::State<'_, PluginHostState>,
    method: String,
    params: Option<Value>,
) -> CmdResult<Value> {
    let paths = HostPaths::for_app(&app)?;
    call_inner(state.inner(), &paths, &method, params).await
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
            app_data: root,
        }
    }

    #[test]
    fn concurrent_ensure_starts_only_one_process() {
        let paths = test_paths("concurrent");
        let state = PluginHostState::default();
        std::thread::scope(|scope| {
            let a = scope.spawn(|| tauri::async_runtime::block_on(ensure_inner(&state, &paths)));
            let b = scope.spawn(|| tauri::async_runtime::block_on(ensure_inner(&state, &paths)));
            let ra = a.join().unwrap().expect("第一次 ensure 应成功");
            let rb = b.join().unwrap().expect("第二次 ensure 应成功");
            assert_eq!(ra["pid"], rb["pid"], "并发 ensure 必须复用同一个进程");
            assert_eq!(ra["port"], rb["port"], "端口也应一致");
        });
        // 测试进程显式回收（Child::drop 不会 kill）
        let mut guard = state.0.lock().unwrap();
        if let Some(mut proc) = guard.take() {
            let _ = proc.child.kill();
            let _ = proc.child.wait();
        }
    }

    #[test]
    fn spawn_reads_ready_line_and_reports_live() {
        let paths = test_paths("ready");
        let mut proc = spawn(&paths).expect("应能拉起插件进程并读到握手行");
        assert!(proc.ready.ready, "握手行 ready 应为 true");
        assert!(proc.ready.port > 0, "端口应已分配");
        // 协议 3 = setup(ctx) + 运行时注册命令/provider + dispose 生命周期
        assert_eq!(proc.ready.protocol, 3);
        assert!(!proc.ready.token.is_empty());
        assert!(alive(&mut proc), "刚拉起的进程应存活");

        // stderr 转发线程是异步的：轮询等它把启动日志写进统一按天日志
        let daily = paths.app_data.join("logs").join(format!("{}.log", chrono::Local::now().format("%Y-%m-%d")));
        let mut logged = false;
        for _ in 0..100 {
            if std::fs::read_to_string(&daily).map(|s| s.contains("[INFO] [PluginHost] 插件目录")).unwrap_or(false) {
                logged = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(logged, "host 启动日志应落到统一按天日志：{}", daily.display());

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

    #[test]
    fn host_log_levels_are_parsed() {
        assert_eq!(split_level("[ERROR] boom"), ("ERROR", "boom"));
        assert_eq!(split_level("[WARN] careful"), ("WARN", "careful"));
        assert_eq!(split_level("plain line"), ("INFO", "plain line"));
        assert_eq!(split_level("[unknown] weird"), ("INFO", "[unknown] weird"));
    }

    #[test]
    fn plugin_log_lands_in_the_shared_daily_file() {
        let root = std::env::temp_dir().join(format!("leafy-log-{}", now_ms()));
        crate::append_log(&root, "WARN", "PluginHost", "demo warning");
        let file = root.join("logs").join(format!("{}.log", chrono::Local::now().format("%Y-%m-%d")));
        let content = std::fs::read_to_string(file).expect("应写出按天日志");
        assert!(content.contains("[WARN] [PluginHost] demo warning"), "内容：{content}");
    }

    #[test]
    fn transport_failure_restarts_and_retries() {
        let paths = test_paths("transport");
        let state = PluginHostState::default();
        tauri::async_runtime::block_on(async {
            let before = ensure_inner(&state, &paths).await.expect("首次 ensure 应成功");
            // 进程仍活着但连接已失效：直接把槽里的端口改坏，走真实传输失败分支
            state.0.lock().unwrap().as_mut().unwrap().ready.port = 1;

            let result = call_inner(&state, &paths, "__ping", None)
                .await
                .expect("连接失效后应重连并重试成功");
            assert_eq!(result["code"], 200, "应拿到结构化成功响应");
        assert_eq!(result["data"]["pong"], true, "应拿到插件的真实业务结果");
            assert_eq!(state.1.load(Ordering::SeqCst), 0, "成功后失败计数应清零");
            let after = ensure_inner(&state, &paths).await.expect("重连后进程应存活");
            assert_ne!(after["port"], before["port"], "重连应换新进程 / 新端口");
            stop_current(&state).ok();
        });
    }

    #[test]
    fn structured_business_error_does_not_restart_the_process() {
        let paths = test_paths("business");
        let state = PluginHostState::default();
        tauri::async_runtime::block_on(async {
            let before = ensure_inner(&state, &paths).await.expect("首次 ensure 应成功");
            // 业务失败也走 result（code:400），由渲染端 client 判 code 抛错；
            // Rust 管家只做透明转发，不解析业务 code。
            let value = call_inner(&state, &paths, "unknown.method", None)
                .await
                .expect("未知方法应返回结构化业务错误");
            assert_eq!(value["code"], 400);
            assert!(value["msg"].as_str().unwrap_or("").contains("未知方法"), "错误应来自插件：{value}");
            let after = ensure_inner(&state, &paths).await.expect("进程应仍在");
            assert_eq!(after["pid"], before["pid"], "业务错误不能重启进程");
            assert_eq!(state.1.load(Ordering::SeqCst), 0, "业务错误不计入重连上限");
            stop_current(&state).ok();
        });
    }

    /// 假宿主：握手成功但端口没有监听者，用来稳定制造传输失败。
    fn fake_paths(tag: &str) -> HostPaths {
        let root = std::env::temp_dir().join(format!("leafy-fake-{tag}-{}", now_ms()));
        let plugins = root.join("plugins");
        std::fs::create_dir_all(&plugins).unwrap();
        let script = root.join("fake-host.mjs");
        std::fs::write(
            &script,
            r#"
const i = process.argv.indexOf('--token')
const token = i >= 0 ? process.argv[i + 1] : 'x'
process.stdout.write(JSON.stringify({ ready: true, protocol: 1, port: 1, token, pid: process.pid }) + '\n')
process.stdin.resume()
setInterval(() => {}, 1000)
"#,
        )
        .unwrap();
        HostPaths {
            node: PathBuf::from("node"),
            script,
            plugins_dir: plugins,
            app_data: root,
        }
    }

    #[test]
    fn reconnect_stops_after_three_failures() {
        let paths = fake_paths("limit");
        let state = PluginHostState::default();
        for i in 0..3 {
            let err = tauri::async_runtime::block_on(call_inner(&state, &paths, "__ping", None))
                .expect_err("每次重连后仍应失败");
            assert!(err.contains("重连后仍失败"), "第 {} 次：{err}", i + 1);
        }
        let err = tauri::async_runtime::block_on(call_inner(&state, &paths, "__ping", None))
            .expect_err("第 4 次应停止重连");
        assert!(err.contains("停止尝试"), "应报告停止重连：{err}");
        assert_eq!(state.1.load(Ordering::SeqCst), 3, "计数停在 3");
        stop_current(&state).ok();
    }
}
