//! 下载原语：只负责「把 URL 写成文件」。
//!
//! 边界（与渲染端的分工）：
//!  - 队列、并发、重试、文件名模板、下载记录全部在渲染端（`features/download/`）；
//!    这里只提供三件事：起一个搬运、暂停/续传/取消、查进度。
//!  - 传输交给 reqwest —— TLS / 代理 / 重定向 / 分块读取都是它的事；本模块只写
//!    「`.part` 追加 → 完成 rename」这一层循环（断点续传靠 `Range`）。
//!  - 暂停/取消靠原子标志：worker 在每块之间检查，暂停即退出循环并保留 `.part`，
//!    续传时带 `Range: bytes=<已有长度>-` 重开一个请求。服务端不支持 Range（回 200）
//!    时截断重下 —— 宁可从零再来，也不拼出一个坏文件。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 任务模式：worker 每块之间读它
const MODE_RUN: u8 = 0;
const MODE_PAUSE: u8 = 1;
const MODE_CANCEL: u8 = 2;

/// 任务阶段
const PHASE_WAITING: u8 = 0;
const PHASE_DOWNLOADING: u8 = 1;
const PHASE_PAUSED: u8 = 2;
const PHASE_COMPLETED: u8 = 3;
const PHASE_FAILED: u8 = 4;
const PHASE_CANCELED: u8 = 5;

/// 建连超时；读超时交给整体（大文件不该设总超时）
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// 单张图片的护栏（`download_image` 用，与歌曲下载不是一类）
const IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const IMAGE_TIMEOUT: Duration = Duration::from_secs(15);

type CmdResult<T> = Result<T, String>;

pub struct Task {
    id: String,
    url: String,
    dest: PathBuf,
    overwrite: bool,
    mode: AtomicU8,
    phase: AtomicU8,
    downloaded: AtomicU64,
    total: AtomicU64,
    error: Mutex<Option<String>>,
    /// worker 是否正在跑（防止 resume 同时起两个）
    worker: AtomicBool,
}

impl Task {
    fn new(id: String, url: String, dest: PathBuf, overwrite: bool) -> Self {
        Self {
            id,
            url,
            dest,
            overwrite,
            mode: AtomicU8::new(MODE_RUN),
            phase: AtomicU8::new(PHASE_WAITING),
            downloaded: AtomicU64::new(0),
            total: AtomicU64::new(0),
            error: Mutex::new(None),
            worker: AtomicBool::new(false),
        }
    }

    /// `.part` 与目标文件同目录：完成后 rename 是原子操作（同卷）
    fn part_path(&self) -> PathBuf {
        let mut p = self.dest.clone().into_os_string();
        p.push(".part");
        PathBuf::from(p)
    }

    fn snapshot(&self) -> Value {
        let phase = match self.phase.load(Ordering::Relaxed) {
            PHASE_DOWNLOADING => "downloading",
            PHASE_PAUSED => "paused",
            PHASE_COMPLETED => "completed",
            PHASE_FAILED => "failed",
            PHASE_CANCELED => "canceled",
            _ => "waiting",
        };
        let err = self.error.lock().ok().and_then(|g| g.clone());
        json!({
            "id": self.id,
            "phase": phase,
            "downloadedBytes": self.downloaded.load(Ordering::Relaxed),
            "totalBytes": self.total.load(Ordering::Relaxed),
            "dest": self.dest.to_string_lossy(),
            "error": err,
        })
    }
}

#[derive(Default)]
pub struct Downloads(pub Mutex<HashMap<String, Arc<Task>>>);

fn now_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("dl_{:x}_{:x}", nanos, std::process::id())
}

async fn file_len(path: &Path) -> u64 {
    tokio::fs::metadata(path).await.map(|m| m.len()).unwrap_or(0)
}

