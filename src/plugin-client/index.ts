import { invoke } from '@renderer/lib/ipc'

/**
 * 插件业务入口（renderer 侧）。
 *
 * 连接层归主进程管家所有：进程生死、端口 / token、重连与失败上限都在 Rust 侧，
 * 渲染端只发业务请求，不感知插件进程是否重启过。管家只转发 JSON-RPC 信封，
 * 不解析业务数据 —— 「直达」是语义上的不掺和，物理上多一跳（本地 IPC + 本地 HTTP）。
 */

export async function callPluginHost<T>(method: string, params?: unknown): Promise<T> {
    return invoke<T>('pluginHost:call', method, params ?? null)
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
