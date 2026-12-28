import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { rlog } from '@renderer/lib/log'
import { message as appMessage } from '@renderer/lib/message'
import type { MessageType } from '@renderer/store/messageStore'
import { invokeSdk } from '@renderer/lib/plugin/sdkBridge'
import { decryptForPlugin, encryptForPlugin, StorageCryptoError } from '@renderer/lib/plugin/storageCrypto'
import { requestView, setViewCallHandler, pushToView } from '@renderer/lib/plugin/viewBridge'

/**
 * 插件域唯一客户端 —— 渲染端所有插件请求都从这里发出，也在这里接插件主动推送。
 *
 * 请求-响应：渲染端指定 api 与请求体，插件状态与状态判断、聚合、provider 链都在插件进程；
 * Rust 管家透明转发并管理进程生死，渲染端只拿响应渲染。
 * 传输：直接调 Tauri command `pluginHost_call`；window.api.invoke 只处理主进程原语。
 * 响应：插件进程 api 层构造 { code: 200, msg, data } / { code: 400, msg }；
 * 非 200 在这里抛错，需要 Result 的业务层自行 try/catch。
 *
 * 反向推送：插件进程 → Rust → 主窗事件 `leafy:plugin-push` → 本模块的 handler。
 * handler 必须返回响应（同步值或 Promise），结果经 `pluginHost_ack` 按 id 传回插件；
 * 没装 handler / 没返回 / 主窗未就绪由 Rust 侧 3s 超时回失败结果并记日志。
 *
 * 管家侧的「未就绪」响应固定 { code: 500, msg, data }，msg 三态：
 *  - launching：进程正在启动 → 隔 1 秒自动重试，最多 3 次
 *  - preparing：正在准备 Node 运行时（可能分钟级）→ 抛友好错误，不重试
 *  - failed：连续启动失败已熔断 → 抛错并带上原因
 *
 * 请求信封固定三段：method（方法名）/ params（业务参数）/ config（请求配置）。
 */

/** 服务端结构化响应：内置命令结果在 data，契约命令结果在 results（链式/聚合的 CommandResult[]） */
interface PluginResponse<T> {
    code: number
    msg?: string
    data?: T
    results?: T
}

export interface PluginRequestConfig {
    /** 单次调用超时（毫秒）；缺省用插件进程的默认值 */
    timeout?: number
    /** 结果在插件进程内存里缓存的秒数；缺省不缓存 */
    cache?: number
    /**
     * 收到 launching 时是否自动延迟重试；缺省 true。
     * 预热 __ping 这类「只为拉起、不等结果」的调用置 false，避免重复请求。
     */
    retryOnLaunching?: boolean
}

/** launching 自动重试：间隔 1 秒，最多 3 次 */
const RETRY_DELAY_MS = 1000
const MAX_LAUNCH_RETRIES = 3

/** 插件推送的处理器：须返回响应，结果会回到插件进程 */
export type PluginPushHandler = (params: unknown) => unknown | Promise<unknown>

/** 主窗收到的插件推送事件名，与 Rust `plugin_host::PUSH_EVENT` 对齐 */
const PUSH_EVENT = 'leafy:plugin-push'

interface PluginPushMessage {
    id: number
    method: string
    params: unknown
}

/**
 * 模块级注册表：与 installTauriApi 一样在模块求值时就位，
 * 避免插件进程就绪推送早于 React 挂载 / StrictMode 双挂载带来的注册窗口。
 */
const pushHandlers = new Map<string, PluginPushHandler>()

const errorText = (err: unknown): string =>
    typeof err === 'string' ? err : err instanceof Error ? err.message : String(err)