/// 搬运循环：从 `.part` 的当前长度续传，写完 rename
async fn run_worker(task: Arc<Task>) -> CmdResult<()> {
    task.phase.store(PHASE_DOWNLOADING, Ordering::Relaxed);
    let part = task.part_path();
    let mut offset = file_len(&part).await;

    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;

    let mut req = client.get(&task.url);
    if offset > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={offset}-"));
    }
    let resp = req.send().await.map_err(|e| format!("请求失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }

    // 206 = 服务端接受了断点；200 = 不支持 Range，只能从头来（截断已下部分）
    if offset > 0 && status != reqwest::StatusCode::PARTIAL_CONTENT {
        offset = 0;
        tokio::fs::write(&part, b"").await.map_err(|e| format!("截断 .part 失败：{e}"))?;
    }
    let len = resp.content_length().unwrap_or(0);
    task.total.store(offset + len, Ordering::Relaxed);
    task.downloaded.store(offset, Ordering::Relaxed);

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&part)
        .await
        .map_err(|e| format!("打开 .part 失败：{e}"))?;

    use tokio::io::AsyncWriteExt;
    let mut body = resp;
    loop {
        // 每块之前看一次标志：暂停/取消都在这里生效
        match task.mode.load(Ordering::Relaxed) {
            MODE_PAUSE => {
                let _ = file.flush().await;
                task.phase.store(PHASE_PAUSED, Ordering::Relaxed);
                task.worker.store(false, Ordering::Relaxed);
                return Ok(());
            }
            MODE_CANCEL => {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                task.phase.store(PHASE_CANCELED, Ordering::Relaxed);
                task.worker.store(false, Ordering::Relaxed);
                return Ok(());
            }
            _ => {}
        }
        match body.chunk().await {
            Ok(Some(chunk)) => {
                file.write_all(&chunk)
                    .await
                    .map_err(|e| format!("写入失败：{e}"))?;
                task.downloaded
                    .fetch_add(chunk.len() as u64, Ordering::Relaxed);
            }
            Ok(None) => break,
            Err(e) => return Err(format!("读取响应失败：{e}")),
        }
    }

    file.flush().await.map_err(|e| format!("flush 失败：{e}"))?;
    drop(file);

    // 完成：rename 是原子替换；overwrite=false 且目标已存在时由调用方提前挡
    tokio::fs::rename(&part, &task.dest)
        .await
        .map_err(|e| format!("落盘失败：{e}"))?;
    task.phase.store(PHASE_COMPLETED, Ordering::Relaxed);
    task.worker.store(false, Ordering::Relaxed);
    Ok(())
}

/// 起一个 worker，失败时把错误记进任务（不再是 panic / 静默）
fn spawn_worker(task: Arc<Task>) {
    if task.worker.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = run_worker(task.clone()).await {
            if let Ok(mut g) = task.error.lock() {
                *g = Some(e);
            }
            task.phase.store(PHASE_FAILED, Ordering::Relaxed);
            task.worker.store(false, Ordering::Relaxed);
        }
    });
}

// ============================================================
// Tauri 命令
// ============================================================

/// 起一个下载。`id` 由渲染端给（它与 download_records 的主键对齐），缺省则自造。
#[tauri::command]
pub async fn download_start(
    state: tauri::State<'_, Downloads>,
    id: Option<String>,
    url: String,
    dest: String,
    overwrite: Option<bool>,
) -> CmdResult<String> {
    let dest_path = PathBuf::from(&dest);
    let overwrite = overwrite.unwrap_or(false);
    if !overwrite && dest_path.exists() {
        return Err(format!("目标文件已存在：{dest}"));
    }
    if let Some(parent) = dest_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("创建目录失败：{e}"))?;
    }

    let task_id = id.unwrap_or_else(now_id);
    let task = Arc::new(Task::new(task_id.clone(), url, dest_path, overwrite));
    {
        let mut map = state.0.lock().map_err(|e| e.to_string())?;
        if map.contains_key(&task_id) {
            return Err(format!("任务已存在：{task_id}"));
        }
        map.insert(task_id.clone(), task.clone());
    }
    spawn_worker(task);
    Ok(task_id)
}

/// 暂停 / 续传 / 取消
#[tauri::command]
pub fn download_control(
    state: tauri::State<'_, Downloads>,
    id: String,
    action: String,
) -> CmdResult<bool> {
    let task = {
        let map = state.0.lock().map_err(|e| e.to_string())?;
        map.get(&id).cloned()
    };
    let Some(task) = task else {
        return Err(format!("任务不存在：{id}"));
    };

    match action.as_str() {
        "pause" => {
            task.mode.store(MODE_PAUSE, Ordering::Relaxed);
            // worker 可能正卡在读块上：状态先记，等它自己收尾
            task.phase.store(PHASE_PAUSED, Ordering::Relaxed);
        }
        "resume" => {
            if task.worker.load(Ordering::SeqCst) {
                return Ok(true); // 已经在跑
            }
            task.mode.store(MODE_RUN, Ordering::Relaxed);
            spawn_worker(task.clone());
        }
        "cancel" => {
            task.mode.store(MODE_CANCEL, Ordering::Relaxed);
            task.phase.store(PHASE_CANCELED, Ordering::Relaxed);
            // worker 不在跑（已暂停）时自己清 .part
            if !task.worker.load(Ordering::SeqCst) {
                let part = task.part_path();
                std::thread::spawn(move || {
                    let _ = std::fs::remove_file(part);
                });
            }
        }
        other => return Err(format!("未知操作：{other}")),
    }
    Ok(true)
}

/// 查任务状态：不传 id 就返回全部（渲染端每轮轮询一次，顺便清理已终结的任务）
#[tauri::command]
pub fn download_status(state: tauri::State<'_, Downloads>, id: Option<String>) -> CmdResult<Value> {
    let map = state.0.lock().map_err(|e| e.to_string())?;
    match id {
        Some(id) => Ok(map.get(&id).map(|t| t.snapshot()).unwrap_or(Value::Null)),
        None => Ok(Value::Array(map.values().map(|t| t.snapshot()).collect())),
    }
}

