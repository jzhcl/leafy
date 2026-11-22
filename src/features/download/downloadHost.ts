import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { join } from '@shared/utils'
import { LP_EVENT } from '@shared/event'
import { emitLocal } from '@renderer/lib/localEvents'
import { rlog } from '@renderer/lib/log'

/**
 * 渲染端的下载队列（宿主只提供「把 URL 写成文件」的原语，见 `src-tauri/src/download.rs`）。
 *
 * 为什么要放在这里：队列、并发、重试、文件名、记录都是业务，按项目的分工不该进 Rust。
 * 基线里这一层在 Electron 主进程，移植时整块搬到了这里 —— 对外仍是 `download:*` 七条通道，
 * 所以 `features/download/*` 与两个页面一行都不用改。
 *
 * 进度不靠事件：渲染端本来就每 250ms 轮询 `download:list`，这里在同一个节拍上向 Rust 取一次
 * 逐任务状态（`download_status`）合并，与基线「主进程不推进度」的行为一致。
 */

/** 与基线一致：同时最多 3 个在跑 */
const MAX_CONCURRENT = 3
/** 轮询节拍：取 Rust 侧的字节数/阶段 */
const POLL_MS = 250

interface HostTask extends DownloadTask {
    /** 是否已经向 Rust 发起过（用于收尾时 forget） */
    started: boolean
    lastBytes?: number
    lastAt?: number
}

interface RustStatus {
    id: string
    phase: 'waiting' | 'downloading' | 'paused' | 'completed' | 'failed' | 'canceled'
    downloadedBytes: number
    totalBytes: number
    dest: string
    error?: string | null
}

const tasks = new Map<string, HostTask>()
let pollTimer: number | null = null
let allDoneEmitted = true

const activeCount = (): number =>
    [...tasks.values()].filter((t) => t.status === 'downloading').length

const pendingCount = (): number =>
    [...tasks.values()].filter((t) => t.status === 'waiting' || t.status === 'downloading').length

/** 有空位就把 waiting 的起来 */
function pump(): void {
    while (activeCount() < MAX_CONCURRENT) {
        const next = [...tasks.values()].find((t) => t.status === 'waiting' && !t.started)
        if (!next) return
        next.started = true
        next.status = 'downloading'
        void startTask(next)
    }
}

async function startTask(t: HostTask): Promise<void> {
    try {
        await tauriInvoke('download_start', {
            id: t.id,
            url: t.url,
            dest: join(t.directory, t.filename),
            overwrite: t.overwrite ?? false,
        })
        emitLocal(LP_EVENT['DOWNLOAD.STARTED'], t)
        ensurePolling()
    } catch (err) {
        t.started = false
        t.status = 'failed'
        t.error = String(err)
        rlog.warn(`[download] 发起失败 ${t.filename}：${String(err)}`)
        emitLocal(LP_EVENT['DOWNLOAD.FAILED'], t)
        pump()
    }
}

/** 把 Rust 的 phase 映射成渲染端的 DownloadStatus */
function mapPhase(phase: RustStatus['phase']): DownloadStatus {
    if (phase === 'canceled') return 'cancelled'
    return phase
}

async function poll(): Promise<void> {
    if (tasks.size === 0) {
        stopPolling()
        return
    }
    let list: RustStatus[] = []
    try {
        list = await tauriInvoke<RustStatus[]>('download_status', {})
    } catch (err) {
        rlog.warn(`[download] 取状态失败：${String(err)}`)
        return
    }

    const now = performance.now()
    const finished: string[] = []
    for (const s of list) {
        const t = tasks.get(s.id)
        if (!t) continue
        const prev = t.status
        t.downloadedBytes = s.downloadedBytes
        t.totalBytes = s.totalBytes
        t.progress = s.totalBytes > 0 ? Math.min(1, s.downloadedBytes / s.totalBytes) : 0
        // 速度按两次轮询的字节差算（首轮没有基准，留空）
        if (t.lastAt !== undefined && t.lastBytes !== undefined && now > t.lastAt) {
            t.downloadSpeed = Math.max(0, (s.downloadedBytes - t.lastBytes) / ((now - t.lastAt) / 1000))
        }
        t.lastBytes = s.downloadedBytes
        t.lastAt = now

        const next = mapPhase(s.phase)
        t.status = next
        if (s.error) t.error = s.error

        if (next === 'completed' && prev !== 'completed') {
            t.progress = 1
            emitLocal(LP_EVENT['DOWNLOAD.COMPLETED'], t)
        }
        if (next === 'failed' && prev !== 'failed') {
            emitLocal(LP_EVENT['DOWNLOAD.FAILED'], t)
        }
        if (next === 'completed' || next === 'failed' || next === 'cancelled') {
            finished.push(t.id)
        }
    }

    // 终态任务在 Rust 侧摘掉，避免状态表无限增长
    if (finished.length > 0) {
        void tauriInvoke('download_forget', { ids: finished }).catch(() => {})
    }

    pump()

    if (pendingCount() === 0) {
        if (!allDoneEmitted && tasks.size > 0) {
            allDoneEmitted = true
            emitLocal(LP_EVENT['DOWNLOAD.ALL_DONE'])
        }
        if (activeCount() === 0) stopPolling()
    }
}

function ensurePolling(): void {
    if (pollTimer !== null) return
    pollTimer = window.setInterval(() => void poll(), POLL_MS)
}

function stopPolling(): void {
    if (pollTimer === null) return
    window.clearInterval(pollTimer)
    pollTimer = null
}

// ============================================================
// 七条通道的等价实现（供 shim 调用）
// ============================================================

export function hostAdd(task: DownloadTask): string {
    const t: HostTask = { ...task, started: false }
    tasks.set(t.id, t)
    allDoneEmitted = false
    pump()
    ensurePolling()
    return t.id
}

export function hostAddBatch(list: DownloadTask[]): string[] {
    const ids = list.map((task) => hostAdd(task))
    return ids
}

export function hostList(): DownloadTask[] {
    // 去掉内部字段，按创建时间升序（渲染端按这个顺序渲染队列）
    return [...tasks.values()]
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(({ started: _started, lastBytes: _b, lastAt: _a, ...rest }) => rest)
}

function control(id: string, action: 'pause' | 'resume' | 'cancel'): boolean {
    const t = tasks.get(id)
    if (!t) return false
    void tauriInvoke('download_control', { id, action }).catch((err) =>
        rlog.warn(`[download] ${action} 失败 ${id}：${String(err)}`),
    )
    if (action === 'pause') {
        t.status = 'paused'
        t.downloadSpeed = 0
    } else if (action === 'resume') {
        // Rust 侧没在跑就重启 worker（断点续传），状态先置 downloading 让 UI 立刻有反馈
        t.status = 'downloading'
        t.started = true
        ensurePolling()
    }
    return true
}

export function hostPause(id: string): boolean {
    return control(id, 'pause')
}

export function hostResume(id: string): boolean {
    return control(id, 'resume')
}

export function hostRemove(id: string): boolean {
    const t = tasks.get(id)
    if (!t) return false
    if (t.started) {
        void tauriInvoke('download_control', { id, action: 'cancel' }).catch(() => {})
        void tauriInvoke('download_forget', { ids: [id] }).catch(() => {})
    }
    tasks.delete(id)
    pump()
    return true
}

/** 取一张网络图片落盘（歌单封面用） */
export async function hostDownloadImage(url: string, savePath: string): Promise<boolean> {
    try {
        return await tauriInvoke<boolean>('download_image', { url, savePath })
    } catch (err) {
        rlog.warn(`[download] 取图失败 ${url}：${String(err)}`)
        return false
    }
}
