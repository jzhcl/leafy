//! 插件进程管家：进程的唯一所有者，也是渲染端到插件进程的透明转发层。
//!
//! 边界（与插件进程 / 渲染端的分工）：
//!  - 插件的一切数据与业务都在 Node 进程里；这里**不解析**业务载荷，
//!    只转发协议帧并区分「传输失败」与「插件返回的业务错误」。
//!  - 传输是 stdio 自定义协议：
//!      stdin  ← req / ack / exit；stdout → ready / res / push；stderr = 崩溃兜底日志。
//!  - 启动是异步的：请求到来时进程已就绪 → 直接转发；未就绪 → 后台拉起，
//!    最多等 PROBE_WINDOW（2s），等不到就回 {code:500, msg:"launching"/"preparing"}。
//!  - 熔断：连续启动失败 MAX_FAILURES 次后不再自动拉起，直到下一次「传输失败」
//!    证据（进程曾活着）或用户手动重试。
//!  - 生命周期：应用退出先发 exit 帧让插件 dispose，超时再强杀；
//!    父进程被强杀时 stdin 关闭，插件自行退出，不留孤儿。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, BufWriter, Write as IoWrite};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
#[cfg(test)]
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tokio::sync::oneshot;

/// 就绪握手超时：host.mjs 装配完即打印
const READY_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次 req 超时
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
/// 请求路径上的探测窗口：进程没就绪时最多等这么久，超过就回「启动中」。
const PROBE_WINDOW: Duration = Duration::from_secs(2);
/// 连续启动失败上限：达到后不再自动拉起，避免坏环境被无限重试
const MAX_FAILURES: u32 = 3;
/// 插件推送等渲染端回执的上限；超时由 Rust 回失败 ack 并记日志
const PUSH_ACK_TIMEOUT: Duration = Duration::from_secs(3);
/// 主窗收到插件推送的事件名
pub const PUSH_EVENT: &str = "leafy:plugin-push";

/// 宿主注入的「推送到主窗」回调。
/// 返回 Err 表示主窗不在或 emit 失败，由管家回失败 ack。
pub type PushEmitter = Box<dyn Fn(u64, String, Value) -> Result<(), String> + Send + Sync>;

type CmdResult<T> = Result<T, String>;

/// 就绪帧（host.mjs 的 stdout 第一行）：{ "type": "ready", "pid": 123 }
fn parse_ready(line: &str) -> CmdResult<u32> {
    let frame: Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("握手行不是合法 JSON：{e}（原文：{}）", line.trim()))?;
    if frame.get("type").and_then(Value::as_str) != Some("ready") {
        return Err(format!("握手行不是 ready 帧：{}", line.trim()));
    }
    frame.get("pid")
        .and_then(Value::as_u64)
        .map(|p| p as u32)
        .ok_or_else(|| "ready 帧缺少 pid".to_string())
}

/// 一个活着的插件进程
pub(crate) struct HostProc {
    child: Child,
    /// 当前这一代进程的协议通道；Arc 让读线程、请求路径、推送回执共享
    channel: Arc<Channel>,
    pid: u32,
}

/// 启动阶段的细分：请求到来但进程未就绪时，据此告诉渲染端在等什么。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Idle,
    /// 正在解析 / 下载 Node 运行时（可能分钟级）
    Preparing,
    /// 运行时已就绪，进程正在启动、等握手
    Launching,
}

/// 管家状态：进程槽 + 启动阶段 + 连续失败计数 + 最近一次失败原因。
/// 「读阶段 → 决定是否派发启动」必须原子，否则并发请求会各起一个进程。
#[derive(Default)]
pub struct PluginHostState(pub Arc<HostShared>);

#[derive(Default)]
pub struct HostShared {
    inner: Mutex<Inner>,
    /// 就绪信号：启动任务完成（无论成败）时广播，探测窗口内的请求靠它提前醒来
    ready_signal: tokio::sync::Notify,
    /// 当前一代进程的通道（push 回执写回用；kill 时置 None）
    channel: Mutex<Option<Arc<Channel>>>,
    /// 宿主注入的推送出口；setup 里装一次。None = 宿主主窗未就绪
    push_emit: OnceLock<PushEmitter>,
    /// 在途推送：id → 等渲染端回执的通道
    pending_push: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
}

#[derive(Default)]
struct Inner {
    proc: Option<HostProc>,
    /// Some = 有启动任务在跑，值即它进行到哪一步
    phase: Option<Phase>,
    failures: u32,
    last_error: Option<String>,
}

/// 传输失败才值得重连
#[derive(Debug)]
enum RpcError {
    Transport(String),
    Business(String),
}

/// 一条 stdio 协议通道：给 stdin 的写口 + 在途 req 表。
/// 请求/响应可以任意交错，靠自增 id 配对；EOF 时统一把在途 req 判为传输失败。
pub(crate) struct Channel {
    lines: mpsc::Sender<String>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>>,
    next_id: AtomicU64,
}

impl Channel {
    fn send_frame(&self, frame: &Value) -> Result<(), String> {
        self.lines
            .send(frame.to_string())
            .map_err(|_| "插件进程 stdin 已关闭".to_string())
    }

    fn resolve(&self, id: u64, outcome: Result<Value, RpcError>) -> bool {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(outcome);
            true
        } else {
            false
        }
    }

    /// stdout EOF / 主动停进程：把在途 req 立刻判失败，避免它们干等 15s 超时
    fn fail_all(&self, reason: &str) {
        let mut guard = self.pending.lock().unwrap();
        for (_, tx) in guard.drain() {
            let _ = tx.send(Err(RpcError::Transport(reason.to_string())));
        }
    }
}

impl HostShared {
    fn notify_ready(&self) {
        self.ready_signal.notify_waiters();
    }

