import { invoke } from '@renderer/lib/ipc'

/**
 * 插件进程客户端（renderer 侧）。
 *
 * 分工：插件的一切数据与业务都在 Node 进程里；Rust 只负责把进程拉起来并告诉我们端口。
 * 所以这里**不缓存插件数据**，只缓存「连接信息」（端口/token），进程重启后端口会变，
 * 连接失败时清缓存重新 ensure 一次。
 *
 * 传输：本地 HTTP + JSON-RPC 风格的一问一答（`POST /rpc`）。后续需要服务端推送
 * （视图消息、插件目录变化）时在这一层换 WS/SSE，调用方契约不变。
 */

interface PluginHostInfo {
    state?: string
    port: number
    token: string
    pid: number
    protocol: number
}

/** 单次调用超时：插件进程内部再慢也不该拖住 UI */
const RPC_TIMEOUT_MS = 15_000
/** 连续重连上限：达到后不再尝试重连，避免坏进程被无限拉起 */
const MAX_CONSECUTIVE_FAILURES = 3

let cached: PluginHostInfo | null = null
let starting: Promise<PluginHostInfo> | null = null
let reconnecting: Promise<PluginHostInfo> | null = null
let consecutiveFailures = 0

/** 日志走统一链路（log_forward → 按天日志），source 由 Rust 标为 Renderer */
const log = (level: 'logInfo' | 'logWarn' | 'logError', message: string): void => {
    void invoke(level, `[PluginClient] ${message}`).catch(() => {})
}

/** 与插件进程建立连接信息（幂等；并发调用合并成一次） */
export function ensurePluginHost(): Promise<PluginHostInfo> {
    if (cached) return Promise.resolve(cached)
    if (!starting) {
        starting = invoke<PluginHostInfo>('pluginHost:ensure')
            .then((info) => {
                cached = info
                return info
            })
            .finally(() => {
                starting = null
            })
    }
    return starting
}

/** 连接信息失效（进程重启 / 连接被拒）时清掉，下次调用重新 ensure */
export function resetPluginHost(): void {
    cached = null
}

/**
 * 共享重连：第一个发现连接失效的调用执行 reset + ensure，其余并发调用等同一个 Promise。
 * 只有真正发起重连的那一次计数，等待者不重复计数、也不重复拉进程。
 */
function reconnect(): Promise<PluginHostInfo> {
    if (reconnecting) return reconnecting
    consecutiveFailures++
    log('logWarn', `重连插件进程（连续 ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}）`)
    resetPluginHost()
    reconnecting = ensurePluginHost().finally(() => {
        reconnecting = null
    })
    return reconnecting
}

/** 单次 RPC：只发请求，不做任何自愈（自愈统一收口在 callPluginHost） */
async function rpcOnce<T>(info: PluginHostInfo, method: string, params?: unknown): Promise<T> {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), RPC_TIMEOUT_MS)
    try {
        const res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-leafy-token': info.token },
            body: JSON.stringify({ id: Date.now(), method, params }),
            signal: controller.signal,
        })
        const payload = (await res.json()) as { result?: T; error?: { code: string; message: string } }
        if (payload.error) throw new Error(payload.error.message || payload.error.code)
        return payload.result as T
    } finally {
        window.clearTimeout(timer)
    }
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 直接调插件进程的任意方法（供 shim 的通道分流用）。
 *
 * 失败时不各自重连：所有并发失败者共享一次 reconnect()，拿到新连接后各自重发自己的 RPC。
 * 连续重连达到上限后停止尝试；成功即清零计数。
 */
export async function callPluginHost<T>(method: string, params?: unknown): Promise<T> {
    try {
        const info = await ensurePluginHost()
        const result = await rpcOnce<T>(info, method, params)
        consecutiveFailures = 0
        return result
    } catch (err) {
        const msg = errorMessage(err)
        log('logWarn', `${method} 失败：${msg}`)
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            log('logError', `${method} 连续 ${consecutiveFailures} 次重连失败，停止尝试`)
            throw err
        }
        const fresh = await reconnect()
        try {
            const result = await rpcOnce<T>(fresh, method, params)
            consecutiveFailures = 0
            return result
        } catch (retryErr) {
            log('logError', `${method} 重连后重试仍失败：${errorMessage(retryErr)}`)
            throw retryErr
        }
    }
}

/** 插件列表（宿主不缓存，每次现问插件进程） */
export async function listPlugins(): Promise<PluginInfo[]> {
    const r = await callPluginHost<{ plugins: PluginInfo[] }>('plugin.list')
    return r.plugins ?? []
}

/** 插件根目录（由插件进程给出，宿主不猜路径） */
export async function pluginDir(): Promise<string> {
    return callPluginHost<string>('plugin.dir')
}