void listen<PluginPushMessage>(PUSH_EVENT, (event) => {
    const { id, method, params } = event.payload
    const handler = pushHandlers.get(method)
    // 没装 handler：不回执，由 Rust 侧 3s 超时回失败结果并记日志
    if (!handler) return
    void (async () => {
        try {
            const result = await handler(params)
            await tauriInvoke('pluginHost_ack', { id, result: result ?? null })
        } catch (err) {
            // handler 抛错也要回执：把原因明确传回插件，而不是等超时
            await tauriInvoke('pluginHost_ack', { id, error: errorText(err) })
                .catch((e) => rlog.warn(`[plugin] 推送回执失败：${errorText(e)}`))
        }
    })()
}).catch((err) => rlog.warn(`[plugin] 推送监听注册失败：${errorText(err)}`))

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export const pluginClient = {
    async request<T>(api: string, params?: unknown, config?: PluginRequestConfig): Promise<T> {
        const retryOnLaunching = config?.retryOnLaunching !== false
        for (let attempt = 0; ; attempt++) {
            const response = await tauriInvoke<PluginResponse<T>>('pluginHost_call', {
                method: api,
                params: params ?? null,
                config: config ?? {},
            })
            if (response?.code === 200) return (response.results !== undefined ? response.results : response.data) as T

            if (response?.code === 500) {
                if (response.msg === 'launching' && retryOnLaunching && attempt < MAX_LAUNCH_RETRIES) {
                    await sleep(RETRY_DELAY_MS)
                    continue
                }
                if (response.msg === 'launching') {
                    throw new Error(`插件进程启动超时：${api}`)
                }
                if (response.msg === 'preparing') {
                    throw new Error('插件正在准备运行时，请稍后重试')
                }

                throw new Error(`插件进程启动失败：${typeof response.data === 'string' ? response.data : '未知原因'}`)
            }

            throw new Error(response?.msg ?? `插件请求失败：${api}`)
        }
    },

    /** 注册一个插件推送处理器。同名重复注册覆盖；返回取消注册函数 */
    handle(method: string, handler: PluginPushHandler): () => void {
        pushHandlers.set(method, handler)
        return () => {
            if (pushHandlers.get(method) === handler) pushHandlers.delete(method)
        }
    },

    /**
     * 预热：只为拉起进程，不等结果。launching / preparing 都是预期内的响应，
     * 静默忽略；真正的启动失败由后续业务请求暴露。
     */
    warmup(): void {
        void this.request('__ping', undefined, { retryOnLaunching: false }).catch((err) => {
            rlog.debug(`[plugin] 预热未就绪（预期内）：${String(err)}`)
        })
    },
}

/** ctx.message.*：插件进程推送的提示，转发到宿主消息组件 */
pluginClient.handle('ctx:message', (params) => {
    const { level, text } = (params ?? {}) as { level?: string; text?: string }
    const type = (['info', 'warn', 'success', 'error'].includes(level ?? '') ? level : 'info') as MessageType
    appMessage[type](String(text ?? ''))
    return true
})

/** ctx.sdk.*：插件进程发来的业务调用，交给 sdkBridge */
pluginClient.handle('sdk:invoke', (params) => {
    const { method, args } = (params ?? {}) as { method?: string; args?: unknown[] }
    return invokeSdk(String(method ?? ''), Array.isArray(args) ? args : [])
})

/** ctx.storage 落盘加解密：密钥与 AES-GCM 都在渲染进程执行 */
pluginClient.handle('storage:crypto', async (params) => {
    const { action, pluginId, data } = (params ?? {}) as {
        action?: string; pluginId?: string; data?: string
    }
    if (typeof pluginId !== 'string' || !pluginId || typeof data !== 'string') {
        return { success: false, error: '存储加解密参数无效' }
    }
    try {
        if (action === 'encrypt') {
            return { success: true, value: await encryptForPlugin(pluginId, data) }
        }
        if (action === 'decrypt') {
            return { success: true, value: await decryptForPlugin(pluginId, data) }
        }
        return { success: false, error: '未知的存储加密操作' }
    } catch (err) {
        return {
            success: false,
            error: errorText(err),
            // 只有明确的加解密失败才带 code：插件进程据此决定是否隔离重置存储
            ...(err instanceof StorageCryptoError ? { code: err.code } : {}),
        }
    }
})

/** ctx.view.request：后端请求页面，viewBridge 转发并等页面回执 */
pluginClient.handle('view:request', (params) => {
    const { pluginId, action, payload } = (params ?? {}) as {
        pluginId?: string; action?: string; payload?: unknown
    }
    return requestView(String(pluginId ?? ''), String(action ?? ''), payload)
})

/** ctx.view.send：后端单向推给页面；视图未打开时静默丢弃 */
pluginClient.handle('view:push', (params) => {
    const { pluginId, action, payload } = (params ?? {}) as {
        pluginId?: string; action?: string; payload?: unknown
    }
    pushToView(String(pluginId ?? ''), String(action ?? ''), payload)
    return true
})

/** 页面主动请求后端：viewBridge 把 lv:call 转成 req 发给插件进程 */
setViewCallHandler((params) => {
    const { pluginId, action, payload } = (params ?? {}) as {
        pluginId?: string; action?: string; payload?: unknown
    }
    return pluginClient.request('__viewCall', { pluginId, action, payload })
})