    /// stdout EOF：只清掉「同一代进程」的槽，避免误伤刚重连的新进程
    fn on_channel_eof(&self, channel: &Arc<Channel>) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let same = guard
            .proc
            .as_ref()
            .map(|p| Arc::ptr_eq(&p.channel, channel))
            .unwrap_or(false);
        if same {
            kill_slot(&mut guard, &self.channel);
            self.notify_ready();
        }
    }
}

/// EOF 的宿主日志（读线程带 app_data 记）
fn log_eof(app_data: &Path) {
    crate::append_log(app_data, "WARN", "PluginHost", "插件进程 stdout 已关闭");
}

/// 拉起进程所需的路径（显式传入，便于单测不依赖 AppHandle）
#[derive(Clone)]
pub struct HostPaths {
    pub node: PathBuf,
    /// node 来源（system = 全局，bundled = 内置），启动参数传给插件进程用于宿主展示
    pub runtime_kind: String,
    pub script: PathBuf,
    pub plugins_dir: PathBuf,
    /// app_data 目录：宿主日志与其下 logs/ 给插件落自己的日志
    pub app_data: PathBuf,
}

#[cfg(test)]
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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

/// 把 stderr 逐行转进宿主统一日志，直到 EOF（stderr 现在只是崩溃兜底）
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

/// host.mjs 位置：仅 debug 构建使用仓库里那份，发布包一律走资源目录。
/// 必须按构建类型区分，不能只看路径是否存在 —— 本机构建 release 时
/// CARGO_MANIFEST_DIR 仍指向仓库，否则装好的包会偷偷用源码目录，掩盖打包缺文件。
fn resolve_script() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugin-host/host.mjs");
        if dev.exists() {
            return Some(dev);
        }
    }
    None
}

impl HostPaths {
    pub fn for_app_base(app: &tauri::AppHandle) -> CmdResult<Self> {
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let plugins_dir = data.join("plugins");
        std::fs::create_dir_all(&plugins_dir).map_err(|e| format!("创建插件目录失败：{e}"))?;

        let script = resolve_script()
            .or_else(|| app.path().resource_dir().ok().map(|d| d.join("plugin-host/host.mjs")))
            .ok_or_else(|| "找不到插件进程脚本 host.mjs".to_string())?;
        if !script.exists() {
            return Err(format!("找不到插件进程脚本：{}", script.display()));
        }

        Ok(Self {
            node: PathBuf::new(), // 由启动任务的 resolve_paths 填
            runtime_kind: String::new(),
            script,
            plugins_dir,
            app_data: data,
        })
    }
}

/// 起一个进程、接上 stdio 协议、等 ready 首帧
fn spawn(paths: &HostPaths, host: &Arc<HostShared>) -> CmdResult<HostProc> {
    let mut cmd = Command::new(&paths.node);
    cmd.arg(&paths.script)
        .arg("--plugins-dir")
        .arg(&paths.plugins_dir)
        .arg("--log-dir")
        .arg(paths.app_data.join("logs"))
        .arg("--runtime-kind")
        .arg(&paths.runtime_kind)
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
    let stdin = child.stdin.take().ok_or_else(|| "拿不到插件进程 stdin".to_string())?;
    let stdout = child.stdout.take().ok_or_else(|| "拿不到插件进程 stdout".to_string())?;
    let stderr = child.stderr.take();

    // stderr 从一开始就接管：握手前崩溃（缺依赖 / 脚本语法错等）也要把原因写进宿主日志，
    // 否则只剩「握手前就退出了」，真实报错随管道一起丢掉。
    if let Some(err) = stderr {
        let app_data = paths.app_data.clone();
        std::thread::spawn(move || {
            forward_logs(&mut BufReader::new(err), &app_data);
        });
    }

    // 写线程独占 stdin：所有帧先经 lines 通道排队，串行写 + 立即 flush。
    // lines 的 tx 全被丢弃时循环结束、BufWriter drop → stdin 关闭 → 插件自行退出。
    let (line_tx, line_rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut writer = BufWriter::new(stdin);
        for line in line_rx {
            if writeln!(writer, "{line}").and_then(|_| writer.flush()).is_err() {
                break;
            }
        }
    });

    let channel = Arc::new(Channel {
        lines: line_tx,
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
    });

    // 读线程：第一行是 ready 帧，之后进入常驻协议循环直到 EOF
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    let read_channel = Arc::clone(&channel);
    let read_host = Arc::clone(host);
    let read_app = paths.app_data.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => {
                let _ = tx.send(Err("插件进程在握手前就退出了".to_string()));
            }
            Ok(_) => {
                let _ = tx.send(Ok(line));
                protocol_loop(&mut reader, &read_channel, &read_host, &read_app);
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
    let pid = match parse_ready(&first) {
        Ok(pid) => pid,
        Err(e) => {
            let _ = child.kill();
            return Err(e);
        }
    };

    Ok(HostProc { child, channel, pid })
}

/// stdout 常驻协议循环：res 按 id 配对；push 交给宿主出口；未知帧记日志不打断
fn protocol_loop<R: BufRead>(
    reader: &mut R,
    channel: &Arc<Channel>,
    host: &Arc<HostShared>,
    app_data: &Path,
) {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = line.trim();
                if text.is_empty() {
                    continue;
                }
                let frame: Value = match serde_json::from_str(text) {
                    Ok(v) => v,
                    Err(e) => {
                        crate::append_log(app_data, "WARN", "PluginHost", &format!("非法协议帧：{e}"));
                        continue;
                    }
                };
                match frame.get("type").and_then(Value::as_str) {
                    Some("res") => {
                        let id = frame.get("id").and_then(Value::as_u64).unwrap_or(0);
                        let outcome = if let Some(err) = frame.get("error") {
                            let message = err
                                .get("message")
                                .and_then(Value::as_str)
                                .or_else(|| err.get("code").and_then(Value::as_str))
                                .unwrap_or("插件调用失败")
                                .to_string();
                            crate::append_log(
                                app_data,
                                "WARN",
                                "PluginHost",
                                &format!("res {id} 返回框架错误：{message}"),
                            );
                            Err(RpcError::Business(message))
                        } else {
                            Ok(frame.get("result").cloned().unwrap_or(Value::Null))
                        };
                        if !channel.resolve(id, outcome) {
                            crate::append_log(
                                app_data,
                                "WARN",
                                "PluginHost",
                                &format!("收到迟到/无主的 res：id={id}"),
                            );
                        }
                    }
                    Some("push") => handle_push(&frame, channel, host, app_data),
                    other => {
                        crate::append_log(
                            app_data,
                            "WARN",
                            "PluginHost",
                            &format!("未知协议帧类型：{other:?}"),
                        );
                    }
                }
            }
        }
    }
    log_eof(app_data);
    channel.fail_all("插件进程 stdout 已关闭");
    host.on_channel_eof(channel);
}

