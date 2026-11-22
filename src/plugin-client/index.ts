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

let cached: PluginHostInfo | null = null
let starting: Promise<PluginHostInfo> | null = null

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

/** 直接调插件进程的任意方法（供 shim 的通道分流用） */
export async function callPluginHost<T>(method: string, params?: unknown): Promise<T> {
    const info = await ensurePluginHost()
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

/** 插件列表（宿主不缓存，每次现问插件进程） */
export async function listPlugins(): Promise<PluginInfo[]> {
    try {
        const r = await callPluginHost<{ plugins: PluginInfo[] }>('plugin.list')
        return r.plugins ?? []
    } catch {
        // 进程可能已退出（端口失效）：清缓存后重试一次，仍失败就抛给调用方
        resetPluginHost()
        const r = await callPluginHost<{ plugins: PluginInfo[] }>('plugin.list')
        return r.plugins ?? []
    }
}

/** 插件根目录（由插件进程给出，宿主不猜路径） */
export async function pluginDir(): Promise<string> {
    return callPluginHost<string>('plugin.dir')
}
