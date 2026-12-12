import { create } from 'zustand'
import { pluginClient } from '@renderer/lib/plugin-client'
import { compareVersion } from '@shared/utils'

/**
 * 插件清单的共享缓存。
 *
 * __list 一次返回两份列表：可安装（plugins）与已安装（installed_plugins）。
 * 多个页面（插件页、搜索页、歌曲行标签）都需要它，这里收成一份：
 *  - 首次需要时拉取一次，之后复用；
 *  - 变更操作（安装/卸载/开关/更新）后调用 refresh 覆盖；
 *  - 并发调用合并成一次请求。
 */
interface PluginStoreState {
    /** 可安装列表 */
    catalog: leafy.Plugin.CatalogEntry[]
    /** 已安装列表 */
    installed: leafy.Plugin.Info[]
    /** 是否已经拉过至少一次（失败也算拉过，用于区分「加载中」与「索引不可用」） */
    loaded: boolean
    refresh: () => Promise<void>
    /** 已有数据就复用，否则拉一次；页面进入时用 */
    ensure: () => Promise<void>
}

let inflight: Promise<void> | null = null

export const usePluginStore = create<PluginStoreState>((set, get) => ({
    catalog: [],
    installed: [],
    loaded: false,

    refresh: async () => {
        // 并发调用共用一个请求
        if (inflight) return inflight
        inflight = (async () => {
            try {
                const r = await pluginClient.request<leafy.Plugin.ListResult>('__list')
                set({
                    catalog: r.plugins ?? [],
                    installed: r.installed_plugins ?? [],
                    loaded: true,
                })
            } catch {
                // 失败也标记已拉取：页面据此显示「索引不可用」而不是一直转圈
                set({ loaded: true })
            } finally {
                inflight = null
            }
        })()
        return inflight
    },

    ensure: async () => {
        // 有数据就复用；还没有数据（含上次失败）就再拉一次
        if (get().loaded && get().catalog.length > 0) return
        await get().refresh()
    },
}))

/**
 * 有更新的插件：id → 最新版本。
 * 由宿主自己比对「可安装列表的最新版本」与「已安装的当前版本」，不依赖插件进程的标记。
 */
export function computeUpdates(
    catalog: leafy.Plugin.CatalogEntry[],
    installed: leafy.Plugin.Info[],
): Record<string, string> {
    const map: Record<string, string> = {}
    for (const p of installed) {
        const latest = catalog.find((c) => c.id === p.id)?.version
        if (latest && compareVersion(latest, p.version) > 0) map[p.id] = latest
    }
    return map
}

// 自动更新发生在插件进程内，渲染端无法被推送，只能轮询 __list 感知
// （__list 只读本地索引缓存，零外网成本；页面不可见时跳过，回前台下一轮补上）。
setInterval(() => {
    if (document.visibilityState === 'visible') void usePluginStore.getState().refresh()
}, 60_000)