/// 插件主动推送：转 emit 主窗 → 等渲染端回执（3s）→ 写 ack 帧。
/// 读线程是 std::thread，不能 await，故派发一个 async 任务；多条 push 互不阻塞。
fn handle_push(frame: &Value, channel: &Arc<Channel>, host: &Arc<HostShared>, app_data: &Path) {
    let id = frame.get("id").and_then(Value::as_u64).unwrap_or(0);
    let method = frame.get("method").and_then(Value::as_str).unwrap_or("").to_string();
    let params = frame.get("params").cloned().unwrap_or(Value::Null);
    let channel = Arc::clone(channel);
    let host = Arc::clone(host);
    let app_data = app_data.to_path_buf();
    tauri::async_runtime::spawn(async move {
        dispatch_push(id, method, params, &channel, &host, &app_data).await;
    });
}

/// 统一失败出口：回失败 ack + 记宿主日志（三种未响应情形都走这里）
fn fail_push(id: u64, reason: &str, channel: &Channel, app_data: &Path) {
    crate::append_log(app_data, "WARN", "PluginHost", &format!("插件推送回执失败（id={id}）：{reason}"));
    let _ = channel.send_frame(&json!({ "type": "ack", "id": id, "error": reason }));
}

async fn dispatch_push(
    id: u64,
    method: String,
    params: Value,
    channel: &Channel,
    host: &HostShared,
    app_data: &Path,
) {
    let (tx, rx) = oneshot::channel();
    host.pending_push.lock().unwrap().insert(id, tx);

    // ① 宿主还没接线（主窗未就绪）/ emit 失败：立即失败，不等 3s
    let reason = match host.push_emit.get() {
        None => Some(format!("宿主主窗未就绪，无法处理推送 {method}")),
        Some(emit) => match emit(id, method.clone(), params) {
            Ok(()) => None,
            Err(e) => Some(format!("推送到主窗失败：{e}")),
        },
    };
    if let Some(reason) = reason {
        host.pending_push.lock().unwrap().remove(&id);
        fail_push(id, &reason, channel, app_data);
        return;
    }

    // ② 渲染端没装 handler / 没返回响应 / 返回得太慢：3s 超时统一兜底
    wait_push_ack(id, &method, rx, channel, host, app_data).await;
}

/// 等渲染端回执并写 ack；注册 pending 由调用方（dispatch_push）完成。
/// 单测直接调这里即可模拟「渲染端回了 / 明确报错 / 一直不回」三种情形。
async fn wait_push_ack(
    id: u64,
    method: &str,
    rx: oneshot::Receiver<Result<Value, String>>,
    channel: &Channel,
    host: &HostShared,
    app_data: &Path,
) {
    match tokio::time::timeout(PUSH_ACK_TIMEOUT, rx).await {
        Ok(Ok(Ok(result))) => {
            // 成功回执无需 WARN，按协议原样写回插件
            let _ = channel.send_frame(&json!({ "type": "ack", "id": id, "result": result }));
        }
        Ok(Ok(Err(message))) => {
            // 渲染端 handler 主动抛错：原样带回插件
            let reason = format!("渲染端处理 {method} 失败：{message}");
            fail_push(id, &reason, channel, app_data);
        }
        Ok(Err(_)) | Err(_) => {
            host.pending_push.lock().unwrap().remove(&id);
            fail_push(
                id,
                &format!("渲染端未在 {}s 内响应 {method}", PUSH_ACK_TIMEOUT.as_secs()),
                channel,
                app_data,
            );
        }
    }
}

/// 渲染端回执的直接落点（命令层转调这里），返回是否命中在途推送。
fn resolve_push_ack(host: &HostShared, id: u64, result: Option<Value>, error: Option<String>) -> bool {
    let tx = host.pending_push.lock().ok().and_then(|mut g| g.remove(&id));
    let Some(tx) = tx else { return false };
    let _ = match error {
        Some(message) => tx.send(Err(message)),
        None => tx.send(Ok(result.unwrap_or(Value::Null))),
    };
    true
}

/// 渲染端回执落点：按 id 唤醒在途 push，把结果或错误交给 dispatch_push 写 ack。
#[tauri::command]
#[allow(non_snake_case)]
pub fn pluginHost_ack(
    state: tauri::State<'_, PluginHostState>,
    id: u64,
    result: Option<Value>,
    error: Option<String>,
) -> bool {
    resolve_push_ack(&state.0, id, result, error)
}

/// setup 里安装「推送到主窗」的回调，只装一次。
/// 管家不持有 AppHandle：GUI 依赖留在 lib.rs 装配层，管家核心保持可测。
pub fn install(app: &tauri::AppHandle, emitter: PushEmitter) {
    let state = app.state::<PluginHostState>();
    let _ = state.0.push_emit.set(emitter);
}

fn alive(proc: &mut HostProc) -> bool {
    matches!(proc.child.try_wait(), Ok(None))
}

// ============================================================
// 透明转发：渲染端 → 管家 → 插件进程
// ============================================================

