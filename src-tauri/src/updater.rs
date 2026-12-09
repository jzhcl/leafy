//! 应用内更新：把 tauri-plugin-updater 的 Rust API 包成渲染端约定的 5 个命令。
//!
//! 渲染端契约（`src/features/update/` + `src/store/updateStore.ts`）：
//!   update:check / update:download / update:install → `Result<null>`
//!   update:getState                                 → `Result<UpdateState>`
//!   update:getChangelog(fromVersion, inclusive)      → `Result<ChangelogEntry[]>`
//!
//! 状态真相在主进程，渲染端只读；变化经 `update:state` / `update:progress` 两条事件推。
//!
//! 签名校验由插件强制执行（`download` 结尾与 `install` 开头都会 `verify`），
//! 这里不重复做 —— 也绕不过去，插件没有跳过签名的分支。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 与 `src/shared/event.ts` 的 `LP_EVENT['UPDATE.STATE']` / `['UPDATE.PROGRESS']` 对齐。
const STATE_EVENT: &str = "update:state";
const PROGRESS_EVENT: &str = "update:progress";

/// 进度事件节流。渲染端按 ~4Hz 消费，再高只会拖着整页重渲染。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// 更新日志来源：GitHub Releases API。public 仓库可匿名读（60 次/小时/IP）。
const RELEASES_API: &str = "https://api.github.com/repos/jzhcl/leafy/releases?per_page=100";

/// 下载进度，与渲染端 `UpdateProgress` 对齐。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    percent: f64,
    transferred: u64,
    total: u64,
    bytes_per_second: u64,
}

/// 状态机快照，与渲染端 `UpdateState` 对齐。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    status: &'static str,
    current_version: String,
    latest_version: Option<String>,
    error: Option<String>,
    progress: Option<UpdateProgress>,
}

/// 一条更新日志（对应一个 GitHub Release），与渲染端 `ChangelogEntry` 对齐。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangelogEntry {
    version: String,
    date: String,
    notes: String,
}

#[derive(Default)]
pub struct UpdaterState {
    inner: Mutex<Inner>,
}

struct Inner {
    status: &'static str,
    latest_version: Option<String>,
    error: Option<String>,
    progress: Option<UpdateProgress>,
    /// `check` 拿到的更新句柄；`download` / `install` 复用同一个（url 与签名都在里面）。
    update: Option<Update>,
    /// `download` 落下的包字节。插件不缓存，`install` 要我们原样传回去。
    bytes: Option<Vec<u8>>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            status: "idle",
            latest_version: None,
            error: None,
            progress: None,
            update: None,
            bytes: None,
        }
    }
}

/// 持锁执行一段逻辑。锁只在闭包内持有，绝不跨 `await` / `emit`。
fn with_inner<T>(app: &AppHandle, f: impl FnOnce(&mut Inner) -> T) -> T {
    let state = app.state::<UpdaterState>();
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

fn snapshot(app: &AppHandle, inner: &Inner) -> UpdateState {
    UpdateState {
        status: inner.status,
        current_version: app.package_info().version.to_string(),
        latest_version: inner.latest_version.clone(),
        error: inner.error.clone(),
        progress: inner.progress.clone(),
    }
}

/// 把当前快照推给渲染端。先取快照再 emit —— 监听方可能在回调里再调 `getState`。
fn publish(app: &AppHandle) {
    let state = with_inner(app, |inner| snapshot(app, inner));
    let _ = app.emit(STATE_EVENT, state);
}

/// 失败收口：置 error 状态、推事件、把消息作为 Err 返回（渲染端包成 `{success:false,error}`）。
fn fail(app: &AppHandle, message: String) -> String {
    with_inner(app, |inner| {
        inner.status = "error";
        inner.error = Some(message.clone());
        inner.latest_version = None;
        inner.progress = None;
    });
    publish(app);
    message
}

/// 构造 updater。
///
/// `on_before_exit` 必须自己挂：插件启动安装器后直接 `std::process::exit(0)`，
/// `RunEvent::Exit` 不会触发 —— 不在这里收掉插件宿主就会留下孤儿 node.exe。
/// `updater_builder()` 默认只挂了 `cleanup_before_exit()`，这里补上插件宿主。
fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let handle = app.clone();
    app.updater_builder()
        .on_before_exit(move || {
            crate::plugin_host::shutdown(&handle);
            handle.cleanup_before_exit();
        })
        .build()
        .map_err(|e| e.to_string())
}

/// 检查更新。有新版 → `available`；没有 → `not-available`。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn update_check(app: AppHandle) -> Result<(), String> {
    with_inner(&app, |inner| {
        inner.status = "checking";
        inner.latest_version = None;
        inner.error = None;
        inner.progress = None;
    });
    publish(&app);

    let updater = build_updater(&app)?;
    match updater.check().await {
        Ok(Some(update)) => {
            with_inner(&app, |inner| {
                inner.status = "available";
                inner.latest_version = Some(update.version.clone());
                inner.update = Some(update);
                inner.bytes = None;
            });
            publish(&app);
            Ok(())
        }
        Ok(None) => {
            // 插件只在「远端版本更新」时返回 Some，拿不到就是已是最新。
            // latestVersion 的契约要求「任何一次检查成功之后都有值」，
            // 而此时并没有可报的远端版本号，填当前版本（语义上就是「最新 = 你手上这个」）。
            let current = app.package_info().version.to_string();
            with_inner(&app, |inner| {
                inner.status = "not-available";
                inner.latest_version = Some(current);
                inner.update = None;
                inner.bytes = None;
            });
            publish(&app);
            Ok(())
        }
        Err(e) => Err(fail(&app, e.to_string())),
    }
}

