import { invoke as tauriInvoke } from '@tauri-apps/api/core'

/**
 * 插件域唯一客户端 —— 渲染端所有插件请求都从这里发出。
 *
 * 请求-响应：渲染端指定 api 与请求体，插件状态与状态判断、聚合、provider 链都在插件进程；
 * Rust 管家透明转发并管理进程生死，渲染端只拿响应渲染。
 * 传输：直接调 Tauri command `pluginHost_call`；window.api.invoke 只处理主进程原语。
 * 响应：插件进程 api 层构造 { code: 200, msg, data } / { code: 400, msg }；
 * 非 200 在这里抛错，需要 Result 的业务层自行 try/catch。
 *
 * 请求信封固定三段：method（方法名）/ params（业务参数）/ config（请求配置）。
 * config 现阶段只占位（超时、缓存等），插件进程不消费。
 */

/** 服务端结构化响应 */
interface PluginResponse<T> {
    code: number
    msg?: string
    data?: T
}

/** 请求配置：现阶段只占位，插件进程不消费 */
export interface PluginRequestConfig {
    /** 单次调用超时（毫秒）；缺省用插件进程的默认值 */
    timeout?: number
    /** 是否允许复用缓存结果；缺省 false */
    cache?: boolean
}

/** 聚合响应的一项：成功带 result，失败带 error */
export interface PluginScopedResult<T = unknown> {
    pluginId: string
    /** 插件显示名；取不到时由插件进程回落到 pluginId */
    name?: string
    result?: T
    error?: string
}

export const pluginClient = {
    async request<T>(api: string, params?: unknown, config?: PluginRequestConfig): Promise<T> {
        const response = await tauriInvoke<PluginResponse<T>>('pluginHost_call', {
            method: api,
            params: params ?? null,
            config: config ?? {},
        })
        if (!response || response.code !== 200) {
            throw new Error(response?.msg ?? `插件请求失败：${api}`)
        }
        return response.data as T
    },
}