/// 单次 req：注册 id → 写帧 → 等 res；业务错误与传输错误分开返回。
async fn rpc_once(
    channel: &Arc<Channel>,
    method: &str,
    params: Option<Value>,
    config: Option<Value>,
) -> Result<Value, RpcError> {
    let id = channel.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    channel.pending.lock().unwrap().insert(id, tx);

    let frame = json!({ "type": "req", "id": id, "method": method, "params": params, "config": config });
    if let Err(e) = channel.send_frame(&frame) {
        channel.pending.lock().unwrap().remove(&id);
        return Err(RpcError::Transport(e));
    }

    match tokio::time::timeout(RPC_TIMEOUT, rx).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_)) => Err(RpcError::Transport("响应通道已关闭".to_string())),
        Err(_) => {
            channel.pending.lock().unwrap().remove(&id);
            Err(RpcError::Transport(format!("请求 {method} 超时（{}s）", RPC_TIMEOUT.as_secs())))
        }
    }
}

/// 业务调用的统一入口：就绪 → 转发；未就绪 → 派发启动 + 探测窗口内等就绪。
/// 传输失败 = 进程死了的确凿证据：清槽、失败计数清零、重走启动流程（回 launching）。
async fn call_inner(
    state: &Arc<HostShared>,
    paths: &HostPaths,
    method: &str,
    params: Option<Value>,
    config: Option<Value>,
) -> CmdResult<Value> {
    let info = match wait_ready(state, paths).await {
        Ok(info) => info,
        Err(pending) => return Ok(pending),
    };
    match rpc_once(&info, method, params.clone(), config.clone()).await {
        Ok(value) => {
            state.inner.lock().map(|mut g| g.failures = 0).ok();
            Ok(value)
        }
        Err(RpcError::Business(msg)) => Err(msg),
        Err(RpcError::Transport(msg)) => {
            crate::append_log(
                &paths.app_data,
                "WARN",
                "PluginHost",
                &format!("{method} 传输失效：{msg}"),
            );
            {
                let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
                kill_slot(&mut guard, &state.channel);
                guard.failures = 0;
                guard.last_error = None;
            }
            match wait_ready(state, paths).await {
                Ok(fresh) => match rpc_once(&fresh, method, params, config).await {
                    Ok(value) => Ok(value),
                    Err(RpcError::Business(msg)) => Err(msg),
                    Err(RpcError::Transport(msg)) => Err(format!("{method} 重连后仍失败：{msg}")),
                },
                Err(pending) => Ok(pending),
            }
        }
    }
}

/// 管家侧的「未就绪」响应：code 500 + msg 说明在等什么。
/// 插件业务错误码全是 E_ 字符串，数字 500 不会与业务撞车。
fn pending_response(phase: Phase, last_error: Option<&str>) -> Value {
    match phase {
        Phase::Preparing => json!({ "code": 500, "msg": "preparing", "data": null }),
        _ => {
            if let Some(err) = last_error {
                json!({ "code": 500, "msg": "failed", "data": err })
            } else {
                json!({ "code": 500, "msg": "launching", "data": null })
            }
        }
    }
}

/// 等进程就绪：已就绪立即返回通道；否则派发启动任务并在 PROBE_WINDOW 内等。
/// 返回 Err(响应) 表示窗口内没等到 —— 响应本体就是给渲染端的 500。
async fn wait_ready(state: &Arc<HostShared>, paths: &HostPaths) -> Result<Arc<Channel>, Value> {
    if let Some(channel) = live_channel(state) {
        return Ok(channel);
    }

    // 派发启动（幂等：phase 非 None 说明已有任务在跑）。
    // 「查活 → 判熔断 → 置 phase」在同一把锁里完成，并发只派发一个任务。
    {
        let mut guard = state.inner.lock().map_err(|_| Value::Null)?;
        if guard.phase.is_none() {
            if guard.failures >= MAX_FAILURES {
                return Err(pending_response(Phase::Idle, guard.last_error.as_deref()));
            }
            guard.phase = Some(Phase::Preparing);
            spawn_launch(Arc::clone(state), paths.clone());
        }
    }

    // 先注册 notified 再查状态：Notify 只唤醒「已在等」的人，查完再等会错过
    // 恰好在两步之间完成的启动任务，把几百毫秒的启动拖成整个窗口超时。
    let deadline = tokio::time::Instant::now() + PROBE_WINDOW;
    loop {
        let notified = state.ready_signal.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        if let Some(channel) = live_channel(state) {
            return Ok(channel);
        }
        let (phase, last_error) = {
            let guard = state.inner.lock().map_err(|_| Value::Null)?;
            (guard.phase, guard.last_error.clone())
        };
        let Some(phase) = phase else {
            // 本次启动失败：未熔断回 launching 让渲染端按 1s×3 重试，与 MAX_FAILURES 协同
            if failures_at_least(state, MAX_FAILURES) {
                return Err(pending_response(Phase::Idle, last_error.as_deref()));
            }
            return Err(pending_response(Phase::Launching, None));
        };
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(pending_response(phase, None));
        }
        let _ = tokio::time::timeout(remaining, notified).await;
    }
}

fn failures_at_least(state: &HostShared, n: u32) -> bool {
    state.inner.lock().map(|g| g.failures >= n).unwrap_or(false)
}

/// 取活进程的通道；死进程就地清槽（不杀，已经没了）。
fn live_channel(state: &HostShared) -> Option<Arc<Channel>> {
    let mut guard = state.inner.lock().ok()?;
    if let Some(proc) = guard.proc.as_mut() {
        if alive(proc) {
            return Some(Arc::clone(&proc.channel));
        }
        kill_slot(&mut guard, &state.channel);
    }
    None
}

/// 清槽并显式 kill（Child::drop 不会 kill，必须处理，否则留孤儿）。
fn kill_slot(inner: &mut Inner, channel_slot: &Mutex<Option<Arc<Channel>>>) {
    if let Some(mut proc) = inner.proc.take() {
        let _ = proc.child.kill();
        let _ = proc.child.wait();
        proc.channel.fail_all("插件进程已停止");
    }
    inner.phase = None;
    if let Ok(mut slot) = channel_slot.lock() {
        *slot = None;
    }
}