/// 已终结的任务从内存里摘掉（渲染端拿到终态后调一次）
#[tauri::command]
pub fn download_forget(state: tauri::State<'_, Downloads>, ids: Vec<String>) -> CmdResult<bool> {
    let mut map = state.0.lock().map_err(|e| e.to_string())?;
    for id in ids {
        map.remove(&id);
    }
    Ok(true)
}

/// 取一张网络图片落盘（歌单封面用）。整块读进内存——上限 10MB，超了直接失败。
#[tauri::command]
pub async fn download_image(url: String, save_path: String) -> CmdResult<bool> {
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(IMAGE_TIMEOUT)
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;

    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => return Ok(false),
    };
    if resp.content_length().unwrap_or(0) > IMAGE_MAX_BYTES {
        return Ok(false);
    }
    let bytes = match resp.bytes().await {
        Ok(b) if (b.len() as u64) <= IMAGE_MAX_BYTES => b,
        _ => return Ok(false),
    };

    let path = PathBuf::from(&save_path);
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    tokio::fs::write(&path, &bytes)
        .await
        .map_err(|e| format!("写文件失败：{e}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    /// 极简 HTTP/1.1 服务端：支持 Range，`delay_ms` 用来制造「下载中途」的窗口
    fn serve(body: Vec<u8>, delay_ms: u64, saw_range: Arc<AtomicBool>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut reader = BufReader::new(sock.try_clone().unwrap());
                let mut start = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("range: bytes=") {
                        saw_range.store(true, Ordering::SeqCst);
                        start = v.trim().trim_end_matches('-').parse().unwrap_or(0);
                    }
                }
                let slice = &body[start.min(body.len())..];
                if start > 0 {
                    let _ = write!(
                        sock,
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\n\r\n",
                        slice.len(),
                        start,
                        body.len() - 1,
                        body.len()
                    );
                } else {
                    let _ = write!(
                        sock,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                        slice.len()
                    );
                }
                for piece in slice.chunks(4096) {
                    if sock.write_all(piece).is_err() {
                        return;
                    }
                    let _ = sock.flush();
                    if delay_ms > 0 {
                        std::thread::sleep(Duration::from_millis(delay_ms));
                    }
                }
            }
        });
        format!("http://{addr}/f.bin")
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    fn wait_phase(task: &Arc<Task>, want: u8, ms: u64) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_millis(ms);
        while std::time::Instant::now() < deadline {
            if task.phase.load(Ordering::Relaxed) == want {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    #[test]
    fn completes_and_renames_part_file() {
        let body: Vec<u8> = (0..64 * 1024).map(|i| (i % 251) as u8).collect();
        let url = serve(body.clone(), 0, Arc::new(AtomicBool::new(false)));
        let dir = std::env::temp_dir().join(format!("leafy-dl-{}", now_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("a.bin");

        let task = Arc::new(Task::new("t1".into(), url, dest.clone(), false));
        runtime().block_on(run_worker(task.clone())).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        assert!(!task.part_path().exists(), "完成后 .part 应被 rename 掉");
        assert_eq!(task.phase.load(Ordering::Relaxed), PHASE_COMPLETED);
    }

    #[test]
    fn resumes_from_existing_part_with_range() {
        let body: Vec<u8> = (0..32 * 1024).map(|i| (i % 197) as u8).collect();
        let saw_range = Arc::new(AtomicBool::new(false));
        let url = serve(body.clone(), 0, saw_range.clone());
        let dir = std::env::temp_dir().join(format!("leafy-dl-{}", now_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("b.bin");

        let task = Arc::new(Task::new("t2".into(), url, dest.clone(), false));
        // 预置前半段，模拟「上次暂停留下的 .part」
        std::fs::write(task.part_path(), &body[..10 * 1024]).unwrap();

        runtime().block_on(run_worker(task.clone())).unwrap();
        assert!(saw_range.load(Ordering::SeqCst), "续传必须带 Range 头");
        assert_eq!(std::fs::read(&dest).unwrap(), body, "续传后内容必须与源一致");
    }

    #[test]
    fn cancel_leaves_no_files() {
        let body: Vec<u8> = vec![7u8; 256 * 1024];
        let url = serve(body, 5, Arc::new(AtomicBool::new(false)));
        let dir = std::env::temp_dir().join(format!("leafy-dl-{}", now_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("c.bin");

        let task = Arc::new(Task::new("t3".into(), url, dest.clone(), false));
        let t = task.clone();
        let handle = std::thread::spawn(move || runtime().block_on(run_worker(t)));
        std::thread::sleep(Duration::from_millis(60));
        task.mode.store(MODE_CANCEL, Ordering::Relaxed);
        handle.join().unwrap().unwrap();

        assert_eq!(task.phase.load(Ordering::Relaxed), PHASE_CANCELED);
        assert!(!dest.exists(), "取消后不应留下目标文件");
        assert!(!task.part_path().exists(), "取消后 .part 必须清掉");
    }
}