/// 下载更新包。下载完成后插件已验过签名，字节留在状态里等 `install`。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn update_download(app: AppHandle) -> Result<(), String> {
    let update = with_inner(&app, |inner| {
        if inner.status == "downloading" {
            return None;
        }
        inner.update.clone()
    })
    .ok_or_else(|| "没有可下载的更新，请先检查更新".to_string())?;

    with_inner(&app, |inner| {
        inner.status = "downloading";
        inner.error = None;
        inner.progress = Some(UpdateProgress {
            percent: 0.0,
            transferred: 0,
            total: 0,
            bytes_per_second: 0,
        });
    });
    publish(&app);

    let started = Instant::now();
    let mut transferred: u64 = 0;
    let mut last_emit = Instant::now();

    let downloaded = update
        .download(
            |chunk_len, content_len| {
                transferred += chunk_len as u64;
                if last_emit.elapsed() < PROGRESS_INTERVAL {
                    return;
                }
                last_emit = Instant::now();

                let elapsed = started.elapsed().as_secs_f64();
                let total = content_len.unwrap_or(0);
                let progress = UpdateProgress {
                    percent: if total > 0 {
                        (transferred as f64 / total as f64) * 100.0
                    } else {
                        0.0
                    },
                    transferred,
                    total,
                    bytes_per_second: if elapsed > 0.0 {
                        (transferred as f64 / elapsed) as u64
                    } else {
                        0
                    },
                };

                // 只推进度通道，不动状态快照 —— 高频通道不该拖着整棵关于页重渲染
                with_inner(&app, |inner| inner.progress = Some(progress.clone()));
                let _ = app.emit(PROGRESS_EVENT, progress);
            },
            || {},
        )
        .await;

    match downloaded {
        Ok(bytes) => {
            with_inner(&app, |inner| {
                inner.status = "downloaded";
                inner.progress = None;
                inner.bytes = Some(bytes);
            });
            publish(&app);
            Ok(())
        }
        Err(e) => Err(fail(&app, e.to_string())),
    }
}

/// 安装已下载的更新包。插件启动安装器后直接退出进程，成功时这里不会返回。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let (update, bytes) = {
        let state = app.state::<UpdaterState>();
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (guard.update.clone(), guard.bytes.clone())
    };
    let update = update.ok_or_else(|| "没有可安装的更新，请先检查更新".to_string())?;
    let bytes = bytes.ok_or_else(|| "更新包尚未下载完成".to_string())?;

    update.install(&bytes).map_err(|e| fail(&app, e.to_string()))
}

/// 当前状态快照。渲染端挂载时读一次，之后靠事件推。
#[tauri::command]
#[allow(non_snake_case)]
pub fn update_getState(app: AppHandle) -> UpdateState {
    with_inner(&app, |inner| snapshot(&app, inner))
}

/// 拉取 GitHub Releases 作为更新日志。
///
/// `fromVersion` 为空 = 全部；否则只给比它新的版本，`inclusive` 为真时连它自己也算。
/// draft 与 prerelease 一律排除 —— 前者未发布，后者不是稳定更新通道能装上的版本。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn update_getChangelog(
    from_version: Option<String>,
    inclusive: bool,
) -> Result<Vec<ChangelogEntry>, String> {
    let from = match from_version.as_deref() {
        Some(v) => Some(
            semver::Version::parse(v)
                .map_err(|e| format!("版本号 {v} 不是合法的语义化版本：{e}"))?,
        ),
        None => None,
    };

    let releases: Vec<Value> = reqwest::Client::new()
        .get(RELEASES_API)
        // GitHub API 强制要求 User-Agent，缺了直接 403
        .header(reqwest::header::USER_AGENT, "leafy")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("请求 GitHub Releases 失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub Releases 返回错误：{e}"))?
        .json()
        .await
        .map_err(|e| format!("解析 GitHub Releases 失败：{e}"))?;

    let mut entries: Vec<(semver::Version, ChangelogEntry)> = releases
        .iter()
        .filter(|r| !r["draft"].as_bool().unwrap_or(false))
        .filter(|r| !r["prerelease"].as_bool().unwrap_or(false))
        .filter_map(|r| {
            let tag = r["tag_name"].as_str()?;
            let version = tag.strip_prefix('v').unwrap_or(tag);
            let parsed = semver::Version::parse(version).ok()?;

            let keep = match &from {
                Some(f) if inclusive => parsed >= *f,
                Some(f) => parsed > *f,
                None => true,
            };
            if !keep {
                return None;
            }

            Some((
                parsed,
                ChangelogEntry {
                    version: version.to_string(),
                    date: r["published_at"].as_str().unwrap_or_default().to_string(),
                    notes: r["body"].as_str().unwrap_or_default().to_string(),
                },
            ))
        })
        .collect();

    entries.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(entries.into_iter().map(|(_, e)| e).collect())
}