/// 发 exit 帧让插件 dispose，最多等 2 秒，不退再强杀。
fn graceful_stop(proc: &mut HostProc) {
    let _ = proc.channel.send_frame(&json!({ "type": "exit", "reason": "应用退出" }));
    for _ in 0..20 {
        if !alive(proc) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if alive(proc) {
        let _ = proc.child.kill();
    }
    let _ = proc.child.wait();
    proc.channel.fail_all("插件进程已停止");
}

/// 后台启动任务：解析运行时（Preparing）→ spawn + 握手（Launching）→ 写槽 / 记失败。
/// 全程不阻塞请求路径；完成时广播就绪信号唤醒探测中的请求。
fn spawn_launch(state: Arc<HostShared>, paths: HostPaths) {
    let launch_state = Arc::clone(&state);
    let log_dir = paths.app_data.clone();
    tauri::async_runtime::spawn(async move {
        let result = tauri::async_runtime::spawn_blocking(move || {
            set_phase(&launch_state, Phase::Preparing);
            let paths = resolve_paths(&paths)?;
            set_phase(&launch_state, Phase::Launching);
            spawn(&paths, &launch_state)
        })
        .await;

        let mut channel_slot = state.channel.lock().unwrap();
        {
            let mut guard = state.inner.lock().unwrap();
            guard.phase = None;
            match result {
                Ok(Ok(proc)) => {
                    crate::append_log(
                        &log_dir,
                        "INFO",
                        "PluginHost",
                        &format!("插件进程已就绪（pid {}）", proc.pid),
                    );
                    *channel_slot = Some(Arc::clone(&proc.channel));
                    guard.proc = Some(proc);
                    guard.failures = 0;
                    guard.last_error = None;
                }
                Ok(Err(e)) => {
                    guard.failures += 1;
                    guard.last_error = Some(e.clone());
                    crate::append_log(
                        &log_dir,
                        "ERROR",
                        "PluginHost",
                        &format!("插件进程启动失败（连续 {}/{}）：{e}", guard.failures, MAX_FAILURES),
                    );
                }
                Err(e) => {
                    guard.failures += 1;
                    guard.last_error = Some(format!("启动任务失败：{e}"));
                }
            }
        }
        drop(channel_slot);
        state.notify_ready();
    });
}

fn set_phase(state: &HostShared, phase: Phase) {
    if let Ok(mut guard) = state.inner.lock() {
        if guard.phase.is_some() {
            guard.phase = Some(phase);
        }
    }
}

/// 运行时解析（可能下载 Node，分钟级）只在启动任务里做，请求路径不碰。
fn resolve_paths(base: &HostPaths) -> CmdResult<HostPaths> {
    let (node, kind) = crate::node_runtime::resolve_node(&base.plugins_dir, &base.app_data)?;
    Ok(HostPaths {
        node,
        runtime_kind: kind.as_str().to_string(),
        ..base.clone()
    })
}

// ============================================================
// Tauri 命令
// ============================================================

/// 插件业务调用：渲染端唯一的插件入口。管家只转发信封，不解析业务数据。
/// 未就绪时不阻塞：最多探测 2s，随后回 {code:500, msg:"launching"/"preparing"/"failed"}。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn pluginHost_call(
    app: tauri::AppHandle,
    state: tauri::State<'_, PluginHostState>,
    method: String,
    params: Option<Value>,
    config: Option<Value>,
) -> CmdResult<Value> {
    let paths = HostPaths::for_app_base(&app)?;
    Ok(call_inner(&state.0, &paths, &method, params, config)
        .await
        .unwrap_or_else(|e| json!({ "code": 400, "msg": e })))
}

