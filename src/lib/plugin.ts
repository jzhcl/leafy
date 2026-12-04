import { invoke, invokeResult } from './ipc'
import { ok, fail } from '@shared/result'


export const pluginList = (): Promise<PluginInfo[]> => invoke<PluginInfo[]>('plugin:list')

/** 插件根目录的绝对路径 */
export const pluginDir = (): Promise<string> => invoke<string>('plugin:dir')

export const pluginContributions = (): Promise<{
    commands: Array<{ pluginId: string; command: string; title?: string }>
    menus: unknown[]
    views: unknown[]
}> => invoke('plugin:contributions')

export const setPluginEnabled = (pluginId: string, enabled: boolean): Promise<void> =>
    invoke<void>('plugin:setEnabled', pluginId, enabled)

export const uninstallPlugin = (pluginId: string,): Promise<{ success: boolean; error?: string }> =>
    invoke('plugin:uninstall', pluginId)

export const setPluginCommandEnabled = (
    pluginId: string,
    command: string,
    enabled: boolean,
): Promise<void> => invoke<void>('plugin:setCommandEnabled', pluginId, command, enabled)

export const setPluginProviderEnabled = (
    providerPluginId: string,
    targetPluginId: string,
    command: string,
    enabled: boolean,
): Promise<void> =>
    invoke<void>('plugin:setProviderEnabled', providerPluginId, targetPluginId, command, enabled)

/** 视图消息（渲染端 → 主进程）；kind=request 时主进程会回填结果 */
export type PluginViewInbound =
    | { kind: 'send'; action: string; payload?: unknown }
    | { kind: 'request'; id: string; action: string; payload?: unknown }

/** 主进程对视图 request 的回执 */
export interface PluginViewInboundReply {
    id: string
    ok: boolean
    data?: unknown
    error?: string
}

export const sendPluginViewMessage = (
    pluginId: string,
    viewId: string,
    msg: PluginViewInbound,
): Promise<PluginViewInboundReply | null> =>
    invoke<PluginViewInboundReply | null>('plugin:viewMessage', pluginId, viewId, msg)

/** 视图对「后端发起的 request」的回执（解析 sdk 里 pending 的 Promise） */
export const replyPluginViewRequest = (
    id: string,
    reply: { ok: boolean; data?: unknown; error?: string },
): Promise<void> => invoke<void>('plugin:viewReply', id, reply)

/** 宿主事件广播（@opened / @closed），转给插件的 on() 监听 */
export const notifyPluginHostEvent = (
    pluginId: string,
    action: string,
    payload: unknown,
): Promise<void> => invoke<void>('plugin:hostEvent', pluginId, action, payload)

// ---------------------------------------------------------------- 领域方法
// 语义：宿主是客户端，只发请求；插件进程是服务端，自己判断启用状态、聚合结果、解析 provider 链。
// 聚合类返回 [{ pluginId, result } | { pluginId, error }]（各插件原始结果），渲染端自己合并渲染。
// 链解析类返回单值（优先成功的 provider，失败回退到原插件）。

/** 聚合响应的一项：成功带 result，失败带 error */
export interface PluginScopedResult<T = unknown> {
    pluginId: string
    result?: T
    error?: string
}

export interface PluginSearchParams {
    /** 'all' = 所有启用该命令的插件；否则为指定插件 id */
    scope: string
    keyword: string
    page?: number
    pageSize?: number
}

/** 聚合搜索：各插件原始结果数组 */
export const pluginSearch = <T = unknown>(params: PluginSearchParams): Promise<Result<PluginScopedResult<T>[]>> =>
    invokeResult<PluginScopedResult<T>[]>('plugin:search', params)

/** 聚合搜索建议 / 热搜 */
export const pluginSearchSuggest = <T = unknown>(scope: string, keyword: string): Promise<Result<PluginScopedResult<T>[]>> =>
    invokeResult<PluginScopedResult<T>[]>('plugin:searchSuggest', { scope, keyword })

export const pluginHotSearch = <T = unknown>(scope = 'all'): Promise<Result<PluginScopedResult<T>[]>> =>
    invokeResult<PluginScopedResult<T>[]>('plugin:hotSearch', { scope })

/** 链解析：取播放链接（返回单值） */
export const pluginGetSongLink = <T = unknown>(
    pluginId: string,
    meta: unknown,
    quality: string,
): Promise<Result<T>> =>
    invokeResult<T>('plugin:getSongLink', { pluginId, meta, quality })

/** 链解析：取歌词（返回单值） */
export const pluginGetSongLyric = <T = unknown>(pluginId: string, meta: unknown): Promise<Result<T>> =>
    invokeResult<T>('plugin:getSongLyric', { pluginId, meta })

/**
 * 旧版通用命令调用已废弃：宿主不再指定「调哪个插件的哪个命令」，
 * 领域请求由插件进程自行决定调用路径。保留仅为兼容尚未改造的调用点。
 */
export async function pluginInvoke<T = unknown>(
    pluginId: string,
    action: string,
    ...args: unknown[]
): Promise<Result<T>> {
    const raw = await invoke('plugin:invoke', pluginId, action, ...args)
    if (raw && typeof raw === 'object' && 'success' in raw) {
        const r = raw as { success: boolean; value?: T; error?: string }
        return r.success ? ok(r.value as T) : fail(r.error ?? '插件命令执行失败')
    }
    return ok(raw as T)
}