/// 应用退出钩子：先发 exit 帧让插件自己收尾，不退再强杀
pub fn shutdown(app: &tauri::AppHandle) {
    let state = app.state::<PluginHostState>();
    let shared = Arc::clone(&state.0);
    let mut guard = match shared.inner.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(mut proc) = guard.proc.take() {
        graceful_stop(&mut proc);
    }
    guard.phase = None;
    let slot = shared.channel.lock();
    if let Ok(mut slot) = slot {
        *slot = None;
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
            runtime_kind: "system".to_string(),
            script: Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugin-host/host.mjs"),
            plugins_dir: plugins,
            app_data: root,
        }
    }

    fn current_pid(state: &HostShared) -> u32 {
        state.inner.lock().unwrap().proc.as_ref().unwrap().pid
    }

    /// 测试用：等到进程就绪（绕过探测窗口，直接等启动任务完成）。
    /// 只能在异步上下文里调用 —— 嵌套 block_on 会 panic。
    async fn ensure_ready(state: &Arc<HostShared>, paths: &HostPaths) -> Arc<Channel> {
        // 不能持 inner 锁调 live_channel —— 它也要拿同一把 Mutex，重入会死锁
        let need_launch = {
            let guard = state.inner.lock().unwrap();
            guard.phase.is_none() && guard.proc.is_none()
        };
        if need_launch {
            let mut guard = state.inner.lock().unwrap();
            guard.phase = Some(Phase::Preparing);
            spawn_launch(Arc::clone(state), paths.clone());
        }
        loop {
            let notified = state.ready_signal.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(channel) = live_channel(state) {
                return channel;
            }
            let done = state.inner.lock().unwrap().phase.is_none();
            if done {
                panic!(
                    "启动失败：{}",
                    state.inner.lock().unwrap().last_error.clone().unwrap_or_default()
                );
            }
            notified.await;
        }
    }

    /// 停掉并清槽（仅测试用）
    fn stop_current(state: &HostShared) {
        let mut guard = state.inner.lock().unwrap();
        kill_slot(&mut guard, &state.channel);
    }

    #[test]
    fn concurrent_calls_start_only_one_process() {
        let paths = test_paths("concurrent");
        let state = Arc::new(HostShared::default());
        let (ra, rb) = tauri::async_runtime::block_on(async {
            let s1 = Arc::clone(&state);
            let s2 = Arc::clone(&state);
            let p1 = paths.clone();
            let p2 = paths.clone();
            let a = tauri::async_runtime::spawn(async move {
                call_inner(&s1, &p1, "__ping", None, None).await
            });
            let b = tauri::async_runtime::spawn(async move {
                call_inner(&s2, &p2, "__ping", None, None).await
            });
            (a.await.unwrap().unwrap(), b.await.unwrap().unwrap())
        });
        assert_eq!(ra["code"], 200, "并发调用 a 应成功：{ra}");
        assert_eq!(rb["code"], 200, "并发调用 b 应成功：{rb}");
        assert_eq!(ra["data"]["pid"], rb["data"]["pid"], "并发必须复用同一个进程");
        stop_current(&state);
    }

    #[test]
    fn spawn_reads_ready_frame_and_reports_live() {
        let paths = test_paths("ready");
        let host = Arc::new(HostShared::default());
        let mut proc = spawn(&paths, &host).expect("应能拉起插件进程并读到 ready 帧");
        assert!(proc.pid > 0, "ready 帧应带 pid");
        assert!(alive(&mut proc), "刚拉起的进程应存活");

        // 插件自己的按天日志（与宿主日志分开）：host.mjs 的 sink 落 plugin-YYYY-MM-DD.log
        let daily = paths
            .app_data
            .join("logs")
            .join(format!("plugin-{}.log", chrono::Local::now().format("%Y-%m-%d")));
        let mut logged = false;
        for _ in 0..100 {
            if std::fs::read_to_string(&daily).map(|s| s.contains("[INFO] 插件目录")).unwrap_or(false) {
                logged = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(logged, "插件业务日志应落到自己的按天日志：{}", daily.display());

        let _ = proc.child.kill();
        let _ = proc.child.wait();
        assert!(!alive(&mut proc), "kill 之后 alive 应为 false");
    }

    #[test]
    fn ready_frame_validation() {
        assert_eq!(parse_ready(r#"{"type":"ready","pid":42}"#).unwrap(), 42);
        assert!(parse_ready(r#"{"ready":true,"port":1}"#).is_err(), "旧的 HTTP 握手行应被拒绝");
        assert!(parse_ready(r#"{"type":"ready"}"#).is_err(), "缺 pid 应被拒绝");
        assert!(parse_ready("not json").is_err());
    }

    #[test]
    fn missing_node_is_a_clear_error() {
        let mut paths = test_paths("nonode");
        paths.node = PathBuf::from("definitely-not-a-real-node-binary");
        let host = Arc::new(HostShared::default());
        let err = match spawn(&paths, &host) {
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
    fn stdio_request_ids_pair_concurrent_responses() {
        let paths = test_paths("pairing");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            let channel = ensure_ready(&state, &paths).await;
            // 同一通道上并发两条 req，验证按 id 配对不会串线
            let c1 = Arc::clone(&channel);
            let c2 = Arc::clone(&channel);
            let h1 = tauri::async_runtime::spawn(async move { rpc_once(&c1, "__ping", None, None).await });
            let h2 = tauri::async_runtime::spawn(async move { rpc_once(&c2, "__ping", None, None).await });
            let (a, b) = (h1.await.unwrap(), h2.await.unwrap());
            assert_eq!(a.unwrap()["code"], 200);
            assert_eq!(b.unwrap()["code"], 200);
            stop_current(&state);
        });
    }

    #[test]
    fn dead_process_restarts_and_returns_launching_or_result() {
        let paths = test_paths("transport");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            let before = ensure_ready(&state, &paths).await;
            let before_pid = current_pid(&state);
            // 模拟进程半路没了：直接 kill 槽里的 child
            state.inner.lock().unwrap().proc.as_mut().unwrap().child.kill().unwrap();

            let result = call_inner(&state, &paths, "__ping", None, None)
                .await
                .expect("进程死亡应走重拉流程而非 Err");
            if result["code"] == 200 {
                assert_eq!(result["data"]["pong"], true);
                let after = live_channel(&state).expect("重拉后进程应存活");
                assert!(!Arc::ptr_eq(&after, &before), "重连应换新一代通道");
                assert_ne!(current_pid(&state), before_pid, "重连应换 pid");
            } else {
                assert_eq!(result["code"], 500);
                assert_eq!(result["msg"], "launching");
                let after = ensure_ready(&state, &paths).await;
                assert!(!Arc::ptr_eq(&after, &before));
            }
            stop_current(&state);
        });
    }

    #[test]
    fn structured_business_error_does_not_restart_the_process() {
        let paths = test_paths("business");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            let before = ensure_ready(&state, &paths).await;
            let before_pid = current_pid(&state);
            // 业务失败走 res.result（code:400），由渲染端 client 判 code 抛错
            let value = call_inner(&state, &paths, "unknown.method", None, None)
                .await
                .expect("未知方法应返回结构化业务错误");
            assert_eq!(value["code"], 400);
            assert!(value["msg"].as_str().unwrap_or("").contains("未知方法"), "错误应来自插件：{value}");
            let after = live_channel(&state).expect("进程应仍在");
            assert!(Arc::ptr_eq(&after, &before), "业务错误不能重启进程");
            assert_eq!(current_pid(&state), before_pid);
            assert_eq!(state.inner.lock().unwrap().failures, 0, "业务错误不计入失败上限");
            stop_current(&state);
        });
    }

    /// 假宿主：写 ready 帧后立刻退出（stdout EOF），稳定制造传输失败
    fn fake_paths(tag: &str) -> HostPaths {
        let root = std::env::temp_dir().join(format!("leafy-fake-{tag}-{}", now_ms()));
        let plugins = root.join("plugins");
        std::fs::create_dir_all(&plugins).unwrap();
        let script = root.join("fake-host.mjs");
        std::fs::write(
            &script,
            r#"
process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid }) + '\n')
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
setTimeout(() => process.exit(0), 80)
"#,
        )
        .unwrap();
        HostPaths {
            node: PathBuf::from("node"),
            runtime_kind: "system".to_string(),
            script,
            plugins_dir: plugins,
            app_data: root,
        }
    }

    /// 慢宿主：握手前故意睡 4 秒（> PROBE_WINDOW），验证探测窗口及时返回 launching。
    fn slow_paths(tag: &str) -> HostPaths {
        let root = std::env::temp_dir().join(format!("leafy-slow-{tag}-{}", now_ms()));
        let plugins = root.join("plugins");
        std::fs::create_dir_all(&plugins).unwrap();
        let script = root.join("slow-host.mjs");
        std::fs::write(
            &script,
            r#"
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid }) + '\n')
}, 4000)
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
setInterval(() => {}, 1000)
"#,
        )
        .unwrap();
        HostPaths {
            node: PathBuf::from("node"),
            runtime_kind: "system".to_string(),
            script,
            plugins_dir: plugins,
            app_data: root,
        }
    }

    #[test]
    fn probe_window_returns_launching_promptly() {
        let paths = slow_paths("probe");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            let t0 = std::time::Instant::now();
            let result = call_inner(&state, &paths, "__ping", None, None)
                .await
                .expect("未就绪应返回结构化 500 而非 Err");
            let elapsed = t0.elapsed();
            assert_eq!(result["code"], 500, "应返回 500：{result}");
            assert_eq!(result["msg"], "launching", "慢启动应报 launching：{result}");
            assert!(elapsed < Duration::from_millis(3500), "探测窗口 2s 应及时返回，实际 {elapsed:?}");
            assert!(elapsed >= Duration::from_millis(1800), "窗口内应真的在等，实际 {elapsed:?}");
            stop_current(&state);
        });
    }

    #[test]
    fn launch_failures_stop_after_three() {
        let mut paths = test_paths("failstop");
        // node 存在但脚本不存在 → node 立刻退出 → 握手前 EOF → 快速失败
        paths.script = PathBuf::from("Z:/definitely-not-here/host.mjs");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            for i in 0..3 {
                let r = call_inner(&state, &paths, "__ping", None, None).await.unwrap();
                assert_eq!(r["code"], 500, "第 {} 次应返回 500：{r}", i + 1);
                loop {
                    let notified = state.ready_signal.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if state.inner.lock().unwrap().phase.is_none() { break }
                    notified.await;
                }
            }
            assert_eq!(state.inner.lock().unwrap().failures, 3);
            let t0 = std::time::Instant::now();
            let r = call_inner(&state, &paths, "__ping", None, None).await.unwrap();
            assert_eq!(r["msg"], "failed", "熔断后应报 failed：{r}");
            assert!(t0.elapsed() < Duration::from_millis(500), "熔断后应立即返回");
        });
    }

    #[test]
    fn stdio_eof_reports_transport_failure() {
        let paths = fake_paths("eof");
        let state = Arc::new(HostShared::default());
        tauri::async_runtime::block_on(async {
            // ready 后很快 EOF → rpc_once 拿 Transport → 清槽重拉 → 新进程同样坏
            let r = call_inner(&state, &paths, "__ping", None, None).await;
            match r {
                Err(e) => assert!(e.contains("重连后仍失败"), "应报重连失败：{e}"),
                Ok(v) => assert_eq!(v["code"], 500, "非 Err 时必须是结构化 500：{v}"),
            }
            stop_current(&state);
        });
    }

    /// 主动推送宿主：写 ready 与一条 push，收到 ack 后把 ack 原文落盘供断言
    fn push_paths(tag: &str) -> HostPaths {
        let root = std::env::temp_dir().join(format!("leafy-push-{tag}-{}", now_ms()));
        let plugins = root.join("plugins");
        std::fs::create_dir_all(plugins.join("logs")).unwrap();
        let script = root.join("push-host.mjs");
        std::fs::write(
            &script,
            r#"
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
const logDir = process.argv[process.argv.indexOf('--log-dir') + 1]
process.stdout.write(JSON.stringify({ type: 'ready', pid: process.pid }) + '\n')
process.stdout.write(JSON.stringify({ type: 'push', id: 7, method: '__list', params: {} }) + '\n')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'ack') {
    writeFileSync(join(logDir, 'push-ack.json'), line)
    process.exit(0)
  }
})
process.stdin.on('end', () => process.exit(0))
"#,
        )
        .unwrap();
        HostPaths {
            node: PathBuf::from("node"),
            runtime_kind: "system".to_string(),
            script,
            plugins_dir: plugins,
            app_data: root,
        }
    }

    #[test]
    fn exit_frame_stops_host_gracefully() {
        let paths = test_paths("exit");
        let host = Arc::new(HostShared::default());
        let mut proc = spawn(&paths, &host).expect("真实 host.mjs 应能拉起");
        let t0 = std::time::Instant::now();
        graceful_stop(&mut proc);
        assert!(!alive(&mut proc), "exit 帧后插件应自行退出（无需强杀）");
        assert!(t0.elapsed() < Duration::from_millis(1500), "优雅退出应在 2s 内完成");
    }

    #[test]
    fn plugin_push_roundtrip_gets_ack() {
        let paths = push_paths("roundtrip");
        let host = Arc::new(HostShared::default());
        let _proc = spawn(&paths, &host).expect("假宿主应能拉起");
        let ack_file = paths.app_data.join("logs").join("push-ack.json");
        let mut ack = None;
        for _ in 0..100 {
            if let Ok(s) = std::fs::read_to_string(&ack_file) {
                ack = Some(serde_json::from_str::<Value>(&s).unwrap());
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let ack = ack.expect("插件的 push 应收到 Rust 侧的 ack");
        assert_eq!(ack["type"], "ack");
        assert_eq!(ack["id"], 7);
        assert!(
            ack["error"].as_str().unwrap_or("").contains("宿主主窗未就绪"),
            "宿主未装推送出口时应立即回失败 ack：{ack}"
        );
    }

    #[test]
    fn push_without_emitter_gets_failure_ack() {
        // 宿主还没装推送出口（主窗未就绪）：立即回失败 ack 且记日志，不等 3s
        let (lines_tx, lines_rx) = mpsc::channel::<String>();
        let channel = Arc::new(Channel {
            lines: lines_tx,
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        });
        let host = Arc::new(HostShared::default());
        let root = std::env::temp_dir().join(format!("leafy-push-{}", now_ms()));
        let c = Arc::clone(&channel);
        let h = Arc::clone(&host);
        let dir = root.clone();
        tauri::async_runtime::block_on(async move {
            dispatch_push(7, "__list".into(), Value::Null, &c, &h, &dir).await;
        });
        let ack: Value = serde_json::from_str(&lines_rx.recv().unwrap()).unwrap();
        assert_eq!(ack["type"], "ack");
        assert_eq!(ack["id"], 7);
        assert!(ack["error"].as_str().unwrap_or("").contains("宿主主窗未就绪"), "实际：{ack}");
        let daily = root.join("logs").join(format!("{}.log", chrono::Local::now().format("%Y-%m-%d")));
        assert!(std::fs::read_to_string(daily).unwrap().contains("宿主主窗未就绪"), "应记宿主日志");
    }

    #[test]
    fn renderer_ack_returns_result_to_plugin() {
        let host = Arc::new(HostShared::default());
        let root = std::env::temp_dir().join(format!("leafy-ack-ok-{}", now_ms()));
        tauri::async_runtime::block_on(async {
            let (tx, rx) = oneshot::channel();
            host.pending_push.lock().unwrap().insert(11, tx);
            let (lines_tx, lines_rx) = mpsc::channel::<String>();
            let channel = Channel { lines: lines_tx, pending: Mutex::new(HashMap::new()), next_id: AtomicU64::new(1) };
            let h = Arc::clone(&host);
            let task = tauri::async_runtime::spawn(async move {
                wait_push_ack(11, "__list", rx, &channel, &h, &root).await;
            });
            // 模拟渲染端 handler 成功返回
            assert!(resolve_push_ack(&host, 11, Some(json!({ "handled": true })), None));
            task.await.unwrap();
            let ack: Value = serde_json::from_str(&lines_rx.recv().unwrap()).unwrap();
            assert_eq!(ack["type"], "ack");
            assert_eq!(ack["id"], 11);
            assert_eq!(ack["result"]["handled"], true, "响应结果应传回插件：{ack}");
            assert!(ack.get("error").is_none(), "成功回执不应带 error：{ack}");
        });
    }

    #[test]
    fn renderer_handler_error_returns_failure_ack() {
        let host = Arc::new(HostShared::default());
        let root = std::env::temp_dir().join(format!("leafy-ack-err-{}", now_ms()));
        tauri::async_runtime::block_on(async {
            let (tx, rx) = oneshot::channel();
            host.pending_push.lock().unwrap().insert(12, tx);
            let (lines_tx, lines_rx) = mpsc::channel::<String>();
            let channel = Channel { lines: lines_tx, pending: Mutex::new(HashMap::new()), next_id: AtomicU64::new(1) };
            let h = Arc::clone(&host);
            let task_root = root.clone();
            let task = tauri::async_runtime::spawn(async move {
                wait_push_ack(12, "__list", rx, &channel, &h, &task_root).await;
            });
            assert!(resolve_push_ack(&host, 12, None, Some("handler 炸了".into())));
            task.await.unwrap();
            let ack: Value = serde_json::from_str(&lines_rx.recv().unwrap()).unwrap();
            assert!(ack["error"].as_str().unwrap_or("").contains("handler 炸了"), "应把原因传回插件：{ack}");
            let daily = root.join("logs").join(format!("{}.log", chrono::Local::now().format("%Y-%m-%d")));
            assert!(std::fs::read_to_string(daily).unwrap().contains("handler 炸了"), "应记宿主日志");
        });
    }

    #[test]
    fn no_renderer_response_times_out_in_three_seconds() {
        let host = Arc::new(HostShared::default());
        let root = std::env::temp_dir().join(format!("leafy-ack-timeout-{}", now_ms()));
        tauri::async_runtime::block_on(async {
            let (tx, rx) = oneshot::channel();
            host.pending_push.lock().unwrap().insert(13, tx);
            let (lines_tx, lines_rx) = mpsc::channel::<String>();
            let channel = Channel { lines: lines_tx, pending: Mutex::new(HashMap::new()), next_id: AtomicU64::new(1) };
            let h = Arc::clone(&host);
            let t0 = std::time::Instant::now();
            let task_root = root.clone();
            let task = tauri::async_runtime::spawn(async move {
                wait_push_ack(13, "__list", rx, &channel, &h, &task_root).await;
            });
            task.await.unwrap(); // 不回执，等超时
            let elapsed = t0.elapsed();
            assert!(elapsed >= Duration::from_millis(2900), "应真等 3s，实际 {elapsed:?}");
            assert!(elapsed < Duration::from_millis(4500), "超时不应无限等，实际 {elapsed:?}");
            let ack: Value = serde_json::from_str(&lines_rx.recv().unwrap()).unwrap();
            assert!(ack["error"].as_str().unwrap_or("").contains("未在 3s 内响应"), "应回超时失败：{ack}");
            assert!(host.pending_push.lock().unwrap().is_empty(), "超时后应清掉在途推送");
            let daily = root.join("logs").join(format!("{}.log", chrono::Local::now().format("%Y-%m-%d")));
            assert!(std::fs::read_to_string(daily).unwrap().contains("未在 3s 内响应"), "应记宿主日志");
        });
    }

    #[test]
    fn late_ack_does_not_resolve_twice() {
        let host = Arc::new(HostShared::default());
        assert!(resolve_push_ack(&host, 99, Some(Value::Null), None) == false, "无在途推送应返回 false");
    }
}